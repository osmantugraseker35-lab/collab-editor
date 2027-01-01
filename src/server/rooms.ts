import { titleFrom } from '../sync/title.ts';
import { Room, type Connection } from '../sync/room.ts';
import type { Accounts, User } from './accounts.ts';
import { Presence } from './presence.ts';
import type { Store } from './store.ts';

export interface RoomOptions {
  readonly folder: string;
  /** Boşalan belge bellekte bu kadar daha tutulur. */
  readonly idleMs: number;
  /** Silinen metin en geç bu kadar sonra diskteki kayıttan da çıkar. */
  readonly tidyMs: number;
  /** Kayıt bu boyu ve son özetin dört katını geçince özetlenir. */
  readonly compactBytes: number;
  /** Özetlenmiş hâli bundan büyük olan belge yalnızca küçültülebilir. */
  readonly documentBytes: number;
  /** Verilmeyenlerde odanın varsayılanı geçer. */
  readonly messageBytes?: number;
  readonly partTimeoutMs?: number;
  readonly pendingBytes?: number;
}

/** Bağlantının sahibi. Oturum kapanınca ya da yetki değişince yeniden bakılır. */
export interface Visitor extends Connection {
  readonly token: string | undefined;
  account: User | null;
}

interface Open {
  readonly room: Room;
  /** Kayıttaki satırların toplam boyu. */
  size: number;
  /** Son özetin boyu. */
  base: number;
  /** Son özette `doc.forgotten` kaçtı? Sonradan arttıysa kayıtta silinmiş metin vardır. */
  clean: number;
  tidying: Promise<void> | null;
  tidy: NodeJS.Timeout | undefined;
  naming: NodeJS.Timeout | undefined;
  idle: NodeJS.Timeout | undefined;
}

export const ROOM_NAME = /^[a-z0-9]{8,40}$/;

/** Kapanış kodları. Sayfa bunlara göre davranır. */
export const CLOSED = { restart: 1012, forbidden: 4403, deleted: 4410 } as const;

const SWEEP_MS = 60_000;
/** Belge listesindeki başlık en geç bu kadar sonra güncellenir. */
const TITLE_MS = 2000;

/** Açık belgeler. Öteki süreçlerde yazılanlar ve oradaki imleçler de buradan geçer. */
export class Rooms {
  readonly #options: RoomOptions;
  readonly #store: Store;
  readonly #accounts: Accounts;
  readonly #presence: Presence;
  readonly #rooms = new Map<string, Open>();
  readonly #visitors = new Map<Visitor, string>();
  readonly #sweep: NodeJS.Timeout;

  constructor(options: RoomOptions, store: Store, accounts: Accounts) {
    this.#options = options;
    this.#store = store;
    this.#accounts = accounts;
    this.#presence = new Presence(options.folder, store.server, store.seal, ({ room, ...person }) => this.#rooms.get(room)?.room.meet(person));
    store.watch(
      (room) => this.#rooms.has(room),
      ({ room, data }) => {
        const open = this.#rooms.get(room)!;
        open.size += data.length;
        open.room.absorb(data);
        this.#schedule(room, open);
      },
      () => this.recheck(),
    );
    this.#sweep = setInterval(() => {
      this.recheck();
      for (const name of store.messy(Date.now() - 3 * options.tidyMs)) if (!this.#rooms.has(name)) this.#release(name, this.#open(name));
    }, SWEEP_MS);
  }

  /** Yetkisi yoksa bağlantıyı kapatır, `null` döner. */
  join(name: string, visitor: Visitor): Room | null {
    if (!this.#admit(name, visitor)) return null;
    const open = this.#rooms.get(name) ?? this.#open(name);
    clearTimeout(open.idle);
    this.#visitors.set(visitor, name);
    open.room.join(visitor);
    return open.room;
  }

  leave(name: string, visitor: Visitor): void {
    if (!this.#visitors.delete(visitor)) return;
    const open = this.#rooms.get(name);
    if (!open) return;
    open.room.leave(visitor);
    if (open.room.size === 0) this.#release(name, open);
  }

  /** Yetkiler değişti: giremeyecek olanı çıkarır, yazma iznini günceller. */
  recheck(): void {
    for (const [visitor, name] of this.#visitors) {
      visitor.account = this.#accounts.session(visitor.token);
      if (!this.#admit(name, visitor)) this.leave(name, visitor);
    }
  }

  async close(): Promise<void> {
    clearInterval(this.#sweep);
    // Odadan çıkarılmazsa `#drop` içeride biri var sanıp zamanlayıcıları ve bekleyen başlığı bırakır.
    for (const [visitor, name] of this.#visitors) {
      visitor.reject('sunucu yeniden başlıyor', CLOSED.restart);
      this.#rooms.get(name)?.room.leave(visitor);
    }
    this.#visitors.clear();
    await Promise.all([...this.#rooms].map(([name, open]) => this.#drop(name, open)));
    await this.#presence.close();
  }

  #admit(name: string, visitor: Visitor): boolean {
    const { access, state } = this.#accounts.grant(name, visitor.account);
    visitor.user = visitor.account?.name ?? '';
    if (access === 'none') {
      if (state === 'deleted') visitor.reject('belge silindi', CLOSED.deleted);
      else visitor.reject('izin yok', CLOSED.forbidden);
      return false;
    }
    this.#rooms.get(name)?.room.permit(visitor, access === 'write');
    visitor.write = access === 'write';
    return true;
  }

  #open(name: string): Open {
    const room = new Room(
      (update, from) => this.#save(name, open, update, from as Visitor),
      (person) => this.#presence.set({ room: name, ...person }),
    );
    const open: Open = { room, size: 0, base: 0, clean: 0, tidying: null, tidy: undefined, naming: undefined, idle: undefined };
    const updates = this.#store.load(name);
    for (const update of updates) {
      room.doc.apply(update);
      open.size += update.length;
    }
    room.restore();
    if (updates.length === 1) open.base = open.size;
    const { documentBytes, messageBytes, partTimeoutMs, pendingBytes } = this.#options;
    if (messageBytes) room.messageLimit = messageBytes;
    if (partTimeoutMs) room.partTimeoutMs = partTimeoutMs;
    if (pendingBytes) room.pendingLimit = pendingBytes;
    if (documentBytes < Infinity) {
      room.messageLimit = Math.min(room.messageLimit, documentBytes + 2 ** 20);
      room.limit = documentBytes;
      room.measure(room.doc.encode()?.length ?? 0);
    }
    for (const person of this.#presence.load(name)) room.meet(person);
    this.#rooms.set(name, open);
    this.#schedule(name, open);
    return open;
  }

  /** Güncelleme diske inince biter. Boş güncelleme, öncekilerin inmesini bekler. */
  async #save(name: string, open: Open, update: Uint8Array | null, from: Visitor): Promise<void> {
    try {
      const created = await this.#store.db.write(() => {
        if (!update) return false;
        const created = this.#store.create(name, from.account?.id ?? null);
        this.#store.append(name, update);
        return created;
      });
      if (created) this.recheck();
    } catch (error) {
      console.error(`${name}: yazılamadı`, error);
      // Bellekteki belge diskin önünde kaldı. Herkes yeniden bağlanıp eksiği tamamlasın.
      if (this.#rooms.get(name) === open) {
        this.#rooms.delete(name);
        this.#stop(open);
        open.room.rejectAll('belge yazılamadı');
      }
      throw error;
    }
    if (!update) return;
    open.size += update.length;
    const { compactBytes } = this.#options;
    const large = open.size >= compactBytes && open.size >= open.base * 4;
    if (large || open.room.full) void this.#tidy(name, open);
    else this.#schedule(name, open);
  }

  #schedule(name: string, open: Open): void {
    open.naming ??= setTimeout(() => {
      open.naming = undefined;
      this.#store.title(name, titleFrom(open.room.doc.pieces())).catch((error) => console.error(`${name}: başlık yazılamadı`, error));
    }, TITLE_MS);
    open.tidy ??= setTimeout(() => void this.#tidy(name, open), this.#options.tidyMs);
  }

  /** Kayıt büyümüşse ya da içinde silinmiş metin varsa yerine özetini yazar. */
  #tidy(name: string, open: Open): Promise<void> {
    clearTimeout(open.tidy);
    open.tidy = undefined;
    open.tidying ??= this.#rewrite(name, open)
      .catch((error) => console.error(`${name}: özetlenemedi`, error))
      .finally(() => (open.tidying = null));
    return open.tidying;
  }

  async #rewrite(name: string, open: Open): Promise<void> {
    const { doc } = open.room;
    const dirty = doc.forgotten > open.clean;
    const large = open.size >= this.#options.compactBytes && open.size >= open.base * 4;
    if (!dirty && !large && !open.room.full) return;
    let forgotten = 0;
    await this.#store.replace(name, (update) => open.room.absorb(update), () => {
      const data = doc.encode();
      forgotten = doc.forgotten;
      open.base = open.size = data?.length ?? 0;
      return { data, waiting: open.room.waiting ?? [], title: titleFrom(doc.pieces()) };
    });
    open.clean = forgotten;
    open.room.measure(open.base);
    if (dirty) this.#store.scrub();
  }

  #release(name: string, open: Open): void {
    clearTimeout(open.idle);
    open.idle = setTimeout(() => void this.#drop(name, open), this.#options.idleMs);
  }

  #stop(open: Open): void {
    clearTimeout(open.idle);
    clearTimeout(open.tidy);
    clearTimeout(open.naming);
  }

  async #drop(name: string, open: Open): Promise<void> {
    if (open.tidying) await open.tidying;
    if (open.tidy) await this.#tidy(name, open);
    // Özetlenirken biri girmiş olabilir.
    if (open.room.size > 0 || this.#rooms.get(name) !== open) return;
    this.#stop(open);
    this.#rooms.delete(name);
    if (open.naming) await this.#store.title(name, titleFrom(open.room.doc.pieces())).catch(() => {});
  }
}
