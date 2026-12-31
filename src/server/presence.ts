import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { busy, Database } from './database.ts';
import type { Seal } from './seal.ts';

const BEAT_MS = 2000;
const DEAD_MS = 10_000;
/** Ayrılanın boş satırı, öteki süreçler görsün diye bu kadar bekler. */
const KEEP_MS = 30_000;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS servers(id TEXT PRIMARY KEY, seen_at INTEGER NOT NULL) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS people(
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    server TEXT NOT NULL,
    room TEXT NOT NULL,
    agent INTEGER NOT NULL,
    text TEXT NOT NULL,
    user TEXT NOT NULL,
    at INTEGER NOT NULL,
    UNIQUE (server, room, agent)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS people_room ON people(room);
`;

export interface Remote {
  readonly room: string;
  readonly agent: number;
  readonly text: string;
  readonly user: string;
}

function open(folder: string): Database {
  const path = join(folder, 'anlik.db');
  try {
    return new Database(path, SCHEMA, false);
  } catch (error) {
    if (busy(error)) throw error;
    // `fsync` yapılmadığı için elektrik kesintisinde bozulabilir. İçinde kalıcı bir şey yok, baştan açılır.
    for (const end of ['', '-wal', '-shm']) rmSync(path + end, { force: true });
    return new Database(path, SCHEMA, false);
  }
}

/** İmleçleri aynı klasörü kullanan süreçler arasında taşır. */
export class Presence {
  readonly #db: Database;
  readonly #server: string;
  readonly #seal: Seal;
  readonly #sql;
  readonly #beat: NodeJS.Timeout;
  #seen: number;

  constructor(folder: string, server: string, seal: Seal, moved: (remote: Remote) => void) {
    this.#seal = seal;
    this.#db = open(folder);
    this.#server = server;
    const { sql } = this.#db;
    this.#sql = {
      last: sql.prepare("SELECT coalesce((SELECT seq FROM sqlite_sequence WHERE name = 'people'), 0) AS seq"),
      set: sql.prepare('INSERT OR REPLACE INTO people(server, room, agent, text, user, at) VALUES (?, ?, ?, ?, ?, ?)'),
      load: sql.prepare("SELECT room, agent, text, user FROM people WHERE room = ? AND server <> ? AND text <> ''"),
      since: sql.prepare('SELECT seq, room, agent, text, user FROM people WHERE seq > ? AND server <> ? ORDER BY seq'),
      beat: sql.prepare('INSERT OR REPLACE INTO servers VALUES (?, ?)'),
      dead: sql.prepare('SELECT id FROM servers WHERE seen_at < ?'),
      leave: sql.prepare(`
        INSERT OR REPLACE INTO people(server, room, agent, text, user, at)
        SELECT server, room, agent, '', '', ? FROM people WHERE server = ? AND text <> ''`),
      forget: sql.prepare('DELETE FROM servers WHERE id = ?'),
      clean: sql.prepare("DELETE FROM people WHERE text = '' AND at < ?"),
    };
    this.#seen = this.#sql.last.get()!.seq as number;
    this.#db.watch(() => {
      for (const { seq, ...remote } of this.#sql.since.all(this.#seen, server)) {
        this.#seen = seq as number;
        moved(this.#open(remote as unknown as Remote));
      }
    });
    const beat = () => void this.#db.write(() => this.#look()).catch((error) => console.error('imleçler yazılamadı', error));
    beat();
    this.#beat = setInterval(beat, BEAT_MS);
  }

  load(room: string): Remote[] {
    return (this.#sql.load.all(room, this.#server) as unknown as Remote[]).map((remote) => this.#open(remote));
  }

  set({ room, agent, text, user }: Remote): void {
    // İmleç kaybolursa bir sonraki harekette yeniden gelir, hata yazmayı durdurmasın.
    const [sealed, name] = [this.#seal.text(text, `imleç ${room}`), this.#seal.text(user, `imleç ${room}`)];
    this.#db.write(() => this.#sql.set.run(this.#server, room, agent, sealed, name, Date.now())).catch(() => {});
  }

  async close(): Promise<void> {
    clearInterval(this.#beat);
    await this.#db.write(() => this.#drop(this.#server)).catch(() => {});
    await this.#db.close();
  }

  #open({ room, agent, text, user }: Remote): Remote {
    return { room, agent, text: this.#seal.read(text, `imleç ${room}`), user: this.#seal.read(user, `imleç ${room}`) };
  }

  #look(): void {
    const now = Date.now();
    this.#sql.beat.run(this.#server, now);
    for (const { id } of this.#sql.dead.all(now - DEAD_MS)) this.#drop(id as string);
    this.#sql.clean.run(now - KEEP_MS);
  }

  #drop(server: string): void {
    this.#sql.leave.run(Date.now(), server);
    this.#sql.forget.run(server);
  }
}
