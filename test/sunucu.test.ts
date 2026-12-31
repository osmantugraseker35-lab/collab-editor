import { spawn, type ChildProcess } from 'node:child_process';
import { appendFile, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { Doc } from '../src/crdt/doc.ts';
import { encodeOps } from '../src/crdt/update.ts';
import { Log } from '../src/server/log.ts';
import { startServer, type Server, type ServerOptions } from '../src/server/server.ts';
import { Link } from '../src/sync/link.ts';
import { encodeMessage } from '../src/sync/protocol.ts';
import { Random } from './random.ts';

const ROOM = 'deneme00';
let folder: string;
let servers: Server[] = [];
let clients: Client[] = [];

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'beraber-'));
});

afterEach(async () => {
  for (const client of clients) client.stop();
  for (const server of servers) await server.close();
  [servers, clients] = [[], []];
  await rm(folder, { recursive: true });
});

async function start(change: Partial<ServerOptions> = {}): Promise<Server> {
  const server = await startServer({
    port: 0,
    host: '127.0.0.1',
    folder,
    pages: folder,
    idleMs: 20,
    compactBytes: 1 << 20,
    documentBytes: 1 << 20,
    ...change,
  });
  servers.push(server);
  return server;
}

/** Kopunca kendiliğinden yeniden bağlanan istemci. */
class Client {
  readonly doc = new Doc();
  readonly people = new Map<number, string>();
  readonly reasons: string[] = [];
  readonly link: Link;
  #socket: WebSocket | null = null;
  #url: string;
  #stopped = false;

  constructor(port: number, room = ROOM) {
    this.#url = `ws://127.0.0.1:${port}/esitle/${room}`;
    this.link = new Link(this.doc, (bytes) => this.#socket!.send(bytes), {
      presence: (agent, text) => (text ? this.people.set(agent, text) : this.people.delete(agent)),
    });
    this.#connect();
    clients.push(this);
  }

  #connect(): void {
    const socket = new WebSocket(this.#url);
    this.#socket = socket;
    socket.binaryType = 'arraybuffer';
    socket.onopen = () => this.link.open();
    socket.onmessage = ({ data }) => this.link.receive(new Uint8Array(data));
    socket.onclose = ({ reason }) => {
      if (reason) this.reasons.push(reason);
      this.link.close();
      if (!this.#stopped) setTimeout(() => this.#connect(), 15);
    };
  }

  raw(bytes: Uint8Array<ArrayBuffer>): void {
    this.#socket!.send(bytes);
  }

  stop(): void {
    this.#stopped = true;
    this.#socket!.close();
  }
}

const until = (check: () => void | Promise<void>) => vi.waitFor(check, { timeout: 8000, interval: 5 });

test('bağlananlar aynı metni görür, ayrılanın imleci kalkar', async () => {
  const { port } = await start();
  const a = new Client(port);
  a.doc.insert(0, 'bağlanmadan önce yazılan');
  a.link.presence = 'ayşe';
  const b = new Client(port);
  await until(() => expect(b.doc.toString()).toBe('bağlanmadan önce yazılan'));
  await until(() => expect([...b.people.values()]).toEqual(['ayşe']));
  b.doc.delete(0, 11);
  b.link.presence = 'berk';
  await until(() => expect(a.doc.toString()).toBe(' önce yazılan'));
  await until(() => expect([a.link.saved, b.link.saved]).toEqual([true, true]));
  expect([...a.people.values()]).toEqual(['berk']);
  a.stop();
  await until(() => expect(b.people.size).toBe(0));
});

test('farklı belgeler karışmaz, geçersiz ada bağlanılmaz', async () => {
  const { port } = await start();
  const [a, b] = [new Client(port, 'birinci0'), new Client(port, 'ikinci00')];
  a.doc.insert(0, 'a');
  b.doc.insert(0, 'b');
  await until(() => expect([a.link.saved, b.link.saved]).toEqual([true, true]));
  expect((await readdir(folder)).sort()).toEqual(['birinci0.log', 'ikinci00.log']);
  for (const path of ['/esitle/..%2f..%2fgizli', '/esitle/kisa', '/baska']) {
    const failed = await new Promise((resolve) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`);
      socket.onopen = () => resolve(false);
      socket.onerror = () => resolve(true);
    });
    expect(failed).toBe(true);
  }
});

test('belge diskte kalır, yarım kalmış son kayıt atılır', async () => {
  const first = await start();
  const a = new Client(first.port);
  a.doc.insert(0, 'kalıcı');
  await until(() => expect(a.link.saved).toBe(true));
  a.stop();
  await first.close();
  const path = join(folder, `${ROOM}.log`);
  const { size } = await stat(path);
  await appendFile(path, Buffer.from([200, 0, 0, 0, 1, 2, 3, 4, 5]));

  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const second = await start();
  const b = new Client(second.port);
  await until(() => expect(b.doc.toString()).toBe('kalıcı'));
  expect((await stat(path)).size).toBe(size);
  expect((await readFile(`${path}.kesilen`)).length).toBe(9);
  expect(warn).toHaveBeenCalledOnce();
  warn.mockRestore();
  b.doc.insert(6, ' metin');
  await until(() => expect(b.link.saved).toBe(true));
});

test('günlük büyüyünce özetlenir, metin ve sonraki yazmalar korunur', async () => {
  const first = await start({ compactBytes: 4000 });
  const a = new Client(first.port);
  const random = new Random(7);
  const path = join(folder, `${ROOM}.log`);
  let largest = 0;
  let shrunk = 0;
  for (let round = 0; round < 60; round++) {
    for (let i = 0; i < 10; i++) {
      const at = random.below(a.doc.length + 1);
      a.doc.insert(at, 'yaz');
      if (a.doc.length > 100) a.doc.delete(random.below(a.doc.length - 40), 20);
    }
    await until(() => expect(a.link.saved).toBe(true));
    const { size } = await stat(path).catch(() => ({ size: largest }));
    if (size < largest) shrunk++;
    largest = size;
  }
  expect(shrunk).toBeGreaterThan(0);
  const text = a.doc.toString();
  a.stop();
  await first.close();
  const second = await start();
  const b = new Client(second.port);
  await until(() => expect(b.doc.toString()).toBe(text));
});

test('bozuk ileti yalnızca göndereni düşürür', async () => {
  const { port } = await start();
  const [good, bad] = [new Client(port), new Client(port)];
  good.doc.insert(0, 'sağlam');
  await until(() => expect(bad.doc.toString()).toBe('sağlam'));
  const orphan = encodeOps([
    [{ kind: 'insert', agent: 5, seq: 0, text: 'x', left: { agent: 5, seq: 0 }, right: null }],
  ]);
  for (const bytes of [new Uint8Array([99]), new Uint8Array(), encodeMessage({ kind: 'update', update: orphan })]) {
    const count = bad.reasons.length;
    bad.raw(new Uint8Array(bytes));
    await until(() => expect(bad.reasons.length).toBe(count + 1));
    await until(() => expect(bad.link.saved).toBe(true));
    bad.doc.insert(bad.doc.length, '.');
    await until(() => expect(good.doc.toString()).toBe(bad.doc.toString()));
  }
  expect(good.reasons).toEqual([]);
});

test('boyut sınırını aşan belgeye yazılmaz ama okunur', async () => {
  const { port } = await start({ compactBytes: 100, documentBytes: 2000 });
  const a = new Client(port);
  a.doc.insert(0, 'x'.repeat(3000));
  await until(() => expect(a.link.saved).toBe(true));
  // Sınır özetlemeden sonra ölçülür.
  await new Promise((resolve) => setTimeout(resolve, 200));
  a.doc.insert(0, 'fazlası');
  await until(() => expect(a.reasons).toContain('belge boyut sınırını aştı'));
  const b = new Client(port);
  await until(() => expect(b.doc.toString()).toBe('x'.repeat(3000)));
});

test('sayfalar dışındaki dosyalar okunamaz', async () => {
  await writeFile(join(folder, 'index.html'), '<p>merhaba');
  const { port } = await start({ folder: join(folder, 'veri') });
  const get = (path: string) => fetch(`http://127.0.0.1:${port}${path}`);
  const page = await get('/');
  expect([page.status, await page.text(), page.headers.get('referrer-policy')]).toEqual([200, '<p>merhaba', 'no-referrer']);
  for (const path of ['/..%2f..%2fpackage.json', '/veri', '/index.html/']) expect((await get(path)).status).toBe(404);
  expect((await fetch(`http://127.0.0.1:${port}/`, { method: 'POST' })).status).toBe(405);
});

test('süreç yazarken öldürülür: kaydedildi denen her şey diskte', { timeout: 40_000 }, async () => {
  const main = join(import.meta.dirname, '../src/server/main.ts');
  let child: ChildProcess;
  const launch = async (port: number) => {
    child = spawn(process.execPath, [main, '--port', String(port), '--veri', folder], { stdio: ['ignore', 'pipe', 'inherit'] });
    const line = await new Promise<string>((resolve) => child.stdout!.once('data', (data) => resolve(String(data))));
    return Number(new URL(line.trim()).port);
  };
  const kill = () =>
    new Promise((resolve) => {
      child.once('exit', resolve);
      child.kill('SIGKILL');
    });
  const port = await launch(0);
  const random = new Random(3);
  try {
    const writers = [new Client(port), new Client(port), new Client(port)];
    let confirmed = 0;
    for (let round = 0; round < 8; round++) {
      const end = performance.now() + 60 + random.below(150);
      while (performance.now() < end) {
        const { doc } = random.pick(writers);
        if (doc.length > 30 && random.chance(0.3)) doc.delete(random.below(doc.length - 10), 5);
        else doc.insert(random.below(doc.length + 1), 'metin ');
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      const saved = writers.map((writer) => writer.link.savedVector);
      await kill();
      // Diskteki günlük tek başına, istemciler yeniden bağlanmadan önce okunur.
      const { log, updates } = await Log.open(join(folder, `${ROOM}.log`));
      await log.close();
      const disk = new Doc();
      for (const update of updates) disk.apply(update);
      for (const vector of saved) {
        for (const [agent, next] of vector) {
          expect(disk.vector().get(agent) ?? 0).toBeGreaterThanOrEqual(next);
          confirmed += next;
        }
      }
      await launch(port);
    }
    expect(confirmed).toBeGreaterThan(1000);
    await until(() => {
      expect(writers.map((writer) => writer.link.saved)).toEqual([true, true, true]);
      expect(new Set(writers.map((writer) => writer.doc.toString())).size).toBe(1);
    });
  } finally {
    for (const client of clients) client.stop();
    await kill();
  }
});
