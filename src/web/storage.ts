import { Doc } from '../crdt/doc.ts';
import type { Vector } from '../crdt/update.ts';
import { titleFrom } from '../sync/title.ts';
import { dropVersions } from './versions.ts';
import { warn } from './dom.ts';
import { EXE, fromBase64, toBase64 } from './exe.ts';
import { t } from './i18n.ts';

const COMPACT_AFTER = 50;
const LIST = 'belgeler';
const LIST_LIMIT = 30;
/** Masaüstünde belgenin kopyası tek kayıttır, kabuk şifreleyip dosyaya yazar. */
export const DOC = 'beraber-belge:';
const BROKEN = 'beraber-bozuk:';

let unreadable = false;
/** Bu açılışta okunamayıp kenara alınan kayıt var mı? */
export const broken = () => unreadable || localStorage.getItem('_bozuk') !== null;

export const warnBroken = () => warn(t('brokenRecord'), t('close'));

/** Okunamayan kayıt başka adla saklanır, yerine yenisi yazılabilir. */
function setAside(key: string, name: string, value: string): void {
  localStorage.setItem(`${BROKEN}${name}:${Date.now()}`, value);
  localStorage.removeItem(key);
  unreadable = true;
  warnBroken();
}

export interface Recent {
  readonly room: string;
  readonly title: string;
}

/** Bu tarayıcıda açılmış belgeler, sonuncusu başta. Adresi kaybolan belge buradan bulunur. */
export function documents(): Recent[] {
  let saved: string | null = null;
  try {
    saved = localStorage.getItem(LIST);
    return JSON.parse(saved ?? '[]') as Recent[];
  } catch {
    if (saved !== null) setAside(LIST, LIST, saved);
    return [];
  }
}

export function remember(room: string, title: string): void {
  const list = [{ room, title }, ...documents().filter((item) => item.room !== room)];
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
  if (EXE) {
    localStorage.removeItem(DOC + room);
    return;
  }
  const database = await openDatabase();
  const store = database.transaction('updates', 'readwrite').objectStore('updates');
  for (const name of [room, `bozuk:${room}`]) {
    for (const key of await done(store.index('room').getAllKeys(name))) store.delete(key);
  }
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

const opened = new Set<LocalCopy>();
// Pencere kapanırken ekranda olmayan belgelerin bekleyen kaydı da yazılır.
globalThis.addEventListener?.('pagehide', () => {
  for (const copy of opened) copy.save();
});

/** Belgenin bu tarayıcıdaki kopyası. Bağlantı yokken yazılanlar sayfa kapansa da kalır. */
export class LocalCopy {
  /** Masaüstünde yok. */
  readonly #database: IDBDatabase | null;
  readonly #room: string;
  readonly #doc: Doc;
  #written: Vector = new Map();
  #timer: ReturnType<typeof setTimeout> | undefined;

  private constructor(database: IDBDatabase | null, room: string, doc: Doc) {
    this.#database = database;
    this.#room = room;
    this.#doc = doc;
  }

  static async open(room: string, doc: Doc): Promise<LocalCopy> {
    const copy = new LocalCopy(EXE ? null : await openDatabase(), room, doc);
    await copy.#load();
    opened.add(copy);
    doc.subscribe(() => {
      // Masaüstünde her kayıt belgenin tamamıdır, biraz daha seyrek yazılır.
      copy.#timer ??= setTimeout(() => copy.save(), EXE ? 800 : 300);
    });
    return copy;
  }

  async #load(): Promise<void> {
    if (!this.#database) return this.#loadFile();
    const store = this.#database.transaction('updates', 'readwrite').objectStore('updates');
    const [keys, rows] = await Promise.all([
      done(store.index('room').getAllKeys(this.#room)),
      done(store.index('room').getAll(this.#room)) as Promise<{ update: Uint8Array }[]>,
    ]);
    const stored = new Doc();
    // Geri alma yalnızca sayfa açıkken çalışır, önceki açılışta silinenlerin metni saklanmaz.
    stored.forget = true;
    rows.forEach(({ update }, i) => {
      try {
        stored.apply(update);
      } catch {
        // Okunamayan satır ayrı anahtara taşınır, belge kalanıyla açılır.
        store.add({ room: `bozuk:${this.#room}`, update });
        store.delete(keys[i]);
        unreadable = true;
      }
    });
    if (unreadable) warnBroken();
    const snapshot = stored.encode();
    if (!snapshot) return;
    // Okuma ve yazma aynı işlemde: başka bir sekmenin araya yazdığı silinmez.
    // Eksiği olan işlem özete girmez, o varken satırlar silinmez.
    if (stored.pending === 0 && (rows.length > COMPACT_AFTER || stored.forgotten > 0)) {
      for (const key of keys) store.delete(key);
      store.add({ room: this.#room, update: snapshot });
    }
    this.#doc.apply(snapshot);
    this.#written = stored.vector();
  }

  #loadFile(): void {
    const saved = localStorage.getItem(DOC + this.#room);
    if (!saved) return;
    const stored = new Doc();
    stored.forget = true;
    try {
      stored.apply(fromBase64(saved));
    } catch {
      setAside(DOC + this.#room, this.#room, saved);
      return;
    }
    const snapshot = stored.encode();
    if (!snapshot) return;
    // Önceki açılışta silinenlerin metni dosyadan da çıkar.
    if (stored.forgotten > 0) localStorage.setItem(DOC + this.#room, toBase64(snapshot));
    this.#doc.apply(snapshot);
    this.#written = stored.vector();
  }

  save(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const update = this.#doc.encode(this.#written);
    if (!update) return;
    this.#written = this.#doc.vector();
    if (this.#database) this.#database.transaction('updates', 'readwrite').objectStore('updates').add({ room: this.#room, update });
    else localStorage.setItem(DOC + this.#room, toBase64(this.#doc.encode()!));
    remember(this.#room, titleFrom(this.#doc.pieces()));
  }

  /** Son yazma diske inmedi, sonraki kayıt belgenin tamamını yeniden yazsın. */
  invalidate(): void {
    this.#written = new Map();
  }

  close(): void {
    opened.delete(this);
    this.save();
    this.#database?.close();
  }
}
