import { FormatError } from '../crdt/bytes.ts';
import { Doc } from '../crdt/doc.ts';
import { decodeOps } from '../crdt/update.ts';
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

const PENDING_LIMIT = 10_000;

/** Bir belgeye bağlı olanların buluştuğu yer. Sunucuda da sayfadaki ağ deneyinde de aynı kod çalışır. */
export class Room {
  readonly doc = new Doc();
  /** Boyut sınırını aşan belge okunur ve kısaltılabilir, uzatılamaz. */
  full = false;
  /** Parçalardan birleşen ileti bundan büyük olamaz. */
  messageLimit = Infinity;
  readonly #parts = new Map<Connection, Parts>();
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
  absorb(update: Uint8Array): void {
    const before = this.doc.vector();
    this.doc.apply(update);
    const accepted = this.doc.encode(before);
    if (accepted) this.#broadcast(encodeMessage({ kind: 'update', update: accepted }));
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
    this.#parts.delete(connection);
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
      if (!(error instanceof FormatError)) throw error;
      connection.reject(error.message);
    }
  }

  #gather(connection: Connection, part: Message & { kind: 'part' }): void {
    // Yazamayanın büyük bir şey göndermesine gerek yok, bellekte biriktirilmez.
    if (!connection.write) {
      this.#parts.delete(connection);
      return;
    }
    let parts = this.#parts.get(connection);
    if (!parts) this.#parts.set(connection, (parts = new Parts()));
    if (parts.size + part.data.length > this.messageLimit) throw new FormatError('belge boyut sınırını aştı');
    const whole = parts.add(part);
    if (!whole) return;
    this.#parts.delete(connection);
    this.#handle(connection, decodeMessage(whole));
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
    if (this.full && grows(update)) throw new FormatError('belge boyut sınırını aştı');
    const before = this.doc.vector();
    try {
      this.doc.apply(update);
    } finally {
      const accepted = this.doc.encode(before);
      if (accepted) this.#broadcast(encodeMessage({ kind: 'update', update: accepted }), connection);
      // Yeni bir şey çıkmasa da onay gider: aynı işlemi daha önce bir başkası getirmiş olabilir.
      this.#confirm(connection, accepted);
    }
    if (this.doc.pending > PENDING_LIMIT) throw new FormatError('çok fazla eksik işlem');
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

/** Yazdığı sildiğinden çok mu? */
function grows(update: Uint8Array): boolean {
  let change = 0;
  for (const op of decodeOps(update)) change += op.kind === 'insert' ? op.text.length : -op.length;
  return change > 0;
}
