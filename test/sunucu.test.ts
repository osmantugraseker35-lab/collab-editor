import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { crc32 } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Doc } from '../src/crdt/doc.ts';
import { encodeOps } from '../src/crdt/update.ts';
import { split } from '../src/sync/protocol.ts';
import { startServer, type Server, type ServerOptions } from '../src/server/server.ts';
import { Store } from '../src/server/store.ts';
import { Database } from '../src/server/database.ts';
import { Accounts } from '../src/server/accounts.ts';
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
  // Ana süreci öldürülen işçiler veritabanını bir an daha açık tutar.
  await rm(folder, { recursive: true, maxRetries: 20, retryDelay: 100 });
});

async function start(change: Partial<ServerOptions> = {}): Promise<Server> {
  const server = await startServer({
    port: 0,
    host: '127.0.0.1',
    folder,
    pages: folder,
    idleMs: 20,
    tidyMs: 100,
    compactBytes: 1 << 20,
    documentBytes: 1 << 20,
    register: true,
    guests: true,
    proxied: false,
    ...change,
  });
  servers.push(server);
  return server;
}

/** Kopunca kendiliğinden yeniden bağlanan istemci. */
class Client {
  readonly doc = new Doc();
  readonly people = new Map<number, string>();
  readonly users = new Map<number, string>();
  readonly reasons: string[] = [];
  readonly link: Link;
  #socket: WebSocket | null = null;
  #url: string;
  #cookie: string;
  #stopped = false;
  /** Bu kadar parça daha gönderince bağlantı kopar. */
  cut = Infinity;

  constructor(port: number, room = ROOM, cookie = '') {
    this.#url = `ws://127.0.0.1:${port}/esitle/${room}`;
    this.#cookie = cookie;
    this.link = new Link(this.doc, (bytes) => {
      for (const part of split(bytes)) {
        if (this.cut-- === 0) return this.#socket!.close();
        this.#socket!.send(part);
      }
    }, {
      presence: (agent, text, user) => {
        if (text) this.people.set(agent, text);
        else this.people.delete(agent);
        this.users.set(agent, user);
      },
    });
    this.#connect();
    clients.push(this);
  }

  #connect(): void {
    const socket = new WebSocket(this.#url, { headers: { cookie: this.#cookie } } as never);
    this.#socket = socket;
    socket.binaryType = 'arraybuffer';
    socket.onopen = () => this.link.open();
    socket.onmessage = ({ data }) => this.link.receive(new Uint8Array(data));
    socket.onerror = () => {};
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

/** Belgenin diskteki hâli, sunucudan bağımsız okunur. */
async function onDisk(room = ROOM): Promise<Doc> {
  const store = new Store(folder);
  const doc = new Doc();
  for (const update of store.load(room)) doc.apply(update);
  await store.close();
  return doc;
}

/** `text` veri klasöründeki dosyalardan herhangi birinde düz olarak geçiyor mu? */
async function plain(text: string): Promise<string[]> {
  const found: string[] = [];
  for (const name of await readdir(folder)) if ((await readFile(join(folder, name))).includes(text)) found.push(name);
  return found;
}

/** Düz dosyalara ek olarak şifresi açılan belge kayıtlarında da arar. */
async function anywhere(text: string): Promise<string[]> {
  const found = await plain(text);
  const store = new Store(folder);
  const rows = store.db.sql.prepare('SELECT room FROM documents').all() as { room: string }[];
  if (rows.some(({ room }) => store.load(room).some((data) => Buffer.from(data).includes(text)))) found.push('şifreli kayıt');
  await store.close();
  return found;
}

const until = (check: () => void | Promise<void>, timeout = 8000) => vi.waitFor(check, { timeout, interval: 5 });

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
  for (const path of ['/esitle/..%2f..%2fgizli', '/esitle/kisa', '/baska']) {
    const failed = await new Promise((resolve) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`);
      socket.onopen = () => resolve(false);
      socket.onerror = () => resolve(true);
    });
    expect(failed).toBe(true);
  }
});

test('1.0 sürümünün günlükleri taşınır, yarım kalmış son kayıt atılır', async () => {
  const doc = new Doc();
  doc.insert(0, 'eski belge, silinecek');
  const first = doc.encode()!;
  const vector = doc.vector();
  doc.delete(10, 11);
  const frame = (update: Uint8Array) => {
    const head = Buffer.alloc(8);
    head.writeUInt32LE(update.length, 0);
    head.writeUInt32LE(crc32(update), 4);
    return Buffer.concat([head, update]);
  };
  const cut = Buffer.from([200, 0, 0, 0, 1, 2, 3, 4, 5]);
  await writeFile(join(folder, `${ROOM}.log`), Buffer.concat([frame(first), frame(doc.encode(vector)!), cut]));

  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { port } = await start();
  expect(warn).toHaveBeenCalledOnce();
  warn.mockRestore();
  const a = new Client(port);
  await until(() => expect(a.doc.toString()).toBe('eski belge'));
  a.doc.insert(10, ' yeni metin');
  await until(() => expect(a.link.saved).toBe(true));
  expect((await readdir(folder)).filter((name) => name.includes('.log'))).toEqual([`${ROOM}.log.sifreli`]);
  expect(await anywhere('silinecek')).toEqual([]);
});

test('sunucu kapanırken bekleyen başlık yazılır', async () => {
  const server = await start({ tidyMs: 60_000 });
  const a = new Client(server.port);
  a.doc.insert(0, 'Toplantı notları');
  await until(() => expect(a.link.saved).toBe(true));
  await server.close();
  const store = new Store(folder);
  const { title } = store.db.sql.prepare('SELECT title FROM documents').get()!;
  expect(store.readTitle(ROOM, title as string)).toBe('Toplantı notları');
  await store.close();
});

// Windows'ta her `fsync` pahalı, altmış tur varsayılan süreye sığmıyor.
test('kayıt büyüyünce özetlenir, metin ve sonraki yazmalar korunur', { timeout: 60_000 }, async () => {
  const first = await start({ compactBytes: 4000, tidyMs: 60_000 });
  const a = new Client(first.port);
  const random = new Random(7);
  const store = new Store(folder);
  let rows = 0;
  for (let round = 0; round < 60; round++) {
    for (let i = 0; i < 10; i++) {
      a.doc.insert(random.below(a.doc.length + 1), 'yaz');
      if (a.doc.length > 100) a.doc.delete(random.below(a.doc.length - 40), 20);
    }
    await until(() => expect(a.link.saved).toBe(true));
    rows = Math.max(rows, store.load(ROOM).length);
  }
  await store.close();
  // Özetlenmese altmış turun her biri en az bir satır bırakırdı.
  expect(rows).toBeGreaterThan(1);
  expect(rows).toBeLessThan(400);
  const text = a.doc.toString();
  a.stop();
  await first.close();
  expect((await onDisk()).toString()).toBe(text);
  const second = await start();
  const b = new Client(second.port);
  await until(() => expect(b.doc.toString()).toBe(text));
});

test('silinen metin veri klasöründeki hiçbir dosyada kalmaz', async () => {
  const { port } = await start();
  const [a, b] = [new Client(port), new Client(port)];
  a.doc.insert(0, 'parola: gizli-parola-123 bitti');
  await until(() => expect(b.doc.length).toBe(30));
  await until(async () => expect(await anywhere('gizli-parola')).toEqual(['şifreli kayıt']));
  b.doc.delete(8, 16);
  await until(async () => expect(await anywhere('gizli-parola')).toEqual([]));
  const c = new Client(port);
  await until(() => expect(c.doc.toString()).toBe('parola:  bitti'));
  // Silinen yerin yanına yazmak ve silmeyi geri almak hâlâ çalışır.
  a.doc.insert(8, 'yok');
  await until(() => expect(c.doc.toString()).toBe('parola: yok bitti'));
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

test('boyut sınırını aşan belge uzatılamaz, kısaltılınca yeniden yazılır', async () => {
  const { port } = await start({ compactBytes: 100, documentBytes: 2000 });
  const a = new Client(port);
  a.doc.insert(0, 'x'.repeat(1500));
  a.doc.insert(0, 'y'.repeat(1500));
  await until(() => expect(a.link.saved).toBe(true));
  await new Promise((resolve) => setTimeout(resolve, 200));
  a.doc.insert(0, 'fazlası');
  await until(() => expect(a.reasons).toContain('belge boyut sınırını aştı'));
  const b = new Client(port);
  await until(() => expect(b.doc.length).toBe(3000));
  a.doc.delete(0, 2000);
  await until(() => expect(b.doc.toString()).toBe('x'.repeat(1007)));
  await until(() => expect(a.link.saved).toBe(true));
  await new Promise((resolve) => setTimeout(resolve, 200));
  b.doc.insert(0, 'yeniden ');
  await until(() => expect([b.link.saved, a.doc.length]).toEqual([true, 1015]));
  expect(b.reasons).toEqual([]);
});

test('4 MB sınırı kalktı: çok yazılıp silinen belge küçük kalır, büyük belge yazılmaya devam eder', async () => {
  const { port } = await start({ documentBytes: 32 << 20 });
  const a = new Client(port);
  const page = 'Bir sayfalık metin. '.repeat(5000);
  for (let i = 0; i < 60; i++) {
    a.doc.insert(0, page);
    if (i < 10) a.doc.delete(0, page.length);
    await until(() => expect(a.link.saved).toBe(true));
  }
  const b = new Client(port);
  await until(() => expect(b.doc.length).toBe(50 * page.length));
  b.doc.insert(0, 'son söz');
  await until(() => expect([b.link.saved, a.doc.length]).toEqual([true, 50 * page.length + 7]));
  expect([a.reasons, b.reasons]).toEqual([[], []]);
});

test('sınır yokken 60 MB belge istemciler ve sunucular arasında geçer, yeniden açılır', { timeout: 90_000 }, async () => {
  const text = 'Uzun bir satır.\n'.repeat((60 << 20) / 16);
  const first = await start({ documentBytes: Infinity, compactBytes: 1 << 30, tidyMs: 60_000 });
  const second = await start({ documentBytes: Infinity, compactBytes: 1 << 30, tidyMs: 60_000 });
  const a = new Client(first.port);
  const b = new Client(second.port);
  await until(() => expect([a.link.saved, b.link.saved]).toEqual([true, true]));
  a.doc.insert(0, text);
  await until(() => expect(b.doc.length).toBe(text.length), 60_000);
  b.doc.insert(0, 'son ');
  await until(() => expect(a.doc.length).toBe(text.length + 4), 60_000);
  expect([a.reasons, b.reasons]).toEqual([[], []]);
  for (const client of [a, b]) client.stop();
  await first.close();
  await second.close();
  const store = new Store(folder);
  const { rows, largest } = store.db.sql.prepare('SELECT count(*) AS rows, max(length(data)) AS largest FROM updates').get()!;
  await store.close();
  expect(rows).toBeGreaterThan(60);
  // Her satırda 1 MB metin, başında ve sonunda şifreleme payı.
  expect(largest).toBeLessThanOrEqual((1 << 20) + 28);
  const c = new Client((await start({ documentBytes: Infinity })).port);
  await until(() => expect(c.doc.length).toBe(text.length + 4), 60_000);
  expect(c.doc.toString() === 'son ' + text).toBe(true);
  expect(c.reasons).toEqual([]);
});

test('yarıda kopan parçalı gönderim yeniden bağlanınca tamamlanır', async () => {
  const { port } = await start({ documentBytes: Infinity });
  const a = new Client(port);
  await until(() => expect(a.link.saved).toBe(true));
  a.cut = 2;
  a.doc.insert(0, 'z'.repeat(5 << 20));
  await until(() => expect(a.cut).toBeLessThan(0));
  await until(() => expect(a.link.saved).toBe(true), 20_000);
  const b = new Client(port);
  await until(() => expect(b.doc.length).toBe(5 << 20), 20_000);
});

test('sınır verilince parçalı gönderim de sınırda reddedilir', async () => {
  const { port } = await start({ documentBytes: 2 << 20 });
  const a = new Client(port);
  await until(() => expect(a.link.saved).toBe(true));
  a.doc.insert(0, 'x'.repeat(5 << 20));
  await until(() => expect(a.reasons).toContain('belge boyut sınırını aştı'), 10_000);
});

test('diskte metin, başlık ve ad düz durmaz; yanlış anahtar hiçbir şeyi bozmaz', async () => {
  const server = await start();
  const session = await fetch(`http://127.0.0.1:${server.port}/api/kayit`, { method: 'POST', body: JSON.stringify({ name: 'Zehranur', password: 'uzun bir parola' }) });
  const cookie = session.headers.getSetCookie()[0].split(';')[0];
  const a = new Client(server.port, ROOM, cookie);
  a.doc.insert(0, 'Maaş listesi');
  a.link.presence = 'imleç-bilgisi';
  await until(() => expect(a.link.saved).toBe(true));
  await new Promise((resolve) => setTimeout(resolve, 200));
  for (const secret of ['Maaş', 'Zehranur', 'zehranur', 'imleç-bilgisi']) expect(await plain(secret)).toEqual([]);
  a.stop();
  await server.close();

  const before = await readFile(join(folder, 'beraber.db'));
  vi.stubEnv('BERABER_DB_KEY', 'bambaşka bir anahtar');
  expect(() => new Store(folder)).toThrow('anahtar bu kayıtların anahtarı değil');
  vi.unstubAllEnvs();
  expect((await readFile(join(folder, 'beraber.db'))).equals(before)).toBe(true);
  expect((await onDisk()).toString()).toBe('Maaş listesi');
});

test('düz metinli eski veritabanı kayıpsız şifrelenir, kalıntı bırakmaz', async () => {
  const old = new DatabaseSync(join(folder, 'beraber.db'));
  old.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE documents(room TEXT PRIMARY KEY, owner INTEGER, link TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', deleted INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL) STRICT, WITHOUT ROWID;
    CREATE TABLE updates(seq INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT NOT NULL, server TEXT NOT NULL, at INTEGER NOT NULL, data BLOB NOT NULL, more INTEGER NOT NULL DEFAULT 0) STRICT;`);
  const doc = new Doc();
  doc.insert(0, 'eski gizli kayıt '.repeat(2000));
  old.prepare("INSERT INTO documents(room, link, title, created_at) VALUES (?, 'write', 'eski gizli başlık', 0)").run(ROOM);
  old.prepare("INSERT INTO updates(room, server, at, data) VALUES (?, 'x', 0, ?)").run(ROOM, doc.encode()!);
  old.close();
  expect((await onDisk()).toString()).toBe(doc.toString());
  expect(await plain('gizli')).toEqual([]);
});

test('2.0 veritabanı açılır', async () => {
  const old = new DatabaseSync(join(folder, 'beraber.db'));
  old.exec('CREATE TABLE updates(seq INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT NOT NULL, server TEXT NOT NULL, at INTEGER NOT NULL, data BLOB NOT NULL) STRICT');
  const doc = new Doc();
  doc.insert(0, 'eski kayıt');
  old.prepare("INSERT INTO updates(room, server, at, data) VALUES (?, 'x', 0, ?)").run(ROOM, doc.encode()!);
  old.close();
  expect((await onDisk()).toString()).toBe('eski kayıt');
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

test.each([1, 3])('%i süreç yazarken öldürülür: kaydedildi denen her şey diskte', { timeout: 40_000 }, async (processes) => {
  const main = join(import.meta.dirname, '../src/server/main.ts');
  let child: ChildProcess;
  const launch = async (port: number) => {
    child = spawn(process.execPath, [main, '--port', String(port), '--veri', folder, '--surec', String(processes)], { stdio: ['ignore', 'pipe', 'inherit'] });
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
      // Disk tek başına, istemciler yeniden bağlanmadan önce okunur.
      const disk = await onDisk();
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

describe('hesaplar ve yetkiler', () => {
  const PASSWORD = 'uzun bir parola';

  function api(port: number, cookie = '') {
    return async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const response = await fetch(`http://127.0.0.1:${port}/api/${path}`, {
        method,
        headers: { cookie, ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const cookies = response.headers.get('set-cookie') ?? '';
      return { status: response.status, body: await response.json(), cookies, session: cookies.split(';')[0] };
    };
  }

  async function register(port: number, name: string): Promise<string> {
    const { status, session } = await api(port)('POST', 'kayit', { name, password: PASSWORD });
    expect(status).toBe(200);
    return session;
  }

  test('hesapla açılan belgeye yalnızca izin verilen girer, izin kalkınca çıkar', async () => {
    const { port } = await start();
    const [ayse, berk] = [await register(port, 'Ayşe'), await register(port, 'Berk')];
    const owner = new Client(port, ROOM, ayse);
    owner.doc.insert(0, 'özel');
    owner.link.presence = '{}';
    await until(() => expect(owner.link.saved).toBe(true));
    const [friend, guest] = [new Client(port, ROOM, berk), new Client(port)];
    await until(() => expect([friend.reasons[0], guest.reasons[0]]).toEqual(['izin yok', 'izin yok']));
    expect([friend.doc.length, guest.doc.length]).toEqual([0, 0]);

    // Üye okur, misafir hâlâ giremez.
    const share = (link: string, members: unknown[]) => api(port, ayse)('PUT', `belge/${ROOM}`, { link, members });
    expect((await share('none', [{ name: 'BERK', access: 'read' }])).status).toBe(200);
    await until(() => expect(friend.doc.toString()).toBe('özel'));
    expect([friend.link.writable, guest.doc.length]).toEqual([false, 0]);
    await until(() => expect([...friend.users.values()]).toEqual(['Ayşe']));
    friend.doc.insert(0, 'izinsiz ');
    friend.raw(encodeMessage({ kind: 'update', update: friend.doc.encode(owner.doc.vector())! }));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(owner.doc.toString()).toBe('özel');

    // Yazma izni gelince arada yazdığı da gider.
    await share('read', [{ name: 'Berk', access: 'write' }]);
    await until(() => expect(owner.doc.toString()).toBe('izinsiz özel'));
    await until(() => expect(guest.doc.toString()).toBe('izinsiz özel'));
    expect(guest.link.writable).toBe(false);

    await share('none', []);
    const count = friend.reasons.length;
    await until(() => expect(friend.reasons.length).toBeGreaterThan(count));
    owner.doc.insert(0, 'yine ');
    await until(() => expect(owner.link.saved).toBe(true));
    expect([friend.doc.toString(), guest.doc.toString()]).toEqual(['izinsiz özel', 'izinsiz özel']);
  });

  test('paylaşımı ve silmeyi yalnızca sahibi yapar, silinen adres yeniden açılmaz', async () => {
    const { port } = await start();
    const [ayse, berk] = [await register(port, 'Ayşe'), await register(port, 'Berk')];
    const owner = new Client(port, ROOM, ayse);
    owner.doc.insert(0, 'silinecek-belge');
    await until(() => expect(owner.link.saved).toBe(true));
    const open = { link: 'write', members: [] };
    expect((await api(port)('PUT', `belge/${ROOM}`, open)).status).toBe(401);
    expect((await api(port, berk)('PUT', `belge/${ROOM}`, open)).status).toBe(403);
    expect((await api(port, berk)('DELETE', `belge/${ROOM}`)).status).toBe(403);
    expect((await api(port, berk)('GET', `belge/${ROOM}`)).body).toMatchObject({ access: 'none', owner: null, members: [] });
    expect((await api(port, ayse)('PUT', `belge/${ROOM}`, { link: 'none', members: [{ name: 'yok', access: 'read' }] })).body.error).toContain('yok');
    await until(async () => expect((await api(port, ayse)('GET', 'belgeler')).body).toMatchObject([{ room: ROOM, title: 'silinecek-belge', access: 'write' }]));

    expect((await api(port, ayse)('DELETE', `belge/${ROOM}`)).status).toBe(200);
    await until(() => expect(owner.reasons).toContain('belge silindi'));
    await until(async () => expect(await anywhere('silinecek-belge')).toEqual([]));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await onDisk()).length).toBe(0);
    expect((await api(port, ayse)('GET', 'belgeler')).body).toEqual([]);
  });

  test('misafir belgesini adresi bilen herkes yazar, misafir kapalıysa açılamaz', async () => {
    const first = await start();
    const [a, b] = [new Client(first.port), new Client(first.port)];
    a.doc.insert(0, 'ortak');
    await until(() => expect([b.doc.toString(), b.link.writable]).toEqual(['ortak', true]));
    const closed = await start({ guests: false, register: false });
    const c = new Client(closed.port, 'yenibelge');
    await until(() => expect(c.reasons).toContain('izin yok'));
    const old = new Client(closed.port);
    await until(() => expect(old.doc.toString()).toBe('ortak'));
    expect((await api(closed.port)('POST', 'kayit', { name: 'Can', password: PASSWORD })).status).toBe(403);
  });

  test('giriş, çıkış, parola değiştirme', async () => {
    const { port } = await start();
    const phone = await register(port, 'Işık');
    const post = (path: string, body: unknown, cookie = '', headers = {}) => api(port, cookie)('POST', path, body, headers);
    expect((await post('kayit', { name: 'IŞIK', password: PASSWORD })).status).toBe(409);
    expect((await post('kayit', { name: 'kısa', password: '1234567' })).status).toBe(400);
    const { session: laptop, cookies } = await post('giris', { name: 'ışık', password: PASSWORD });
    expect(cookies).toMatch(/HttpOnly; SameSite=Strict/);
    expect((await api(port, laptop)('GET', 'ben')).body).toEqual({ name: 'Işık', register: true });
    // Başka sitedeki bir sayfanın isteği çerez gelse de işlenmez.
    expect((await post('cikis', {}, laptop, { origin: 'https://baska.example' })).status).toBe(403);

    const changed = await post('parola', { current: PASSWORD, next: 'yeni uzun parola' }, laptop);
    expect(changed.status).toBe(200);
    const names = await Promise.all([phone, laptop, changed.session].map(async (cookie) => (await api(port, cookie)('GET', 'ben')).body.name));
    expect(names).toEqual([null, null, 'Işık']);
    await post('cikis', {}, changed.session);
    expect((await api(port, changed.session)('GET', 'ben')).body.name).toBe(null);
    expect(await anywhere(PASSWORD)).toEqual([]);

    const tries = await Promise.all(Array.from({ length: 8 }, () => post('giris', { name: 'Işık', password: 'yanlış parola' })));
    expect(tries.map(({ status }) => status).sort()).toEqual([401, 401, 401, 401, 401, 429, 429, 429]);
    expect((await post('giris', { name: 'Işık', password: 'yeni uzun parola' })).status).toBe(429);
  });
});

describe('aynı klasörde birden çok sunucu', () => {
  test('yazılanlar ve imleçler sunucular arasında geçer, silinen metin ikisinden de çıkar', async () => {
    const [one, two] = [await start(), await start()];
    const [a, b] = [new Client(one.port), new Client(two.port)];
    a.link.presence = 'ayşe';
    b.link.presence = 'berk';
    const random = new Random(11);
    for (let i = 0; i < 300; i++) {
      const { doc } = random.pick([a, b]);
      if (doc.length > 60 && random.chance(0.4)) doc.delete(random.below(doc.length - 20), 15);
      else doc.insert(random.below(doc.length + 1), 'gizli söz ');
      if (i % 5 === 0) await new Promise((resolve) => setTimeout(resolve, 3));
    }
    await until(() => expect([a.link.saved, b.link.saved, a.doc.toString()]).toEqual([true, true, b.doc.toString()]));
    await until(() => expect([[...a.people.values()], [...b.people.values()]]).toEqual([['berk'], ['ayşe']]));
    a.doc.delete(0, a.doc.length);
    a.doc.insert(0, 'temiz');
    await until(() => expect(b.doc.toString()).toBe('temiz'));
    await until(async () => expect(await anywhere('gizli')).toEqual([]));
    b.stop();
    await until(() => expect(a.people.size).toBe(0));
    expect((await onDisk()).toString()).toBe('temiz');
  });

  test('bir sunucuda kalkan izin ötekinde de kalkar', async () => {
    const [one, two] = [await start(), await start()];
    const post = (body: unknown) => fetch(`http://127.0.0.1:${one.port}/api/kayit`, { method: 'POST', body: JSON.stringify(body) });
    const cookie = (await post({ name: 'Ayşe', password: 'uzun bir parola' })).headers.get('set-cookie')!.split(';')[0];
    const owner = new Client(one.port, ROOM, cookie);
    owner.doc.insert(0, 'metin');
    await until(() => expect(owner.link.saved).toBe(true));
    const share = (link: string) =>
      fetch(`http://127.0.0.1:${one.port}/api/belge/${ROOM}`, { method: 'PUT', headers: { cookie }, body: JSON.stringify({ link, members: [] }) });
    await share('read');
    const guest = new Client(two.port);
    await until(() => expect(guest.doc.toString()).toBe('metin'));
    const before = guest.reasons.length;
    await share('none');
    await until(() => expect(guest.reasons.length).toBeGreaterThan(before));
    expect(guest.reasons.at(-1)).toBe('izin yok');
  });
});

test('silinen belgenin başlığı geri yazılmaz', async () => {
  const { port } = await start({ tidyMs: 60_000, idleMs: 60_000 });
  const a = new Client(port);
  a.doc.insert(0, 'maaş listesi');
  await until(() => expect(a.link.saved).toBe(true));
  const store = new Store(folder);
  await store.db.write(() => store.db.sql.prepare("UPDATE documents SET deleted = 1, title = '' WHERE room = ?").run(ROOM));
  await new Promise((resolve) => setTimeout(resolve, 2600));
  expect(store.db.sql.prepare('SELECT title FROM documents').get()!.title).toBe('');
  await store.close();
});

test('parola değişince eski parolayla yolda olan giriş oturum açamaz', async () => {
  const store = new Store(folder);
  const accounts = new Accounts(store, true);
  const user = await accounts.register('ece', 'eskiparola1');
  const entering = await accounts.login('ece', 'eskiparola1', '1');
  await accounts.setPassword(user.id, 'yeniparola1');
  await expect(accounts.openSession(entering)).rejects.toThrow();
  expect(await accounts.openSession(await accounts.login('ece', 'yeniparola1', '1'))).toBeTruthy();
  await store.close();
});

test('günlükte bozulan kayıttan sonrakiler kurtarılır, aslı şifreli saklanır', async () => {
  const [a, b] = [new Doc(), new Doc()];
  a.insert(0, 'ilk kayıt ');
  b.insert(0, 'sondaki kayıt');
  const frame = (update: Uint8Array) => {
    const head = Buffer.alloc(8);
    head.writeUInt32LE(update.length, 0);
    head.writeUInt32LE(crc32(update), 4);
    return Buffer.concat([head, update]);
  };
  const c = new Doc();
  c.insert(0, 'ortadaki bozuk');
  const damaged = frame(c.encode()!);
  damaged[damaged.length - 1] ^= 1;
  await writeFile(join(folder, `${ROOM}.log`), Buffer.concat([frame(a.encode()!), damaged, frame(b.encode()!)]));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { port } = await start();
  expect(warn).toHaveBeenCalled();
  warn.mockRestore();
  const client = new Client(port);
  await until(() => expect(client.doc.toString()).toContain('sondaki kayıt'));
  expect(client.doc.toString()).toContain('ilk kayıt');
  expect((await readdir(folder)).filter((name) => name.includes('.log'))).toEqual([`${ROOM}.log.sifreli`]);
  expect(await plain('ortadaki')).toEqual([]);
  const store = new Store(folder);
  expect(store.seal.open(await readFile(join(folder, `${ROOM}.log.sifreli`)), ROOM).includes('sondaki')).toBe(true);
  await store.close();
});

test('bozuk bekleyen işlem ikinci süreci düşürmez', async () => {
  const [first, second] = [await start(), await start()];
  const victim = new Client(first.port);
  victim.doc.insert(0, 'ab');
  await until(() => expect(victim.link.saved).toBe(true));
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const bad = new Client(second.port);
  await until(() => expect(bad.doc.toString()).toBe('ab'));
  const agent = victim.doc.agent;
  bad.raw(encodeMessage({ kind: 'update', update: encodeOps([[{ kind: 'insert', agent: 666, seq: 0, text: 'z', left: { agent, seq: 2 }, right: { agent, seq: 0 } }]]) }));
  await new Promise((resolve) => setTimeout(resolve, 200));
  victim.doc.insert(2, 'q');
  await until(() => expect(victim.link.saved).toBe(true));
  const late = new Client(second.port);
  await until(() => expect(late.doc.toString()).toBe('abq'));
  log.mockRestore();
});

test('özetleme diskteki eksiği olan işlemi silmez', async () => {
  const store = new Store(folder);
  const early = encodeOps([[{ kind: 'insert', agent: 9, seq: 1, text: 'b', left: null, right: null }]]);
  await store.db.write(() => {
    store.create(ROOM, null);
    store.append(ROOM, early);
  });
  const server = await start({ compactBytes: 100, tidyMs: 60_000 });
  const a = new Client(server.port);
  for (let i = 0; i < 30; i++) {
    a.doc.insert(0, 'uzun bir satır ');
    await until(() => expect(a.link.saved).toBe(true));
  }
  await server.close();
  const doc = new Doc();
  for (const data of store.load(ROOM)) doc.apply(data);
  doc.apply(encodeOps([[{ kind: 'insert', agent: 9, seq: 0, text: 'a', left: null, right: null }]]));
  expect([doc.pending, doc.toString().includes('ab')]).toEqual([0, true]);
  await store.close();
});

test('hata veren dış değişiklik görülmüş sayılmaz, yeniden denenir', async () => {
  const path = join(folder, 'iki.db');
  const [reader, writer] = [new Database(path, 'CREATE TABLE IF NOT EXISTS t (x)', false), new Database(path, 'CREATE TABLE IF NOT EXISTS t (x)', false)];
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  let calls = 0;
  reader.watch(() => {
    if (++calls === 1) throw new Error('geçici');
  });
  await writer.write(() => writer.sql.prepare('INSERT INTO t VALUES (1)').run());
  await until(() => expect(calls).toBe(2));
  log.mockRestore();
  await reader.close();
  await writer.close();
});

test('yetki değişikliği işlenirken hata olursa yeniden denenir', async () => {
  const [reader, writer] = [new Store(folder), new Store(folder)];
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  let calls = 0;
  reader.watch(() => false, () => {}, () => {
    if (++calls === 1) throw new Error('geçici');
  });
  await writer.db.write(() => writer.permissionsChanged());
  await until(() => expect(calls).toBe(2));
  log.mockRestore();
  await reader.close();
  await writer.close();
});
