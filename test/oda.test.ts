import { expect, test } from 'vitest';
import { Doc } from '../src/crdt/doc.ts';
import { Link } from '../src/sync/link.ts';
import { Room, type Connection } from '../src/sync/room.ts';

/** İletileri elle taşınan bağlantı, sıralama teste bağlı olsun diye. */
class Wire implements Connection {
  readonly link: Link;
  readonly toRoom: Uint8Array[] = [];
  readonly toLink: Uint8Array[] = [];
  write = true;
  user = '';
  readonly #room: Room;

  constructor(doc: Doc, room: Room) {
    this.#room = room;
    this.link = new Link(doc, (bytes) => this.toRoom.push(bytes));
    room.join(this);
    this.link.open();
  }

  send(bytes: Uint8Array): void {
    this.toLink.push(bytes);
  }

  reject(reason: string): void {
    throw new Error(reason);
  }

  up(): void {
    for (const bytes of this.toRoom.splice(0)) this.#room.receive(this, bytes);
  }

  async down(): Promise<void> {
    await Promise.resolve();
    for (const bytes of this.toLink.splice(0)) this.link.receive(bytes);
  }
}

test('işlemi başkası önce getirmişse yazarına da kaydedildi denir', async () => {
  const [a, b] = [new Doc(1), new Doc(2)];
  b.insert(0, 'b yazdı');
  a.apply(b.encode()!);
  // Sunucu boş açılıyor, iki istemci de aynı işlemi taşıyor.
  const room = new Room();
  const [wireA, wireB] = [new Wire(a, room), new Wire(b, room)];
  wireA.up();
  wireB.up();
  await wireA.down();
  await wireB.down();
  wireA.up();
  wireB.up();
  await wireA.down();
  await wireB.down();
  expect(room.doc.toString()).toBe('b yazdı');
  expect([wireA.link.saved, wireB.link.saved]).toEqual([true, true]);
});

test('yazma bitmeden kaydedildi denmez', async () => {
  let finish = () => {};
  const room = new Room(() => new Promise((resolve) => (finish = resolve)));
  const doc = new Doc(1);
  const wire = new Wire(doc, room);
  wire.up();
  finish();
  await wire.down();
  doc.insert(0, 'x');
  wire.up();
  await wire.down();
  expect([room.doc.toString(), wire.link.saved]).toEqual(['x', false]);
  finish();
  await Promise.resolve();
  await wire.down();
  expect(wire.link.saved).toBe(true);
});
