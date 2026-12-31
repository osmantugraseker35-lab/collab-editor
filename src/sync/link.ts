import type { Doc } from '../crdt/doc.ts';
import { covers, type Vector } from '../crdt/update.ts';
import { decodeMessage, encodeMessage } from './protocol.ts';

export interface LinkEvents {
  /** `saved` değişmiş olabilir. */
  saved?(): void;
  presence?(agent: number, text: string): void;
}

/**
 * Belgenin bir bağlantı üzerinden eşitlenmesi. Bağlantının ne olduğunu bilmez: WebSocket, aynı tarayıcının
 * sekmeleri arasındaki kanal ya da sayfadaki sahte ağ olabilir. İletiler kaybolursa yeniden `open` demek yeter.
 */
export class Link {
  readonly #doc: Doc;
  readonly #send: (bytes: Uint8Array<ArrayBuffer>) => void;
  readonly #events: LinkEvents;
  readonly #unsubscribe: () => void;
  #open = false;
  /** Bu kopyanın işlemlerinden kaçı gönderildi. */
  #sent = 0;
  #saved: Vector = new Map();
  /** Karşı taraftan gelen işlemler. Onda olduğu için yeniden kaydedilmesi beklenmez. */
  readonly #received: Vector = new Map();
  #presence = '';

  constructor(doc: Doc, send: (bytes: Uint8Array<ArrayBuffer>) => void, events: LinkEvents = {}) {
    this.#doc = doc;
    this.#send = send;
    this.#events = events;
    this.#unsubscribe = doc.subscribe(({ origin }) => {
      if (origin !== 'remote') this.#flush();
    });
  }

  open(): void {
    this.#open = true;
    const vector = this.#doc.vector();
    this.#sent = vector.get(this.#doc.agent) ?? 0;
    this.#send(encodeMessage({ kind: 'hello', vector }));
    if (this.#presence) this.#sendPresence();
  }

  close(): void {
    this.#open = false;
  }

  dispose(): void {
    this.close();
    this.#unsubscribe();
  }

  /** Buradan gitmesi gereken her şey sunucunun diskine ulaştı mı? */
  get saved(): boolean {
    const missing = [...this.#doc.vector()].filter(([agent, next]) => (this.#received.get(agent) ?? 0) < next);
    return covers(this.#saved, new Map(missing));
  }

  /** Sunucunun diske yazdığını bildirdiği son durum. */
  get savedVector(): Vector {
    return this.#saved;
  }

  set presence(text: string) {
    if (text === this.#presence) return;
    this.#presence = text;
    if (this.#open) this.#sendPresence();
  }

  /** Sunucu yokken ayrıldığını diğerlerine bu kopya haber verir. */
  farewell(): void {
    if (this.#open) this.#send(encodeMessage({ kind: 'presence', agent: this.#doc.agent, text: '' }));
  }

  receive(bytes: Uint8Array): void {
    const message = decodeMessage(bytes);
    switch (message.kind) {
      case 'hello':
        this.#answer(message.vector);
        this.#send(encodeMessage({ kind: 'state', vector: this.#doc.vector() }));
        if (this.#presence) this.#sendPresence();
        break;
      case 'state':
        this.#answer(message.vector);
        break;
      case 'update': {
        const before = this.#doc.vector();
        this.#doc.apply(message.update);
        for (const [agent, next] of this.#doc.vector()) {
          if (next > (before.get(agent) ?? 0)) this.#received.set(agent, next);
        }
        this.#events.saved?.();
        break;
      }
      case 'saved':
        this.#saved = message.vector;
        this.#events.saved?.();
        break;
      case 'presence':
        if (message.agent !== this.#doc.agent) this.#events.presence?.(message.agent, message.text);
    }
  }

  #answer(vector: Vector): void {
    const update = this.#doc.encode(vector);
    if (update) this.#send(encodeMessage({ kind: 'update', update }));
  }

  /** Yalnızca bu kopyada yazılanları gönderir, başkalarınınkini sahibi zaten gönderdi. */
  #flush(): void {
    if (!this.#open) return;
    const vector = this.#doc.vector();
    const next = vector.get(this.#doc.agent) ?? 0;
    vector.set(this.#doc.agent, this.#sent);
    this.#sent = next;
    this.#answer(vector);
  }

  #sendPresence(): void {
    this.#send(encodeMessage({ kind: 'presence', agent: this.#doc.agent, text: this.#presence }));
  }
}
