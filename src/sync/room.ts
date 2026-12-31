import { FormatError } from '../crdt/bytes.ts';
import { Doc } from '../crdt/doc.ts';
import { decodeMessage, encodeMessage } from './protocol.ts';

export interface Connection {
  send(bytes: Uint8Array<ArrayBuffer>): void;
  /** Bağlantıyı sebebiyle birlikte kapatır. */
  reject(reason: string): void;
}

interface Presence {
  readonly agent: number;
  readonly text: string;
}

const PENDING_LIMIT = 10_000;

/** Bir belgeye bağlı olanların buluştuğu yer. Sunucuda da sayfadaki ağ deneyinde de aynı kod çalışır. */
export class Room {
  readonly doc = new Doc();
  /** Boyut sınırını aşan belge okunur ama yazılamaz. */
  full = false;
  readonly #people = new Map<Connection, Presence | null>();
  readonly #store: (update: Uint8Array) => Promise<void>;

  /** `store` güncellemeyi kalıcı yazınca biter. */
  constructor(store: (update: Uint8Array) => Promise<void> = async () => {}) {
    this.#store = store;
  }

  get size(): number {
    return this.#people.size;
  }

  join(connection: Connection): void {
    this.#people.set(connection, null);
    for (const presence of this.#people.values()) {
      if (presence) connection.send(encodeMessage({ kind: 'presence', ...presence }));
    }
  }

  leave(connection: Connection): void {
    const presence = this.#people.get(connection);
    this.#people.delete(connection);
    if (presence) this.#broadcast(encodeMessage({ kind: 'presence', agent: presence.agent, text: '' }));
  }

  rejectAll(reason: string): void {
    for (const connection of this.#people.keys()) connection.reject(reason);
  }

  receive(connection: Connection, bytes: Uint8Array): void {
    if (!this.#people.has(connection)) return;
    try {
      this.#handle(connection, bytes);
    } catch (error) {
      if (!(error instanceof FormatError)) throw error;
      connection.reject(error.message);
    }
  }

  #handle(connection: Connection, bytes: Uint8Array): void {
    const message = decodeMessage(bytes);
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
        this.#people.set(connection, { agent: message.agent, text: message.text });
        this.#broadcast(bytes, connection);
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
    if (this.full) throw new FormatError('belge boyut sınırını aştı');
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
    this.#store(update ?? new Uint8Array()).then(done, () => {});
  }

  #broadcast(bytes: Uint8Array, except?: Connection): void {
    const copy = new Uint8Array(bytes);
    for (const other of this.#people.keys()) if (other !== except) other.send(copy);
  }
}
