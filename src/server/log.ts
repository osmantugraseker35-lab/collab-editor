import { open, rename, truncate, writeFile, type FileHandle } from 'node:fs/promises';
import { crc32 } from 'node:zlib';

const HEADER = 8;

interface Job {
  readonly update: Uint8Array;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
}

function frame(update: Uint8Array): Buffer {
  const record = Buffer.alloc(HEADER + update.length);
  record.writeUInt32LE(update.length, 0);
  record.writeUInt32LE(crc32(update), 4);
  record.set(update, HEADER);
  return record;
}

/**
 * Bir belgenin güncelleme günlüğü. Kayıt: boy, CRC-32, veri.
 *
 * Yazarken kesilen son kayıt açılışta atılır. Onun için kimseye "kaydedildi" denmemiştir, istemcide hâlâ
 * durur ve bağlanınca yeniden gelir.
 */
export class Log {
  readonly #path: string;
  #file: FileHandle;
  #size: number;
  #jobs: Job[] = [];
  #snapshot: (() => Uint8Array) | null = null;
  #running: Promise<void> | null = null;
  #broken: unknown = null;

  private constructor(path: string, file: FileHandle, size: number) {
    this.#path = path;
    this.#file = file;
    this.#size = size;
  }

  static async open(path: string): Promise<{ log: Log; updates: Uint8Array[] }> {
    const file = await open(path, 'a+');
    try {
      const data = await file.readFile();
      const updates: Uint8Array[] = [];
      let at = 0;
      while (at + HEADER <= data.length) {
        const end = at + HEADER + data.readUInt32LE(at);
        if (end > data.length) break;
        const update = data.subarray(at + HEADER, end);
        if (crc32(update) !== data.readUInt32LE(at + 4)) break;
        updates.push(update);
        at = end;
      }
      if (at < data.length) {
        console.warn(`${path}: sondaki ${data.length - at} bayt okunamadı, .kesilen dosyasına ayrıldı`);
        await writeFile(`${path}.kesilen`, data.subarray(at));
        await truncate(path, at);
      }
      return { log: new Log(path, file, at), updates };
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  get size(): number {
    return this.#size;
  }

  /** Güncelleme diske işlenince biter. Aynı anda bekleyenler tek `fsync` ile yazılır. */
  append(update: Uint8Array): Promise<void> {
    return new Promise((resolve, reject) => {
      this.#jobs.push({ update, resolve, reject });
      this.#start();
    });
  }

  /** Günlüğün yerine belgenin son hâlini koyar. `snapshot` sıra gelince çağrılır. */
  compact(snapshot: () => Uint8Array): void {
    this.#snapshot = snapshot;
    this.#start();
  }

  async close(): Promise<void> {
    while (this.#running) await this.#running;
    await this.#file.close();
  }

  #start(): void {
    this.#running ??= this.#run().finally(() => {
      this.#running = null;
      // Tur biterken gelen istek burada yakalanır, yoksa bir sonraki yazmaya kadar unutulurdu.
      if (this.#jobs.length > 0 || this.#snapshot) this.#start();
    });
  }

  async #run(): Promise<void> {
    // Aynı turda gelen güncellemeler birlikte yazılsın.
    await Promise.resolve();
    while (this.#jobs.length > 0 || this.#snapshot) {
      const jobs = this.#jobs;
      this.#jobs = [];
      try {
        // Yarım kalan bir kaydın ardına yazılan okunamaz, o yüzden hatadan sonra yazılmaz.
        if (this.#broken) throw this.#broken;
        const records = jobs.filter(({ update }) => update.length > 0).map(({ update }) => frame(update));
        if (records.length > 0) {
          const data = Buffer.concat(records);
          await this.#file.appendFile(data);
          await this.#file.datasync();
          this.#size += data.length;
        }
        for (const job of jobs) job.resolve();
        if (this.#snapshot) await this.#replace(this.#snapshot());
      } catch (error) {
        this.#broken = error;
        for (const job of jobs) job.reject(error);
      }
      this.#snapshot = null;
    }
  }

  async #replace(snapshot: Uint8Array): Promise<void> {
    const record = frame(snapshot);
    const next = await open(`${this.#path}.yeni`, 'w');
    try {
      await next.writeFile(record);
      await next.sync();
    } finally {
      await next.close();
    }
    // Windows açık dosyanın üstüne taşımaya izin vermez.
    await this.#file.close();
    await rename(`${this.#path}.yeni`, this.#path);
    this.#file = await open(this.#path, 'a+');
    this.#size = record.length;
  }
}
