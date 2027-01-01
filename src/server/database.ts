import { DatabaseSync } from 'node:sqlite';

const POLL_MS = 25;
const RETRY_MS = 5;
const GIVE_UP_MS = 10_000;

interface Job {
  readonly work: () => unknown;
  readonly resolve: (value: never) => void;
  readonly reject: (error: unknown) => void;
}

// Genişletilmiş hata kodlarının (BUSY_RECOVERY gibi) alt baytı da 5'tir.
export const busy = (error: unknown) => ((error as { errcode?: number }).errcode ?? 0) % 256 === 5;

/**
 * Süreç öldürüldükten sonra WAL onarılırken ya da kip değiştirilirken SQLite beklemeden "meşgul" döner,
 * `timeout` burada işe yaramaz. Açılışta henüz iş yok, beklemek için durulabilir.
 */
function connect(path: string, schema: string, durable: boolean, migrate?: (sql: DatabaseSync) => void): DatabaseSync {
  const since = Date.now();
  for (;;) {
    const sql = new DatabaseSync(path, { timeout: 5000 });
    try {
      // Silinen satırın yeri sıfırlanır, yoksa metin dosyanın boş sayfalarında kalırdı.
      sql.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = ${durable ? 'FULL' : 'OFF'};
        PRAGMA secure_delete = ON;
        PRAGMA foreign_keys = ON;
      `);
      sql.exec(`BEGIN IMMEDIATE; ${schema};`);
      migrate?.(sql);
      sql.exec('COMMIT; PRAGMA busy_timeout = 100');
      return sql;
    } catch (error) {
      sql.close();
      if (!busy(error) || Date.now() - since >= GIVE_UP_MS) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RETRY_MS);
    }
  }
}

/**
 * Süreçlerin paylaştığı SQLite dosyası. Yazmalar sıraya girer, aynı anda bekleyenler tek işlemle ve tek
 * `fsync` ile diske iner. Kilidi başka süreç tutuyorsa olay döngüsü durdurulmadan yeniden denenir.
 */
export class Database {
  readonly sql: DatabaseSync;
  readonly #version;
  #jobs: Job[] = [];
  #timer: NodeJS.Timeout | NodeJS.Immediate | null = null;
  #since = 0;
  #seen: unknown;
  #poll: NodeJS.Timeout | undefined;
  #closed = false;

  /** `migrate` şemayla aynı işlemde çalışır, eski dosyayı yeni hâline getirir. */
  constructor(path: string, schema: string, durable: boolean, migrate?: (sql: DatabaseSync) => void) {
    this.sql = connect(path, schema, durable, migrate);
    this.#version = this.sql.prepare('PRAGMA data_version');
    this.#seen = this.#version.get()!.data_version;
  }

  /** `work` bir işlemin içinde çalışır; sonuç diske inince döner. Hata verirse yalnızca kendi yazdıkları geri alınır. */
  write<T>(work: () => T): Promise<T> {
    return new Promise((resolve, reject) => {
      if (this.#closed) throw new Error('veritabanı kapandı');
      this.#jobs.push({ work, resolve, reject });
      if (this.#timer) return;
      this.#since = Date.now();
      this.#timer = setImmediate(() => this.#flush());
    });
  }

  /** Dosyayı başka bir süreç değiştirince `changed` çağrılır. */
  watch(changed: () => void): void {
    let reported = 0;
    this.#poll = setInterval(() => {
      let version = this.#seen;
      try {
        version = this.#version.get()!.data_version;
        if (version === this.#seen) return;
        changed();
        this.#seen = version;
      } catch (error) {
        // Görülmüş sayılmaz, sonraki turda yeniden denenir. Aynı hata bir kez yazılır.
        if (busy(error) || reported === version) return;
        reported = version as number;
        console.error('başka süreçten gelen değişiklik işlenemedi', error);
      }
    }, POLL_MS);
  }

  /** Eski hâllerin durduğu WAL dosyasını boşaltır. Başka süreç okurken olmaz, o zaman `false` döner. */
  truncate(): boolean {
    return this.sql.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()!.busy === 0;
  }

  async close(): Promise<void> {
    clearInterval(this.#poll);
    await this.write(() => {}).catch(() => {});
    this.#closed = true;
    this.sql.close();
  }

  #flush(): void {
    this.#timer = null;
    const jobs = this.#jobs;
    try {
      this.sql.exec('BEGIN IMMEDIATE');
    } catch (error) {
      if (busy(error) && Date.now() - this.#since < GIVE_UP_MS) {
        this.#timer = setTimeout(() => this.#flush(), RETRY_MS);
        return;
      }
      this.#jobs = [];
      for (const { reject } of jobs) reject(error);
      return;
    }
    this.#jobs = [];
    const settle: (() => void)[] = [];
    try {
      for (const { work, resolve, reject } of jobs) {
        this.sql.exec('SAVEPOINT job');
        try {
          const value = work() as never;
          settle.push(() => resolve(value));
        } catch (error) {
          // Disk dolunca SQLite işlemin tamamını kendisi geri alır, o zaman ötekiler de yazılmamıştır.
          if (!this.sql.isTransaction) throw error;
          this.sql.exec('ROLLBACK TO job');
          settle.push(() => reject(error));
        }
        this.sql.exec('RELEASE job');
      }
      this.sql.exec('COMMIT');
    } catch (error) {
      if (this.sql.isTransaction) this.sql.exec('ROLLBACK');
      for (const { reject } of jobs) reject(error);
      return;
    }
    for (const done of settle) done();
  }
}
