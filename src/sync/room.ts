import { FormatError } from '../crdt/bytes.ts';
import { Doc } from '../crdt/doc.ts';
import { decodeOps, type Vector } from '../crdt/update.ts';
import { decodeMessage, encodeMessage, Parts, type Message } from './protocol.ts';

export interface Connection {
  send(bytes: Uint8Array<ArrayBuffer>): void;
  /** Bağlantıyı sebebiyle birlikte kapatır. */
  reject(reason: string, code?: number): void;
  /** Yazma izni var mı? */
  write: boolean;
  /** Hesabının adı, misafirde boş. */
  user: string;
}

export interface Person {
  readonly agent: number;
  readonly text: string;
  readonly user: string;
}

/** Bir bağlantının eksiği gelmemiş işlemleri için ayrılan yer. */
const PENDING_BYTES = 4 << 20;
/** Parçalardan birleşen tek bir iletinin boyu. Belge bundan büyük olabilir, birden çok iletiyle gelir. */
const MESSAGE_BYTES = 64 << 20;
const PART_TIMEOUT_MS = 60_000;

interface Held {
  updates: Uint8Array[];
  bytes: number;
  needs: Vector;
}

/** Bir belgeye bağlı olanların buluştuğu yer. Sunucuda da sayfadaki ağ deneyinde de aynı kod çalışır. */
export class Room {
  readonly doc = new Doc();
  /** Belgenin kayıttaki boyu bunu geçemez. Geçmiş belge okunur ve kısaltılabilir. */
  limit = Infinity;
  /** Belgenin yaklaşık boyu; sınıra yaklaşınca yeniden ölçülür. */
  #bytes = 0;
  /** Parçalardan birleşen ileti bundan büyük olamaz. */
  messageLimit = MESSAGE_BYTES;
  /** Yeni parça gelmeden bu kadar geçerse yarım ileti atılır. */
  partTimeoutMs = PART_TIMEOUT_MS;
  pendingLimit = PENDING_BYTES;
  readonly #parts = new Map<Connection, { parts: Parts; timer?: ReturnType<typeof setTimeout> }>();
  /** Eksiği olan işlemler gönderenin yanında bekler, ortak belgeye girmez; bağlantıyla birlikte atılır. */
  readonly #held = new Map<Connection, Held>();
  /** Diskten ya da başka süreçten eksikli gelenler. Kimseye ait değildir ve atılmaz. */
  #orphans: Held = { updates: [], bytes: 0, needs: new Map() };
  readonly #people = new Map<Connection, Person | null>();
  /** Bu belgeye başka süreçlerden bağlı olanlar. */
  readonly #elsewhere = new Map<number, Person>();
  readonly #store: (update: Uint8Array | null, from: Connection) => Promise<void>;
  readonly #moved: (person: Person) => void;

  /** `store` güncellemeyi ve ondan önce gelenleri kalıcı yazınca biter, `moved` imleç oynadıkça çağrılır. */
  constructor(
    store: (update: Uint8Array | null, from: Connection) => Promise<void> = async () => {},
    moved: (person: Person) => void = () => {},
  ) {
    this.#store = store;
    this.#moved = moved;
    // Sunucunun silinmiş metne ihtiyacı yok, geri almak isteyen kopya kendi metnini saklar.
    this.doc.forget = true;
  }

  get full(): boolean {
    return this.#bytes > this.limit;
  }

  measure(bytes: number): void {
    this.#bytes = bytes;
  }

  get size(): number {
    return this.#people.size;
  }

  join(connection: Connection): void {
    this.#people.set(connection, null);
    connection.send(encodeMessage({ kind: 'access', write: connection.write }));
    for (const person of [...this.#people.values(), ...this.#elsewhere.values()]) {
      if (person) connection.send(encodeMessage({ kind: 'presence', ...person }));
    }
  }

  /** Yazma izni değişti. */
  permit(connection: Connection, write: boolean): void {
    if (!this.#people.has(connection) || connection.write === write) return;
    connection.write = write;
    connection.send(encodeMessage({ kind: 'access', write }));
  }

  /** Başka süreçte yazılıp kaydedilmiş güncellemeyi buradakilere ulaştırır. */
  /** Yüklenen belgede eksiği olan işlemler; özetlerken bunlar da saklanır. */
  get waiting(): Uint8Array[] | null {
    return this.#orphans.updates.length > 0 ? this.#orphans.updates : null;
  }

  /** Belge diskten yüklendikten sonra çağrılır. */
  restore(): void {
    const rest = this.doc.takePending();
    if (!rest) return;
    this.#orphans.updates.push(rest.update);
    for (const [agent, seq] of rest.needs) this.#orphans.needs.set(agent, Math.min(seq, this.#orphans.needs.get(agent) ?? seq));
  }

  absorb(update: Uint8Array): void {
    const before = this.doc.vector();
    this.doc.apply(update);
    this.restore();
    const accepted = this.doc.encode(before);
    if (!accepted) return;
    this.#broadcast(encodeMessage({ kind: 'update', update: accepted }));
    this.#retry();
  }

  /** Başka sürece bağlı birinin imleci. */
  meet(person: Person): void {
    if (person.text) this.#elsewhere.set(person.agent, person);
    else this.#elsewhere.delete(person.agent);
    this.#broadcast(encodeMessage({ kind: 'presence', ...person }));
  }

  leave(connection: Connection): void {
    const person = this.#people.get(connection);
    this.#people.delete(connection);
    this.#forgetParts(connection);
    this.#held.delete(connection);
    if (person) this.#announce({ agent: person.agent, text: '', user: '' });
  }

  rejectAll(reason: string): void {
    for (const connection of this.#people.keys()) connection.reject(reason);
  }

  receive(connection: Connection, bytes: Uint8Array): void {
    if (!this.#people.has(connection)) return;
    try {
      const message = decodeMessage(bytes);
      if (message.kind !== 'part') this.#handle(connection, message);
      else this.#gather(connection, message);
    } catch (error) {
      this.#refuse(connection, error);
    }
  }

  /** Bozuk ya da aşırı veri yalnızca gönderenin bağlantısını kapatır. */
  #refuse(connection: Connection, error: unknown): void {
    this.#forgetParts(connection);
    this.#held.delete(connection);
    if (!(error instanceof FormatError)) console.error('ileti işlenemedi', error);
    connection.reject(error instanceof FormatError ? error.message : 'ileti işlenemedi');
  }

  #gather(connection: Connection, part: Message & { kind: 'part' }): void {
    // Yazamayanın büyük bir şey göndermesine gerek yok, bellekte biriktirilmez.
    if (!connection.write) {
      this.#forgetParts(connection);
      return;
    }
    let held = this.#parts.get(connection);
    if (!held) this.#parts.set(connection, (held = { parts: new Parts() }));
    clearTimeout(held.timer);
    if (held.parts.size + part.data.length > this.messageLimit) {
      throw new FormatError(this.limit < Infinity ? 'belge boyut sınırını aştı' : 'ileti boyut sınırını aştı');
    }
    const whole = held.parts.add(part);
    if (!whole) {
      held.timer = setTimeout(() => this.#refuse(connection, new FormatError('ileti yarım kaldı')), this.partTimeoutMs);
      return;
    }
    this.#parts.delete(connection);
    this.#handle(connection, decodeMessage(whole));
  }

  #forgetParts(connection: Connection): void {
    clearTimeout(this.#parts.get(connection)?.timer);
    this.#parts.delete(connection);
  }

  #handle(connection: Connection, message: Message): void {
    switch (message.kind) {
      case 'hello': {
        const update = this.doc.encode(message.vector);
        if (update) connection.send(encodeMessage({ kind: 'update', update }));
        connection.send(encodeMessage({ kind: 'state', vector: this.doc.vector() }));
        this.#confirm(connection, null);
        break;
      }
      case 'update':
        this.#update(connection, message.update);
        break;
      case 'presence': {
        const known = this.#people.get(connection);
        if (known && known.agent !== message.agent) throw new FormatError('yazar kimliği bağlantı sırasında değişti');
        // Hesap adını istemci değil sunucu söyler.
        const person = { agent: message.agent, text: message.text, user: connection.user };
        this.#people.set(connection, person);
        this.#announce(person, connection);
        break;
      }
      default:
        throw new FormatError('bu ileti sunucuya gönderilmez');
    }
  }

  /**
   * Gelen baytlar olduğu gibi dağıtılmaz. Belgeye gerçekten giren işlemler yeniden yazılıp hem diske hem
   * diğerlerine o gönderilir; bozuk ya da eksik parçalı bir güncelleme kimseye ulaşmaz.
   */
  #update(connection: Connection, update: Uint8Array): void {
    // İzni yeni kalkmış olabilir, yoldaki güncellemesi için bağlantısı kesilmez.
    if (!connection.write) return;
    // Sınırı aşan ilk güncelleme alınır, ondan sonrası belgeyi uzatamaz.
    if (this.full && this.#grows(update)) {
      this.#bytes = this.doc.encode()?.length ?? 0;
      if (this.full) throw new FormatError('belge boyut sınırını aştı');
    }
    if (this.#apply(connection, [update])) this.#retry();
  }

  /** Uygulanabilenler belgeye girip dağıtılır, eksiği olanlar `connection` adına bekletilir. */
  #apply(connection: Connection, updates: Uint8Array[]): boolean {
    const before = this.doc.vector();
    let rest: ReturnType<Doc['takePending']> = null;
    let accepted: Uint8Array | null = null;
    try {
      for (const update of updates) this.doc.apply(update);
    } finally {
      rest = this.doc.takePending();
      accepted = this.doc.encode(before);
      this.#bytes += accepted?.length ?? 0;
      if (accepted) this.#broadcast(encodeMessage({ kind: 'update', update: accepted }), connection);
      // Yeni bir şey çıkmasa da onay gider: aynı işlemi daha önce bir başkası getirmiş olabilir.
      this.#confirm(connection, accepted);
    }
    if (rest) this.#hold(connection, rest);
    return accepted !== null;
  }

  #hold(connection: Connection, { update, needs }: { update: Uint8Array; needs: Vector }): void {
    let held = this.#held.get(connection);
    if (!held) this.#held.set(connection, (held = { updates: [], bytes: 0, needs: new Map() }));
    held.updates.push(update);
    held.bytes += update.length;
    for (const [agent, seq] of needs) held.needs.set(agent, Math.min(seq, held.needs.get(agent) ?? seq));
    if (held.bytes > this.pendingLimit) throw new FormatError('çok fazla eksik işlem');
  }

  /** Belge ilerledi, bekleyenlerden eksiği tamamlananlar yeniden denenir. */
  #retry(): void {
    for (let moved = true; moved; ) {
      moved = false;
      const vector = this.doc.vector();
      const met = ({ needs }: Held) => [...needs].some(([agent, seq]) => (vector.get(agent) ?? 0) > seq);
      if (met(this.#orphans)) moved = this.#adopt();
      for (const [connection, held] of this.#held) {
        if (!met(held)) continue;
        this.#held.delete(connection);
        try {
          if (this.#apply(connection, held.updates)) moved = true;
        } catch (error) {
          this.#refuse(connection, error);
        }
      }
    }
  }

  /** Eksiği tamamlanan sahipsiz işlemleri uygular. Diskte zaten durdukları için yeniden yazılmaz. */
  #adopt(): boolean {
    const { updates } = this.#orphans;
    this.#orphans = { updates: [], bytes: 0, needs: new Map() };
    const before = this.doc.vector();
    for (const update of updates) {
      try {
        this.doc.apply(update);
      } catch (error) {
        console.error('bekleyen işlem uygulanamadı', error);
      }
      this.restore();
    }
    const accepted = this.doc.encode(before);
    if (accepted) this.#broadcast(encodeMessage({ kind: 'update', update: accepted }));
    return accepted !== null;
  }

  /** Yazdığı sildiğinden çok mu? Yalnızca gerçekten var olacak ya da yok olacak karakterler sayılır. */
  #grows(update: Uint8Array): boolean {
    const ops = decodeOps(update);
    const known = this.doc.vector();
    const added = new Map<number, [number, number][]>();
    const removed = new Map<number, [number, number][]>();
    const push = (map: typeof added, agent: number, from: number, to: number) => {
      let ranges = map.get(agent);
      if (!ranges) map.set(agent, (ranges = []));
      ranges.push([from, to]);
    };
    for (const op of ops) {
      if (op.kind === 'insert') {
        const from = Math.max(op.seq, known.get(op.agent) ?? 0);
        const to = op.seq + (op.gone ?? op.text.length);
        if (to > from) push(added, op.agent, from, to);
      } else {
        const from = op.step === 1 ? op.target.seq : op.target.seq - op.length + 1;
        push(removed, op.target.agent, from, from + op.length);
      }
    }
    let change = 0;
    for (const ranges of added.values()) for (const [from, to] of merge(ranges)) change += to - from;
    for (const [agent, ranges] of removed) {
      for (const [from, to] of merge(ranges)) {
        change -= this.doc.visibleIn(agent, from, to);
        for (const [a, b] of merge(added.get(agent) ?? [])) change -= Math.max(0, Math.min(to, b) - Math.max(from, a));
      }
    }
    return change > 0;
  }

  #confirm(connection: Connection, update: Uint8Array | null): void {
    const vector = this.doc.vector();
    const done = () => {
      if (this.#people.has(connection)) connection.send(encodeMessage({ kind: 'saved', vector }));
    };
    // Yazılamadıysa onay gitmez. Odayı kapatmak depoyu yönetenin işidir.
    this.#store(update, connection).then(done, () => {});
  }

  #announce(person: Person, except?: Connection): void {
    this.#broadcast(encodeMessage({ kind: 'presence', ...person }), except);
    this.#moved(person);
  }

  #broadcast(bytes: Uint8Array, except?: Connection): void {
    const copy = new Uint8Array(bytes);
    for (const other of this.#people.keys()) if (other !== except) other.send(copy);
  }
}

/** Üst üste binen aralıkları birleştirir. */
function merge(ranges: [number, number][]): [number, number][] {
  const merged: [number, number][] = [];
  for (const [from, to] of ranges.toSorted((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  return merged;
}
