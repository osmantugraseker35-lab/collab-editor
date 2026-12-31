import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Room, type Connection } from '../sync/room.ts';
import { Log } from './log.ts';

export interface RoomOptions {
  readonly folder: string;
  /** Boşalan belge bellekte bu kadar daha tutulur. */
  readonly idleMs: number;
  /** Günlük bu boyu ve son özetin dört katını geçince özetlenir. */
  readonly compactBytes: number;
  /** Özetlenmiş hâli bundan büyük olan belgeye yazılmaz. */
  readonly documentBytes: number;
}

interface Open {
  readonly room: Room;
  readonly log: Log;
  /** Son özetin boyu. */
  base: number;
  idle: NodeJS.Timeout | undefined;
}

export const ROOM_NAME = /^[a-z0-9]{8,40}$/;

/** Belgeleri ilk bağlanan gelince diskten açar, son kişi ayrılınca kapatır. */
export class Rooms {
  readonly #options: RoomOptions;
  readonly #rooms = new Map<string, Promise<Open>>();
  /** Dosyası kapanmakta olanlar. Aynı günlüğü iki kişi birden yazmasın diye açılış bunları bekler. */
  readonly #closing = new Map<string, Promise<void>>();
  #closed = false;

  constructor(options: RoomOptions) {
    this.#options = options;
  }

  async join(name: string, connection: Connection): Promise<Room> {
    if (this.#closed) throw new Error('sunucu kapanıyor');
    let opening = this.#rooms.get(name);
    if (!opening) {
      opening = this.#open(name);
      this.#rooms.set(name, opening);
      opening.catch(() => this.#rooms.delete(name));
    }
    const open = await opening;
    // Beklerken kapanmış olabilir.
    if (this.#rooms.get(name) !== opening) return this.join(name, connection);
    clearTimeout(open.idle);
    open.room.join(connection);
    return open.room;
  }

  async leave(name: string, connection: Connection): Promise<void> {
    const open = await this.#rooms.get(name);
    if (!open) return;
    open.room.leave(connection);
    if (open.room.size > 0) return;
    clearTimeout(open.idle);
    open.idle = setTimeout(() => void this.#drop(name, open), this.#options.idleMs);
  }

  async close(): Promise<void> {
    this.#closed = true;
    const names = [...this.#rooms];
    await Promise.all(names.map(async ([name, opening]) => this.#drop(name, await opening)));
  }

  async #open(name: string): Promise<Open> {
    await this.#closing.get(name);
    await mkdir(this.#options.folder, { recursive: true });
    const { log, updates } = await Log.open(join(this.#options.folder, `${name}.log`));
    const room = new Room(async (update) => {
      try {
        await log.append(update);
      } catch (error) {
        console.error(`${name}: yazılamadı`, error);
        // Bellekteki belge diskin önünde kaldı. Herkes yeniden bağlanıp eksiği tamamlasın.
        void this.#drop(name, open);
        throw error;
      }
      this.#maintain(open);
    });
    for (const update of updates) room.doc.apply(update);
    const open: Open = { room, log, base: updates.length === 1 ? log.size : 0, idle: undefined };
    this.#measure(open, room.doc.encode()?.length ?? 0);
    return open;
  }

  #maintain(open: Open): void {
    const { compactBytes } = this.#options;
    const { room, log } = open;
    if (log.size < compactBytes || log.size < open.base * 4) return;
    open.base = log.size;
    log.compact(() => {
      const snapshot = room.doc.encode()!;
      open.base = snapshot.length;
      this.#measure(open, snapshot.length);
      return snapshot;
    });
  }

  #measure({ room }: Open, bytes: number): void {
    room.full = bytes > this.#options.documentBytes;
  }

  async #drop(name: string, open: Open): Promise<void> {
    const current = await this.#rooms.get(name);
    if (current !== open) return;
    this.#rooms.delete(name);
    clearTimeout(open.idle);
    open.room.rejectAll('belge kapatıldı');
    const closing = open.log.close().catch(() => {});
    this.#closing.set(name, closing);
    await closing;
    if (this.#closing.get(name) === closing) this.#closing.delete(name);
  }
}
