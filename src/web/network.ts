import type { Doc } from '../crdt/doc.ts';
import { Link, type LinkEvents } from '../sync/link.ts';
import type { Connection, Room } from '../sync/room.ts';

/** Sayfanın içinde çalışan ağ: gecikmesi ayarlanır, bağlantı tek tek kesilir. Sunucu kodu gerçeğiyle aynıdır. */
export class FakeNetwork {
  readonly room: Room;
  latency = 0;
  /** Yolda olan ileti sayısı. */
  travelling = 0;
  readonly #changed: () => void;

  constructor(room: Room, changed: () => void) {
    this.room = room;
    this.#changed = changed;
  }

  attach(doc: Doc, events: LinkEvents): FakeCable {
    return new FakeCable(this, doc, events);
  }

  /** İletileri sırasını bozmadan geciktirir. `alive` artık doğru değilse ileti kaybolur. */
  deliver(state: { last: number }, alive: () => boolean, work: () => void): void {
    const now = performance.now();
    state.last = Math.max(state.last, now + this.latency);
    this.travelling++;
    setTimeout(() => {
      this.travelling--;
      if (alive()) work();
      this.#changed();
    }, state.last - now);
  }
}

export class FakeCable {
  readonly link: Link;
  readonly #network: FakeNetwork;
  #connection: Connection | null = null;
  #up = { last: 0 };

  constructor(network: FakeNetwork, doc: Doc, events: LinkEvents) {
    this.#network = network;
    this.link = new Link(
      doc,
      (bytes) => {
        const connection = this.#connection!;
        network.deliver(this.#up, () => this.#connection === connection, () => network.room.receive(connection, bytes));
      },
      events,
    );
  }

  get connected(): boolean {
    return this.#connection !== null;
  }

  connect(): void {
    if (this.#connection) return;
    const down = { last: 0 };
    const connection: Connection = {
      write: true,
      user: '',
      send: (bytes) =>
        this.#network.deliver(down, () => this.#connection === connection, () => this.link.receive(bytes)),
      reject: () => this.disconnect(),
    };
    this.#connection = connection;
    this.#up = { last: 0 };
    this.#network.room.join(connection);
    this.link.open();
  }

  disconnect(): void {
    if (!this.#connection) return;
    this.#network.room.leave(this.#connection);
    this.#connection = null;
    this.link.close();
  }
}
