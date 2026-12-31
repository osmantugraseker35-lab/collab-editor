import { createHash, randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import type { Store } from './store.ts';

export type Access = 'none' | 'read' | 'write';
const LEVELS: readonly Access[] = ['none', 'read', 'write'];

export interface User {
  readonly id: number;
  readonly name: string;
  /** Girişte doğrulanan parola özeti. Oturum açılırken hâlâ geçerli olmalı. */
  readonly proof?: string;
}

export interface Grant {
  readonly access: Access;
  readonly owner: boolean;
  /** `new`: henüz kimse yazmamış. */
  readonly state: 'new' | 'open' | 'deleted';
}

export interface Sharing {
  readonly owner: string | null;
  readonly link: Access;
  readonly members: { readonly name: string; readonly access: 'read' | 'write' }[];
}

export interface Listed {
  readonly room: string;
  readonly title: string;
  readonly owner: string;
  readonly access: Access;
}

/** İsteği yapanın düzeltebileceği hata, metni ona gösterilir. */
export class Refused extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const SESSION_MS = 30 * 24 * 60 * 60_000;
const NAME = /^[\p{L}\p{N}](?:[\p{L}\p{N}_. -]{0,30}[\p{L}\p{N}])?$/u;
const PASSWORD_MIN = 8;
const PASSWORD_MAX = 200;
const MEMBER_LIMIT = 200;

const TRIES = 5;
const TRIES_PER_ADDRESS = 50;
const REGISTRATIONS = 20;
const WINDOW_MS = 5 * 60_000;

const COST = { N: 2 ** 15, r: 8, p: 3 };

function derive(password: string, salt: Buffer, { N, r, p }: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const options = { N, r, p, maxmem: 256 * N! * r! };
    scrypt(password.normalize('NFKC'), salt, 32, options, (error, key) => (error ? reject(error) : resolve(key)));
  });
}

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt, COST);
  return [COST.N, COST.r, COST.p, salt.toString('base64'), key.toString('base64')].join('$');
}

async function verify(password: string, stored: string): Promise<boolean> {
  const [N, r, p, salt, key] = stored.split('$');
  const expected = Buffer.from(key, 'base64');
  return timingSafeEqual(await derive(password, Buffer.from(salt, 'base64'), { N: +N, r: +r, p: +p }), expected);
}

const digest = (token: string) => createHash('sha256').update(token).digest('base64url');

/** Büyük küçük harfi ve ı/i ayrımını yok sayar: "IŞIK", "Işık" ve "işik" aynı hesaptır. */
export const keyOf = (name: string) => name.normalize('NFKC').toLocaleLowerCase('tr').replaceAll('ı', 'i');

const byName = <T extends { name: string }>(list: T[]) => list.sort((a, b) => a.name.localeCompare(b.name, 'tr'));

function checkPassword(password: string): void {
  if (password.length < PASSWORD_MIN) throw new Refused(400, `Parola en az ${PASSWORD_MIN} karakter olmalı.`);
  if (password.length > PASSWORD_MAX) throw new Refused(400, 'Parola çok uzun.');
}

/** Hesaplar, oturumlar ve belge yetkileri. */
export class Accounts {
  /** Hesapsız yeni belge açılabilir mi? */
  readonly #guests: boolean;
  readonly #store: Store;
  readonly #sql;
  /** Olmayan ada girişte de aynı süre harcansın diye, ad var mı yok mu süreden anlaşılmasın. */
  readonly #decoy = hashPassword(randomBytes(16).toString('hex'));

  constructor(store: Store, guests: boolean) {
    this.#store = store;
    this.#guests = guests;
    const { sql } = store.db;
    this.#sql = {
      addUser: sql.prepare('INSERT OR IGNORE INTO users(key, name, password, created_at) VALUES (?, ?, ?, ?)'),
      byKey: sql.prepare('SELECT id, name, password FROM users WHERE key = ?'),
      byId: sql.prepare('SELECT id, name, password FROM users WHERE id = ?'),
      users: sql.prepare(`
        SELECT name, created_at, (SELECT count(*) FROM documents WHERE owner = users.id AND deleted = 0) AS documents
        FROM users`),
      setPassword: sql.prepare('UPDATE users SET password = ? WHERE id = ?'),
      removeUser: sql.prepare('DELETE FROM users WHERE id = ?'),
      owned: sql.prepare('SELECT room FROM documents WHERE owner = ?'),
      disown: sql.prepare('UPDATE documents SET owner = NULL WHERE owner = ?'),
      addSession: sql.prepare('INSERT INTO sessions VALUES (?, ?, ?)'),
      session: sql.prepare('SELECT users.id, users.name FROM sessions JOIN users ON users.id = user WHERE token = ? AND expires_at > ?'),
      endSession: sql.prepare('DELETE FROM sessions WHERE token = ?'),
      endSessions: sql.prepare('DELETE FROM sessions WHERE user = ?'),
      expire: sql.prepare('DELETE FROM sessions WHERE expires_at <= ?'),
      failures: sql.prepare('SELECT count FROM failures WHERE key = ?'),
      fail: sql.prepare('INSERT INTO failures VALUES (?, 1, ?) ON CONFLICT(key) DO UPDATE SET count = count + 1'),
      uncount: sql.prepare('UPDATE failures SET count = count - 1 WHERE key = ?'),
      forgive: sql.prepare('DELETE FROM failures WHERE key = ?'),
      forget: sql.prepare('DELETE FROM failures WHERE until <= ?'),
      document: sql.prepare('SELECT owner, link, deleted FROM documents WHERE room = ?'),
      member: sql.prepare('SELECT access FROM members WHERE room = ? AND user = ?'),
      members: sql.prepare('SELECT name, access FROM members JOIN users ON users.id = user WHERE room = ?'),
      clearMembers: sql.prepare('DELETE FROM members WHERE room = ?'),
      addMember: sql.prepare('INSERT OR REPLACE INTO members VALUES (?, ?, ?)'),
      setLink: sql.prepare('UPDATE documents SET link = ? WHERE room = ?'),
      deleteDocument: sql.prepare("UPDATE documents SET deleted = 1, link = 'none', title = '', owner = NULL WHERE room = ?"),
      deleteUpdates: sql.prepare('DELETE FROM updates WHERE room = ?'),
      listed: sql.prepare(`
        SELECT documents.room, title, users.name AS owner, iif(owner = ?1, 'write', members.access) AS access
        FROM documents JOIN users ON users.id = owner LEFT JOIN members ON members.room = documents.room AND members.user = ?1
        WHERE (owner = ?1 OR members.user = ?1) AND deleted = 0 ORDER BY documents.created_at DESC`),
    };
  }

  async register(name: string, password: string, address?: string): Promise<User> {
    name = name.trim().replaceAll(/\s+/g, ' ').normalize('NFC');
    if (!NAME.test(name)) throw new Refused(400, 'Ad en çok 32 karakter olabilir; harf, rakam, boşluk, nokta, tire ve alt çizgi kullanılabilir.');
    checkPassword(password);
    if (address !== undefined) await this.#count([[`kayıt ${address}`, REGISTRATIONS]]);
    const hash = await hashPassword(password);
    const added = await this.#store.db.write(() => this.#sql.addUser.run(this.#store.seal.lookup(keyOf(name)), this.#store.seal.text(name, 'name'), hash, Date.now()));
    if (added.changes === 0) throw new Refused(409, 'Bu ad alınmış.');
    return { id: Number(added.lastInsertRowid), name, proof: hash };
  }

  async login(name: string, password: string, address: string): Promise<User> {
    const key = keyOf(name.trim().replaceAll(/\s+/g, ' ')).slice(0, 64);
    const attempt = this.#store.seal.lookup(`${address} ${key}`);
    await this.#count([[attempt, TRIES], [address, TRIES_PER_ADDRESS]]);
    const user = this.#sql.byKey.get(this.#store.seal.lookup(key)) as (User & { password: string }) | undefined;
    const right = password.length <= PASSWORD_MAX && (await verify(password, user?.password ?? (await this.#decoy)));
    if (!user || !right) throw new Refused(401, 'Ad ya da parola yanlış.');
    await this.#store.db.write(() => {
      this.#sql.forgive.run(attempt);
      this.#sql.uncount.run(address);
    });
    return { id: user.id, name: this.#name(user.name), proof: user.password };
  }

  /** Denemeyi sonucu belli olmadan sayar ki aynı anda gönderilenler sınırı aşamasın. */
  async #count(limits: readonly (readonly [key: string, limit: number])[]): Promise<void> {
    const now = Date.now();
    await this.#store.db.write(() => {
      this.#sql.forget.run(now);
      for (const [key, limit] of limits) {
        if (((this.#sql.failures.get(key)?.count as number) ?? 0) >= limit) {
          throw new Refused(429, 'Çok fazla deneme yapıldı, birkaç dakika sonra yeniden dene.');
        }
        this.#sql.fail.run(key, now + WINDOW_MS);
      }
    });
  }

  async openSession(user: User): Promise<string> {
    const token = randomBytes(32).toString('base64url');
    const now = Date.now();
    await this.#store.db.write(() => {
      // Parola doğrulanırken değiştirilmiş olabilir.
      if (this.#sql.byId.get(user.id)?.password !== user.proof) throw new Refused(401, 'Ad ya da parola yanlış.');
      this.#sql.expire.run(now);
      this.#sql.addSession.run(digest(token), user.id, now + SESSION_MS);
    });
    return token;
  }

  session(token: string | undefined): User | null {
    const user = token ? (this.#sql.session.get(digest(token), Date.now()) as unknown as User | undefined) : undefined;
    return user ? { id: user.id, name: this.#name(user.name) } : null;
  }

  async closeSession(token: string): Promise<void> {
    await this.#store.db.write(() => {
      this.#sql.endSession.run(digest(token));
      this.#store.permissionsChanged();
    });
  }

  /** Öteki cihazlardaki oturumlar da kapanır. */
  async changePassword(user: User, current: string, next: string, address: string): Promise<User> {
    checkPassword(next);
    await this.login(user.name, current, address);
    return { ...user, proof: await this.setPassword(user.id, next) };
  }

  async setPassword(user: number, password: string): Promise<string> {
    checkPassword(password);
    const hash = await hashPassword(password);
    await this.#store.db.write(() => {
      this.#sql.setPassword.run(hash, user);
      this.#sql.endSessions.run(user);
      this.#store.permissionsChanged();
    });
    return hash;
  }

  find(name: string): User | null {
    const user = this.#sql.byKey.get(this.#store.seal.lookup(keyOf(name.trim())));
    return user ? { id: user.id as number, name: this.#name(user.name as string) } : null;
  }

  list(): { name: string; created_at: number; documents: number }[] {
    const users = this.#sql.users.all() as { name: string; created_at: number; documents: number }[];
    return byName(users.map((user) => ({ ...user, name: this.#name(user.name) })));
  }

  /** Hesabı ve sahibi olduğu belgeleri siler. */
  async remove(user: User): Promise<void> {
    await this.#store.db.write(() => {
      for (const { room } of this.#sql.owned.all(user.id)) this.#erase(room as string);
      this.#sql.disown.run(user.id);
      this.#sql.removeUser.run(user.id);
      this.#store.permissionsChanged();
    });
    this.#store.scrub();
  }

  #name(sealed: string): string {
    return this.#store.seal.read(sealed, 'name');
  }

  // Belgeler

  grant(room: string, user: User | null): Grant {
    const document = this.#sql.document.get(room);
    if (!document) return { access: user || this.#guests ? 'write' : 'none', owner: false, state: 'new' };
    if (document.deleted) return { access: 'none', owner: false, state: 'deleted' };
    if (user && document.owner === user.id) return { access: 'write', owner: true, state: 'open' };
    const member = user ? ((this.#sql.member.get(room, user.id)?.access as Access) ?? 'none') : 'none';
    const link = document.link as Access;
    return { access: LEVELS.indexOf(member) > LEVELS.indexOf(link) ? member : link, owner: false, state: 'open' };
  }

  documents(user: User): Listed[] {
    const listed = this.#sql.listed.all(user.id) as unknown as Listed[];
    return listed.map((item) => ({ ...item, title: this.#store.readTitle(item.room, item.title), owner: this.#name(item.owner) }));
  }

  sharing(room: string): Sharing {
    const { owner, link } = this.#sql.document.get(room)!;
    return {
      owner: owner === null ? null : this.#name(this.#sql.byId.get(owner)!.name as string),
      link: link as Access,
      members: byName((this.#sql.members.all(room) as unknown as Sharing['members']).map((member) => ({ ...member, name: this.#name(member.name) }))),
    };
  }

  async share(room: string, user: User, link: Access, members: Sharing['members']): Promise<void> {
    if (members.length > MEMBER_LIMIT) throw new Refused(400, `Bir belgeye en çok ${MEMBER_LIMIT} kişi eklenebilir.`);
    await this.#store.db.write(() => {
      this.#mustOwn(room, user);
      this.#sql.setLink.run(link, room);
      this.#sql.clearMembers.run(room);
      for (const { name, access } of members) {
        const member = this.find(name);
        if (!member) throw new Refused(400, `"${name}" adında bir hesap yok.`);
        if (member.id !== user.id) this.#sql.addMember.run(room, member.id, access);
      }
      this.#store.permissionsChanged();
    });
  }

  async deleteDocument(room: string, user: User): Promise<void> {
    await this.#store.db.write(() => {
      this.#mustOwn(room, user);
      this.#erase(room);
      this.#store.permissionsChanged();
    });
    this.#store.scrub();
  }

  /** Adres silinmiş olarak kalır, yoksa eski bir kopyası olan biri belgeyi yeniden açardı. */
  #erase(room: string): void {
    this.#sql.deleteUpdates.run(room);
    this.#sql.clearMembers.run(room);
    this.#sql.deleteDocument.run(room);
  }

  /** Yetki işlemin içinde yeniden bakılır, istek yoldayken değişmiş olabilir. */
  #mustOwn(room: string, user: User): void {
    if (!this.grant(room, user).owner) throw new Refused(403, 'Bunu yalnızca belgenin sahibi yapabilir.');
  }
}
