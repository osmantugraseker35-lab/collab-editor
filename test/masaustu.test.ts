/** Masaüstü sayfası, kabuk yerine sahte bir köprüyle. */
import { expect, test, vi } from 'vitest';
import { Doc } from '../src/crdt/doc.ts';
import { decodeMessage, encodeMessage } from '../src/sync/protocol.ts';

const entries = new Map<string, string>();
const posted: { t: string; [key: string]: unknown }[] = [];
const listeners = new Map<string, (() => void)[]>();
let failing = false;
const bridge = {
  queue: [],
  event: (_: object) => {},
  post(message: { t: string; [key: string]: unknown }) {
    posted.push(message);
    if (message.t === 'flush') queueMicrotask(() => bridge.event({ t: 'flushed', n: message.n, ok: !failing }));
  },
};
Object.assign(globalThis, {
  __beraber: bridge,
  localStorage: {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem(key: string, value: string) {
      entries.set(key, value);
      posted.push({ t: 'put', k: key, v: value });
    },
    removeItem: (key: string) => entries.delete(key),
  },
  addEventListener: (name: string, listener: () => void) => listeners.set(name, [...(listeners.get(name) ?? []), listener]),
});
const exe = await import('../src/web/exe.ts');
const { LocalCopy, broken } = await import('../src/web/storage.ts');
const { guestRoom } = await import('../src/web/guest.ts');

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Kayıttaki belgenin metni. */
function stored(room: string): string {
  const doc = new Doc();
  const saved = entries.get(`beraber-belge:${room}`);
  if (saved) doc.apply(exe.fromBase64(saved));
  return doc.toString();
}

test('pencere kapanırken arka plandaki belgeler de kaydedilir', async () => {
  const [a, b] = [await exe.hold('birinci000'), await exe.hold('ikinci0000')];
  a.doc.insert(0, 'bir');
  b.doc.insert(0, 'iki');
  for (const listener of listeners.get('pagehide') ?? []) listener();
  expect([stored('birinci000'), stored('ikinci0000')]).toEqual(['bir', 'iki']);
});

test('konuğa onay, yazdığı diske gittikten sonra yollanır', async () => {
  const acks = () => posted.filter((message) => message.t === 'send' && decodeMessage(exe.fromBase64(message.data as string)).kind === 'saved');
  bridge.event({ t: 'guest', id: 'g1', room: 'paylasim00', write: true });
  await sleep(20);
  const guest = new Doc();
  guest.insert(0, 'konuğun yazdığı');
  posted.length = 0;
  bridge.event({ t: 'data', id: 'g1', data: exe.toBase64(encodeMessage({ kind: 'update', update: guest.encode()! })) });
  await vi.waitFor(() => expect(acks().length).toBe(1));
  const order = posted.map((message) => (message.t === 'put' && message.k === 'beraber-belge:paylasim00' ? 'put' : message.t === 'send' && message === acks()[0] ? 'ack' : message.t));
  expect(order.indexOf('put')).toBeGreaterThanOrEqual(0);
  expect(order.indexOf('put')).toBeLessThan(order.indexOf('flush'));
  expect(order.indexOf('flush')).toBeLessThan(order.indexOf('ack'));
  expect(stored('paylasim00')).toBe('konuğun yazdığı');

  failing = true;
  posted.length = 0;
  guest.insert(0, 'yine ');
  bridge.event({ t: 'data', id: 'g1', data: exe.toBase64(encodeMessage({ kind: 'update', update: guest.encode()! })) });
  await sleep(50);
  expect(acks()).toEqual([]);
  failing = false;
});

test('okunamayan belge kaydı ezilmez, kenara alınır', async () => {
  entries.set('beraber-belge:bozukbelge', 'AAAAAAAA');
  const doc = new Doc();
  const copy = await LocalCopy.open('bozukbelge', doc);
  doc.insert(0, 'yeni');
  copy.save();
  expect([...entries].filter(([key]) => key.startsWith('beraber-bozuk:bozukbelge')).map(([, value]) => value)).toEqual(['AAAAAAAA']);
  expect(broken()).toBe(true);
});

test('eski konuk kopyası davete bağlı ada taşınır, eskisi silinmez', async () => {
  const bytes = Uint8Array.from([1, 192, 0, 2, 1, 0, 80, ...new Array(32).fill(0xab), ...new Array(16).fill(1)]);
  entries.set('beraber-davet:kendibelgem', `beraber1:${exe.toBase64(bytes).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')}`);
  entries.set('beraber-belge:kendibelgem', 'eski içerik');
  const room = await exe.adopt('kendibelgem');
  expect(room).toBe(await guestRoom('ab'.repeat(32), 'kendibelgem'));
  expect([entries.get(`beraber-belge:${room}`), entries.get('beraber-belge:kendibelgem')]).toEqual(['eski içerik', 'eski içerik']);
  expect(entries.has('beraber-davet:kendibelgem')).toBe(false);
  expect(await exe.adopt(room)).toBe(room);
  expect(await exe.adopt('kendibelgem')).toBe('kendibelgem');
});

const invite = () => {
  const bytes = Uint8Array.from([1, 192, 0, 2, 1, 0, 80, ...new Array(32).fill(0xab), ...new Array(16).fill(1)]);
  return `beraber1:${exe.toBase64(bytes).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')}`;
};

test('eski konuk adresini açmak yeni davet kodunu ezmez, sürüm geçmişi de taşınır', async () => {
  const local = await guestRoom('ab'.repeat(32), 'paylasilan1');
  entries.set('beraber-davet:paylasilan1', invite());
  entries.set('beraber-okur:paylasilan1', '1');
  entries.set('beraber-surum:paylasilan1', '[{"time":1,"text":"eski","kept":true}]');
  entries.set(`beraber-konuk:${local}`, '1');
  entries.set(`beraber-davet:${local}`, 'yeni kod');
  expect(await exe.adopt('paylasilan1')).toBe(local);
  expect(entries.get(`beraber-davet:${local}`)).toBe('yeni kod');
  expect(entries.has(`beraber-okur:${local}`)).toBe(false);
  expect(entries.get(`beraber-surum:${local}`)).toContain('eski');
});
