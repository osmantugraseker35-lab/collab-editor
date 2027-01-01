import { expect, test, vi } from 'vitest';
import { Doc } from '../src/crdt/doc.ts';
import { Writer } from '../src/crdt/bytes.ts';
import { decodeOps, encodeOps, type InsertOp } from '../src/crdt/update.ts';
import { decodeMessage, encodeMessage, split } from '../src/sync/protocol.ts';
import { Room, type Connection } from '../src/sync/room.ts';
import { FakeNetwork } from '../src/web/network.ts';
import { Link } from '../src/sync/link.ts';
import { difference } from '../src/web/editor.ts';
import { guestRoom } from '../src/web/guest.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function peer(room: Room) {
  const got: ReturnType<typeof decodeMessage>[] = [];
  const state = { rejected: '' };
  const connection: Connection = {
    write: true,
    user: '',
    send: (bytes) => got.push(decodeMessage(bytes)),
    reject: (reason) => {
      state.rejected = reason || 'x';
      room.leave(connection);
    },
  };
  room.join(connection);
  return { connection, got, state, send: (bytes: Uint8Array) => room.receive(connection, bytes) };
}

const orphan = (agent: number, seq: number, text = 'x'): InsertOp => ({ kind: 'insert', agent, seq, text, left: null, right: null });
const update = (...ops: InsertOp[]) => encodeMessage({ kind: 'update', update: encodeOps(ops.map((op) => [op])) });

test('eksik bağımlılıklı işlemler başkalarını dışarıda bırakmaz', async () => {
  const network = new FakeNetwork(new Room(), () => {});
  const host = new Doc();
  const own = network.attach(host, {});
  own.connect();
  const bad = peer(network.room);
  bad.send(update(...Array.from({ length: 10_001 }, (_, i) => orphan(666, 10 + 2 * i))));
  host.insert(0, 'ev sahibi yazdı');
  await sleep(20);
  expect(own.connected).toBe(true);
  expect(network.room.doc.toString()).toBe('ev sahibi yazdı');
  expect(network.room.doc.pending).toBe(0);
});

test('bekleyen işlem sınırı bağlantı başına bayttır, ayrılınca atılır', () => {
  const room = new Room();
  room.pendingLimit = 1000;
  const [bad, good] = [peer(room), peer(room)];
  bad.send(update(orphan(666, 10, 'y'.repeat(2000))));
  expect(bad.state.rejected).not.toBe('');
  good.send(update(orphan(5, 0, 'a')));
  expect(good.state.rejected).toBe('');
  // Atılanın bıraktığı boşluk sonradan dolsa da eski işlem dirilmez.
  good.send(update(orphan(666, 0, '0123456789')));
  expect(room.doc.toString()).not.toContain('y');
});

test('sırasız gelen işlem eksiği tamamlanınca uygulanır ve herkese ulaşır', async () => {
  const room = new Room();
  const [a, b] = [peer(room), peer(room)];
  a.send(update(orphan(7, 1, 'b')));
  b.send(update(orphan(7, 0, 'a')));
  expect(room.doc.toString().length).toBe(2);
  const seen = b.got.flatMap((message) => (message.kind === 'update' ? decodeOps(message.update) : []));
  expect(seen).toMatchObject([{ agent: 7, seq: 1, text: 'b' }]);
  await sleep(0);
  expect(a.got.some((message) => message.kind === 'saved')).toBe(true);
});

test('uzun çevrimdışı birleşme tek iletide sınıra takılmaz', () => {
  const [a, b] = [new Doc(1), new Doc(2)];
  for (let i = 0; i < 3000; i++) {
    a.insert(a.length, 'a');
    b.apply(a.encode(b.vector())!);
    b.insert(b.length, 'b');
    a.apply(b.encode(a.vector())!);
  }
  const room = new Room();
  room.pendingLimit = 1000;
  const client = peer(room);
  client.send(encodeMessage({ kind: 'update', update: a.encode()! }));
  expect(client.state.rejected).toBe('');
  expect(room.doc.toString()).toBe(a.toString());
});

test('dev sürüm vektörü yalnızca gönderenin bağlantısını kapatır', () => {
  const room = new Room();
  const client = peer(room);
  const writer = new Writer();
  writer.number(0);
  writer.number(1_000_001);
  for (let i = 0; i < 1_000_001; i++) {
    writer.number(i);
    writer.number(0);
  }
  client.send(writer.finish());
  expect(client.state.rejected).not.toBe('');
});

test('beklenmeyen hata sunucuyu değil bağlantıyı düşürür', () => {
  const room = new Room();
  const client = peer(room);
  vi.spyOn(room.doc, 'apply').mockImplementation(() => {
    throw new RangeError('Map maximum size exceeded');
  });
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  expect(() => client.send(update(orphan(5, 0, 'a')))).not.toThrow();
  expect(client.state.rejected).not.toBe('');
  log.mockRestore();
});

test('tamamlanmayan ileti sınırlıdır ve beklemekten düşer', () => {
  vi.useFakeTimers();
  const room = new Room();
  expect(room.messageLimit).toBeLessThan(Infinity);
  const part = encodeMessage({ kind: 'part', last: false, data: new Uint8Array(1000) });
  const [slow, big] = [peer(room), peer(room)];
  slow.send(part);
  room.messageLimit = 2500;
  for (let i = 0; i < 3; i++) big.send(part);
  expect(big.state.rejected).not.toBe('');
  expect(slow.state.rejected).toBe('');
  vi.advanceTimersByTime(room.partTimeoutMs + 1);
  expect(slow.state.rejected).not.toBe('');
  vi.useRealTimers();
});

test('ileti sınırından büyük belge birden çok iletiyle eşitlenir', async () => {
  const room = new Room();
  room.messageLimit = 2 << 20;
  const [a, other] = [new Doc(1), new Doc(2)];
  a.insert(0, 'ğ'.repeat(3_000_000));
  other.apply(a.encode()!);
  for (let i = 0; i < 200; i++) {
    other.insert(i * 100, 'b');
    a.apply(other.encode(a.vector())!);
    a.insert(i * 100 + 1, 'a');
    other.apply(a.encode(other.vector())!);
  }
  let rejected = '';
  let link!: Link;
  const connection: Connection = { write: true, user: '', send: (bytes) => link.receive(bytes), reject: (reason) => (rejected = reason) };
  link = new Link(a, (bytes) => {
    for (const part of split(bytes)) room.receive(connection, part);
  });
  link.singleBytes = 1 << 20;
  room.join(connection);
  link.open();
  expect(rejected).toBe('');
  expect(room.doc.pending).toBe(0);
  expect(room.doc.toString() === a.toString()).toBe(true);
}, 40_000);

test('geri yükleme farkı karakterin ortasından bölünmez', () => {
  for (const [before, after] of [['a😀', 'a😁'], ['😀b', '🨀b'], ['x😀', '😀'], ['', '😀']]) {
    const doc = new Doc();
    doc.insert(0, before);
    const change = difference(before, after);
    doc.delete(change.from, change.to - change.from);
    doc.insert(change.from, change.insert);
    expect(doc.toString()).toBe(after);
  }
});

test('davetteki belge adı yerel belgeye denk gelmez', async () => {
  const host = 'ab'.repeat(32);
  const local = 'kendibelgem123456789';
  const room = await guestRoom(host, local);
  expect(room).toMatch(/^[a-z0-9]{8,40}$/);
  expect(room).not.toBe(local);
  expect(await guestRoom(host, local)).toBe(room);
  expect(await guestRoom('cd'.repeat(32), local)).not.toBe(room);
  await expect(guestRoom(host, '../kayit')).rejects.toThrow();
  await expect(guestRoom('', local)).rejects.toThrow();
});

test('bozuk imleç bilgisi konumu bozmaz', () => {
  const doc = new Doc();
  doc.insert(0, 'abc');
  doc.delete(0, 1);
  for (const seq of [-5, 3, 2.5, 99]) expect(doc.locate({ agent: doc.agent, seq })).toBeNull();
});

test('sınırdaki belge, olmayan karakterler silinerek büyütülemez', () => {
  const room = new Room();
  const client = peer(room);
  client.send(update(orphan(1, 0, 'a'.repeat(100))));
  room.limit = 100;
  const cheat = encodeOps([
    [orphan(3, 0, 'b'.repeat(90))],
    [{ kind: 'delete', agent: 4, seq: 5, length: 200, target: { agent: 999, seq: 0 }, step: 1 }],
  ]);
  client.send(encodeMessage({ kind: 'update', update: cheat }));
  expect(client.state.rejected).not.toBe('');
  const twice = peer(room);
  const removal = { kind: 'delete', length: 50, target: { agent: 1, seq: 0 }, step: 1 } as const;
  twice.send(encodeMessage({ kind: 'update', update: encodeOps([[orphan(5, 0, 'c'.repeat(80))], [{ ...removal, agent: 6, seq: 0 }], [{ ...removal, agent: 7, seq: 0 }]]) }));
  expect(twice.state.rejected).not.toBe('');
  expect(room.doc.length).toBe(100);
});

test('dolu belgeyi küçülten çevrimdışı değişiklik parça parça reddedilmez', () => {
  const room = new Room();
  const client = new Doc();
  client.insert(0, 'a'.repeat(2_000_000));
  room.doc.apply(client.encode()!);
  room.limit = 1_000_000;
  room.measure(2_000_000);
  client.insert(0, 'b'.repeat(700_000));
  client.delete(700_000, 1_900_000);
  let rejected = '';
  let link!: Link;
  const connection: Connection = { write: true, user: '', send: (bytes) => link.receive(bytes), reject: (reason) => (rejected = reason) };
  link = new Link(client, (bytes) => {
    for (const part of split(bytes)) room.receive(connection, part);
  });
  room.join(connection);
  link.open();
  expect(rejected).toBe('');
  expect(room.doc.length).toBe(800_000);
});

test('diskten bekleyen işlemle yüklenen belge onu ilk yazanın hesabına yazmaz', () => {
  const room = new Room();
  room.doc.apply(encodeOps([[orphan(9, 1, 'b')]]));
  room.restore();
  expect(room.doc.pending).toBe(0);
  room.pendingLimit = 10;
  const first = peer(room);
  first.send(update(orphan(5, 0, 'x')));
  expect(first.state.rejected).toBe('');
  room.leave(first.connection);
  expect(room.waiting).not.toBeNull();
  peer(room).send(update(orphan(9, 0, 'a')));
  expect(room.doc.toString()).toContain('ab');
  expect(room.waiting).toBeNull();
});
