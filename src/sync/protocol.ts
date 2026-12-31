import { FormatError, Reader, Writer } from '../crdt/bytes.ts';
import { decodeVector, encodeVector, type Vector } from '../crdt/update.ts';

const HELLO = 0;
const STATE = 1;
const UPDATE = 2;
const SAVED = 3;
const PRESENCE = 4;
const ACCESS = 5;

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
  | { readonly kind: 'access'; readonly write: boolean };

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
    default:
      throw new FormatError('bilinmeyen ileti');
  }
}
