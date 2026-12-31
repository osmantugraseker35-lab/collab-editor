import { Doc } from '../crdt/doc.ts';
import type { Vector } from '../crdt/update.ts';
import { titleOf } from '../sync/title.ts';
import { dropVersions } from './versions.ts';

const COMPACT_AFTER = 50;
const LIST = 'belgeler';
const LIST_LIMIT = 30;

export interface Recent {
  readonly room: string;
  readonly title: string;
}

/** Bu tarayıcıda açılmış belgeler, sonuncusu başta. Adresi kaybolan belge buradan bulunur. */
export function documents(): Recent[] {
  try {
    return JSON.parse(localStorage.getItem(LIST) ?? '[]') as Recent[];
  } catch {
    return [];
  }
}

export function remember(room: string, text: string): void {
  const list = [{ room, title: titleOf(text) }, ...documents().filter((item) => item.room !== room)];
  try {
    localStorage.setItem(LIST, JSON.stringify(list.slice(0, LIST_LIMIT)));
  } catch {
    // Depolama kapalıysa liste tutulmaz, belge yine çalışır.
  }
}

/** Belgeyi bu tarayıcıdan siler. Sunucudaki ve başkalarındaki kopyalar kalır. */
export async function forget(room: string): Promise<void> {
  localStorage.setItem(LIST, JSON.stringify(documents().filter((item) => item.room !== room)));
  dropVersions(room);
  const database = await openDatabase();
  const store = database.transaction('updates', 'readwrite').objectStore('updates');
  for (const key of await done(store.index('room').getAllKeys(room))) store.delete(key);
  database.close();
}

function openDatabase(): Promise<IDBDatabase> {
  const request = indexedDB.open('beraber', 1);
  request.onupgradeneeded = () => request.result.createObjectStore('updates', { autoIncrement: true }).createIndex('room', 'room');
  return done(request);
}

function done<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** Belgenin bu tarayıcıdaki kopyası. Bağlantı yokken yazılanlar sayfa kapansa da kalır. */
export class LocalCopy {
  readonly #database: IDBDatabase;
  readonly #room: string;
  readonly #doc: Doc;
  #written: Vector = new Map();
  #timer: ReturnType<typeof setTimeout> | undefined;

  private constructor(database: IDBDatabase, room: string, doc: Doc) {
    this.#database = database;
    this.#room = room;
    this.#doc = doc;
  }

  static async open(room: string, doc: Doc): Promise<LocalCopy> {
    const copy = new LocalCopy(await openDatabase(), room, doc);
    await copy.#load();
    doc.subscribe(() => {
      copy.#timer ??= setTimeout(() => copy.save(), 300);
    });
    return copy;
  }

  async #load(): Promise<void> {
    const store = this.#database.transaction('updates', 'readwrite').objectStore('updates');
    const [keys, rows] = await Promise.all([
      done(store.index('room').getAllKeys(this.#room)),
      done(store.index('room').getAll(this.#room)) as Promise<{ update: Uint8Array }[]>,
    ]);
    const stored = new Doc();
    // Geri alma yalnızca sayfa açıkken çalışır, önceki açılışta silinenlerin metni saklanmaz.
    stored.forget = true;
    for (const { update } of rows) stored.apply(update);
    const snapshot = stored.encode();
    if (!snapshot) return;
    // Okuma ve yazma aynı işlemde: başka bir sekmenin araya yazdığı silinmez.
    if (rows.length > COMPACT_AFTER || stored.forgotten > 0) {
      for (const key of keys) store.delete(key);
      store.add({ room: this.#room, update: snapshot });
    }
    this.#doc.apply(snapshot);
    this.#written = stored.vector();
  }

  save(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const update = this.#doc.encode(this.#written);
    if (!update) return;
    this.#written = this.#doc.vector();
    this.#database.transaction('updates', 'readwrite').objectStore('updates').add({ room: this.#room, update });
    remember(this.#room, this.#doc.toString());
  }

  close(): void {
    this.save();
    this.#database.close();
  }
}
