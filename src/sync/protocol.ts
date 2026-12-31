import { FormatError, Reader, Writer } from '../crdt/bytes.ts';
import { decodeVector, encodeVector, type Vector } from '../crdt/update.ts';

const HELLO = 0;
const STATE = 1;
const UPDATE = 2;
const SAVED = 3;
const PRESENCE = 4;
const ACCESS = 5;
const PART = 6;

/** WebSocket'te bundan büyük ileti parçalara bölünür, belgenin boyu tek iletiye sığmak zorunda kalmaz. */
export const PART_SIZE = 1 << 20;

const PRESENCE_LIMIT = 1024;

export type Message =
  /** "Elimdekiler bunlar, eksiğimi gönder." Karşılığında `update` ve `state` gelir. */
  | { readonly kind: 'hello'; readonly vector: Vector }
  /** "Elimdekiler bunlar." Karşı taraf bende olmayanları gönderir. */
  | { readonly kind: 'state'; readonly vector: Vector }
  | { readonly kind: 'update'; readonly update: Uint8Array }
  /** Sunucu bu duruma kadar her şeyi diske yazdı. */
  | { readonly kind: 'saved'; readonly vector: Vector }
  /** İmleç ve ad. Boş metin, yazarın ayrıldığını bildirir. `user` hesabın adıdır, onu yalnızca sunucu doldurur. */
  | { readonly kind: 'presence'; readonly agent: number; readonly text: string; readonly user: string }
  /** Sunucu bu bağlantının yazıp yazamayacağını bildirir. */
  | { readonly kind: 'access'; readonly write: boolean }
  /** Büyük bir iletinin parçası. Parçalar sırayla gelir, `last` olanla ileti tamamlanır. */
  | { readonly kind: 'part'; readonly last: boolean; readonly data: Uint8Array };

export function encodeMessage(message: Message): Uint8Array<ArrayBuffer> {
  const writer = new Writer();
  switch (message.kind) {
    case 'hello':
    case 'state':
    case 'saved':
      writer.number({ hello: HELLO, state: STATE, saved: SAVED }[message.kind]);
      writer.bytes(encodeVector(message.vector));
      break;
    case 'update':
      writer.number(UPDATE);
      writer.bytes(message.update);
      break;
    case 'presence':
      writer.number(PRESENCE);
      writer.number(message.agent);
      writer.text(message.text);
      writer.text(message.user);
      break;
    case 'access':
      writer.number(ACCESS);
      writer.number(message.write ? 1 : 0);
      break;
    case 'part':
      writer.number(PART);
      writer.number(message.last ? 1 : 0);
      writer.bytes(message.data);
  }
  return writer.finish();
}

export function decodeMessage(bytes: Uint8Array): Message {
  const reader = new Reader(bytes);
  switch (reader.number()) {
    case HELLO:
      return { kind: 'hello', vector: decodeVector(reader.rest()) };
    case STATE:
      return { kind: 'state', vector: decodeVector(reader.rest()) };
    case SAVED:
      return { kind: 'saved', vector: decodeVector(reader.rest()) };
    case UPDATE:
      return { kind: 'update', update: reader.rest() };
    case PRESENCE: {
      const agent = reader.number();
      const [text, user] = [reader.text(), reader.text()];
      if (text.length > PRESENCE_LIMIT || !reader.done) throw new FormatError('geçersiz imleç bilgisi');
      return { kind: 'presence', agent, text, user };
    }
    case ACCESS:
      return { kind: 'access', write: reader.number() === 1 };
    case PART:
      return { kind: 'part', last: reader.number() === 1, data: reader.rest() };
    default:
      throw new FormatError('bilinmeyen ileti');
  }
}

/** İletinin `at` konumundan başlayan parçası. Küçük ileti olduğu gibi gider. */
export function partAt(message: Uint8Array<ArrayBuffer>, at: number): Uint8Array<ArrayBuffer> {
  if (message.length <= PART_SIZE) return message;
  const end = at + PART_SIZE;
  return encodeMessage({ kind: 'part', last: end >= message.length, data: message.subarray(at, end) });
}

export function* split(message: Uint8Array<ArrayBuffer>): Generator<Uint8Array<ArrayBuffer>> {
  for (let at = 0; at < message.length; at += PART_SIZE) yield partAt(message, at);
}

/** Parçaları biriktirir. Yarım kalan ileti bağlantıyla birlikte atılır. */
export class Parts {
  #data: Uint8Array[] = [];
  size = 0;

  /** Son parçada iletinin tamamını, öncesinde `null` döner. */
  add({ data, last }: { data: Uint8Array; last: boolean }): Uint8Array | null {
    this.#data.push(data.slice());
    this.size += data.length;
    if (!last) return null;
    const whole = new Uint8Array(this.size);
    let at = 0;
    for (const part of this.#data) {
      whole.set(part, at);
      at += part.length;
    }
    this.clear();
    return whole;
  }

  clear(): void {
    this.#data = [];
    this.size = 0;
  }
}
