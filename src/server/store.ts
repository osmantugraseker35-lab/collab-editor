import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Doc } from '../crdt/doc.ts';
import { Database } from './database.ts';
import { readLog } from './log.ts';
import { createSecret, readSecret, Seal } from './seal.ts';

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS users(
    id INTEGER PRIMARY KEY,
    key TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    password TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS sessions(
    token TEXT PRIMARY KEY,
    user INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS failures(key TEXT PRIMARY KEY, count INTEGER NOT NULL, until INTEGER NOT NULL) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS documents(
    room TEXT PRIMARY KEY,
    owner INTEGER REFERENCES users(id),
    link TEXT NOT NULL CHECK (link IN ('none', 'read', 'write')),
    title TEXT NOT NULL DEFAULT '',
    deleted INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS documents_owner ON documents(owner);
  CREATE TABLE IF NOT EXISTS members(
    room TEXT NOT NULL REFERENCES documents(room),
    user INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    access TEXT NOT NULL CHECK (access IN ('read', 'write')),
    PRIMARY KEY (room, user)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS members_user ON members(user);
  CREATE TABLE IF NOT EXISTS updates(
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    room TEXT NOT NULL REFERENCES documents(room),
    server TEXT NOT NULL,
    at INTEGER NOT NULL,
    data BLOB NOT NULL,
    more INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE INDEX IF NOT EXISTS updates_room ON updates(room, seq);
  CREATE TABLE IF NOT EXISTS state(id INTEGER PRIMARY KEY CHECK (id = 1), permissions INTEGER NOT NULL) STRICT;
  INSERT OR IGNORE INTO state VALUES (1, 0);
  CREATE TABLE IF NOT EXISTS seal(id INTEGER PRIMARY KEY CHECK (id = 1), mark BLOB NOT NULL) STRICT;
`;

/** SQLite bir satırda 1 GB'tan fazlasını tutamaz, büyük güncelleme art arda satırlara bölünür. */
const ROW_BYTES = 1 << 20;

const MARK = 'beraber';

interface Row {
  readonly data: Uint8Array;
  /** Güncelleme sonraki satırda sürüyor. */
  readonly more: number;
}

function assemble(seal: Seal, room: string, rows: Iterable<Row>): Uint8Array[] {
  const updates: Uint8Array[] = [];
  let parts: Uint8Array[] = [];
  for (const { data, more } of rows) {
    parts.push(seal.open(data, room));
    if (more) continue;
    updates.push(parts.length === 1 ? parts[0] : Buffer.concat(parts));
    parts = [];
  }
  return updates;
}

/** 2.0'ın tablosunda `more` yoktu. */
function migrate(sql: DatabaseSync): void {
  if (!sql.prepare("SELECT 1 FROM pragma_table_info('updates') WHERE name = 'more'").get()) {
    sql.exec('ALTER TABLE updates ADD COLUMN more INTEGER NOT NULL DEFAULT 0');
  }
}

/** Anahtarı denetler; 2.1'in düz metin kayıtlarını aynı işlemde şifreler. Yanlış anahtarda hiçbir şey değişmez. */
function unlock(sql: DatabaseSync, folder: string, lookup: (name: string) => string): { seal: Seal; sealedNow: boolean } {
  const mark = sql.prepare('SELECT mark FROM seal').get()?.mark as Uint8Array | undefined;
  if (mark) {
    const secret = readSecret(folder);
    if (!secret) throw new Error(`${folder}: kayıtlar şifreli ama anahtar yok (BERABER_DB_KEY ya da "anahtar" dosyası)`);
    const seal = new Seal(secret);
    try {
      seal.open(mark, MARK);
    } catch {
      throw new Error(`${folder}: anahtar bu kayıtların anahtarı değil`);
    }
    return { seal, sealedNow: false };
  }
  const seal = new Seal(readSecret(folder) ?? createSecret(folder));
  let old = false;
  const update = sql.prepare('UPDATE updates SET data = ? WHERE seq = ?');
  for (const { seq } of sql.prepare('SELECT seq FROM updates').all()) {
    const row = sql.prepare('SELECT room, data FROM updates WHERE seq = ?').get(seq)!;
    update.run(seal.close(row.data as Uint8Array, row.room as string), seq);
    old = true;
  }
  for (const { room, title } of sql.prepare("SELECT room, title FROM documents WHERE title <> ''").all()) {
    sql.prepare('UPDATE documents SET title = ? WHERE room = ?').run(seal.text(title as string, `title ${room}`), room);
    old = true;
  }
  for (const { id, name } of sql.prepare('SELECT id, name FROM users').all()) {
    sql.prepare('UPDATE users SET key = ?, name = ? WHERE id = ?').run(seal.lookup(lookup(name as string)), seal.text(name as string, 'name'), id);
    old = true;
  }
  // Deneme sayaçlarının anahtarında ad geçer.
  sql.exec('DELETE FROM failures');
  sql.prepare('INSERT INTO seal VALUES (1, ?)').run(seal.close(MARK, MARK));
  return { seal, sealedNow: old };
}

export interface Update {
  readonly seq: number;
  readonly room: string;
  readonly data: Uint8Array;
}

/** Belgelerin diskteki kayıtları. Aynı klasörü birden çok sunucu süreci açabilir. */
export class Store {
  readonly db: Database;
  readonly seal: Seal;
  /** Satırı hangi sürecin yazdığını ayırmak için, her açılışta yeni. */
  readonly server = randomUUID();
  /** Başka süreçlerin buraya kadar yazdıkları açık belgelere işlendi. */
  #seen: number;
  #permissions: number;
  #scrub: NodeJS.Timeout | undefined;
  readonly #sql;

  /** `lookup` hesabın adından arama anahtarını çıkarır, yalnızca eski kayıtlar şifrelenirken gerekir. */
  constructor(folder: string, lookup: (name: string) => string = (name) => name) {
    mkdirSync(folder, { recursive: true });
    let unlocked!: ReturnType<typeof unlock>;
    this.db = new Database(join(folder, 'beraber.db'), SCHEMA, true, (sql) => {
      migrate(sql);
      unlocked = unlock(sql, folder, lookup);
    });
    this.seal = unlocked.seal;
    const { sql } = this.db;
    if (unlocked.sealedNow) {
      // Eski sayfalarda ve WAL'da düz metin kalmasın. Başka süreç okuyorsa `secure_delete` yine de sıfırlamıştır.
      try {
        sql.exec('VACUUM');
        this.db.truncate();
        for (const end of ['', '-wal', '-shm']) rmSync(join(folder, `anlik.db${end}`), { force: true });
      } catch (error) {
        console.error('eski kayıtlar sıkıştırılamadı', error);
      }
    }
    this.#sql = {
      last: sql.prepare("SELECT coalesce((SELECT seq FROM sqlite_sequence WHERE name = 'updates'), 0) AS seq"),
      permissions: sql.prepare('SELECT permissions FROM state'),
      changed: sql.prepare('UPDATE state SET permissions = permissions + 1'),
      load: sql.prepare('SELECT data, more FROM updates WHERE room = ? ORDER BY seq'),
      foreign: sql.prepare('SELECT seq, room, more FROM updates WHERE seq > ? AND server <> ? ORDER BY seq'),
      data: sql.prepare('SELECT data, more FROM updates WHERE seq BETWEEN ? AND ? ORDER BY seq'),
      missed: sql.prepare('SELECT data, more FROM updates WHERE room = ? AND seq > ? AND server <> ? ORDER BY seq'),
      create: sql.prepare('INSERT OR IGNORE INTO documents(room, owner, link, created_at) VALUES (?, ?, ?, ?)'),
      append: sql.prepare(`
        INSERT INTO updates(room, server, at, data, more)
        SELECT ?1, ?2, ?3, ?4, ?5 WHERE EXISTS (SELECT 1 FROM documents WHERE room = ?1 AND deleted = 0)`),
      exists: sql.prepare('SELECT 1 FROM documents WHERE room = ? AND deleted = 0'),
      clear: sql.prepare('DELETE FROM updates WHERE room = ?'),
      title: sql.prepare('UPDATE documents SET title = ?2 WHERE room = ?1 AND deleted = 0'),
      titled: sql.prepare('SELECT title FROM documents WHERE room = ?'),
      messy: sql.prepare('SELECT room FROM updates GROUP BY room HAVING sum(more = 0) > 1 AND max(at) < ?'),
    };
    this.#seen = this.#sql.last.get()!.seq as number;
    this.#permissions = this.#sql.permissions.get()!.permissions as number;
  }

  /** `updated` başka süreçte yazılan her güncelleme için, `permitted` yetkiler değişmişse çağrılır. */
  watch(open: (room: string) => boolean, updated: (update: Update) => void, permitted: () => void): void {
    this.db.watch(() => {
      let first: number | null = null;
      for (const { seq, room, more } of this.#sql.foreign.all(this.#seen, this.server) as { seq: number; room: string; more: number }[]) {
        first ??= seq;
        if (more) continue;
        const from = first;
        first = null;
        // Okuma hata verirse `#seen` ilerlemez, sonraki turda yeniden bakılır.
        const rows = open(room) ? (this.#sql.data.all(from, seq) as unknown as Row[]) : [];
        this.#seen = seq;
        // Listeyi okuduktan sonra özetlenip silinmiş olabilir, özeti de listenin devamında gelir.
        if (rows.length !== seq - from + 1) continue;
        try {
          updated({ seq, room, data: assemble(this.seal, room, rows)[0] });
        } catch (error) {
          console.error(`${room}: başka süreçten gelen güncelleme işlenemedi`, error);
        }
      }
      const { permissions } = this.#sql.permissions.get()!;
      if (permissions === this.#permissions) return;
      permitted();
      this.#permissions = permissions as number;
    });
  }

  load(room: string): Uint8Array[] {
    return assemble(this.seal, room, this.#sql.load.all(room) as unknown as Row[]);
  }

  /** İşlem içinde çağrılır: yetkilerin değiştiğini öteki süreçlere duyurur. */
  permissionsChanged(): void {
    this.#sql.changed.run();
  }

  /** İşlem içinde çağrılır. Belge ilk yazmada kaydolur; hesapla açılan yalnızca sahibine, misafirinki adresi bilene açıktır. */
  create(room: string, owner: number | null): boolean {
    const created = this.#sql.create.run(room, owner, owner === null ? 'write' : 'none', Date.now()).changes === 1;
    if (created) this.permissionsChanged();
    return created;
  }

  /** İşlem içinde çağrılır. */
  append(room: string, update: Uint8Array): void {
    for (let at = 0; at < update.length; at += ROW_BYTES) {
      const end = at + ROW_BYTES;
      const { changes } = this.#sql.append.run(room, this.server, Date.now(), this.seal.close(update.subarray(at, end), room), end < update.length ? 1 : 0);
      if (changes !== 1) throw new Error('belge silinmiş');
    }
  }

  /**
   * Belgenin bütün satırlarının yerine tek özet koyar. Başka süreçlerin yazıp buraya henüz gelmemiş
   * satırları önce `absorb` ile içeri alınır, yoksa silinirken kaybolurlardı.
   */
  replace(room: string, absorb: (update: Uint8Array) => void, snapshot: () => { data: Uint8Array | null; waiting: Uint8Array[]; title: string }): Promise<void> {
    return this.db.write(() => {
      if (!this.#sql.exists.get(room)) return;
      for (const data of assemble(this.seal, room, this.#sql.missed.all(room, this.#seen, this.server) as unknown as Row[])) absorb(data);
      const { data, waiting, title } = snapshot();
      this.#sql.clear.run(room);
      for (const update of data ? [data, ...waiting] : waiting) this.append(room, update);
      this.#title(room, title);
    });
  }

  title(room: string, title: string): Promise<unknown> {
    return this.db.write(() => this.#title(room, title));
  }

  readTitle(room: string, sealed: string): string {
    return this.seal.read(sealed, `title ${room}`);
  }

  /** Her şifreleme başka çıkar, değişip değişmediği açılarak bakılır. */
  #title(room: string, title: string): void {
    const row = this.#sql.titled.get(room);
    if (row && this.readTitle(room, row.title as string) !== title) this.#sql.title.run(room, this.seal.text(title, `title ${room}`));
  }

  /** `before` tarihinden beri dokunulmamış, özetlenmemiş belgeler. Sunucusu özetleyemeden ölmüştür. */
  messy(before: number): string[] {
    return this.#sql.messy.all(before).map(({ room }) => room as string);
  }

  /** Silinenlerin WAL dosyasındaki eski kopyalarını da kaldırır. */
  scrub(): void {
    this.#scrub ??= setTimeout(() => {
      this.#scrub = undefined;
      if (!this.db.truncate()) this.scrub();
    }, 50);
  }

  /** 1.0'ın belge başına tuttuğu `.log` dosyalarını veritabanına taşır. */
  async importLogs(folder: string): Promise<void> {
    for (const file of await readdir(folder)) {
      const room = /^([a-z0-9]{8,40})\.log$/.exec(file)?.[1];
      if (!room) continue;
      const path = join(folder, file);
      const doc = new Doc();
      doc.forget = true;
      try {
        const { updates, lost } = await readLog(path);
        let damaged = lost;
        for (const update of updates) {
          try {
            doc.apply(update);
          } catch {
            damaged += update.length;
          }
        }
        const data = doc.encode();
        // Alınamayan bir şey varsa günlüğün aslı şifreli olarak durur.
        if (damaged > 0 || doc.pending > 0) {
          await writeFile(`${path}.sifreli`, this.seal.close(await readFile(path), room), { mode: 0o600, flush: true });
          console.warn(`${path}: ${damaged} bayt okunamadı, ${doc.pending} işlem eksik; günlüğün aslı ${file}.sifreli içinde`);
        }
        await this.db.write(() => {
          if (!data) return;
          this.create(room, null);
          this.append(room, data);
        });
        await unlink(path);
      } catch (error) {
        // Aynı anda açılan başka bir süreç taşımış olabilir.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`${path}: taşınamadı`, error);
      }
    }
  }

  async close(): Promise<void> {
    clearTimeout(this.#scrub);
    await this.db.close();
  }
}
