import type { IncomingMessage, ServerResponse } from 'node:http';
import { Refused, SESSION_MS, type Access, type Accounts, type Sharing, type User } from './accounts.ts';
import { ROOM_NAME, type Rooms } from './rooms.ts';

const COOKIE = 'beraber';
const BODY_LIMIT = 64 * 2 ** 10;

export interface ApiOptions {
  /** Sayfadan hesap açılabilir mi? */
  readonly register: boolean;
  /** Önde ters vekil var mı? Varsa istemcinin adresi ve şeması onun başlıklarından okunur. */
  readonly proxied: boolean;
}

export function sessionToken(request: IncomingMessage): string | undefined {
  for (const part of (request.headers.cookie ?? '').split(';')) {
    const [name, value] = part.trim().split('=');
    if (name === COOKIE) return value;
  }
}

/** Başka bir sitedeki sayfanın kullanıcının çereziyle istek yapmasını engeller. Tarayıcı dışı istemciler `Origin` göndermez. */
export function sameOrigin({ headers }: IncomingMessage): boolean {
  if (headers.origin === undefined) return true;
  return URL.canParse(headers.origin) && new URL(headers.origin).host === headers.host;
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of request as AsyncIterable<Buffer>) {
    size += part.length;
    if (size > BODY_LIMIT) throw new Refused(413, 'İstek çok büyük.');
    parts.push(part);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(parts).toString());
    if (value && typeof value === 'object') return value as Record<string, unknown>;
  } catch {
    // Aşağıda reddedilir.
  }
  throw new Refused(400, 'İstek okunamadı.');
}

function text(body: Record<string, unknown>, name: string): string {
  const value = body[name];
  if (typeof value !== 'string') throw new Refused(400, `"${name}" eksik.`);
  return value;
}

const isAccess = (value: unknown): value is Access => value === 'none' || value === 'read' || value === 'write';

function sharingOf(body: Record<string, unknown>): Pick<Sharing, 'link' | 'members'> {
  const { link, members } = body as Partial<Sharing>;
  const valid =
    isAccess(link) &&
    Array.isArray(members) &&
    members.every((member) => typeof member?.name === 'string' && isAccess(member.access) && (member.access as Access) !== 'none');
  if (!valid) throw new Refused(400, 'Paylaşım ayarı okunamadı.');
  return { link, members };
}

export function createApi(accounts: Accounts, rooms: Rooms, options: ApiOptions) {
  const address = (request: IncomingMessage) => {
    const forwarded = options.proxied ? String(request.headers['x-forwarded-for'] ?? '').split(',').at(-1)!.trim() : '';
    return forwarded || (request.socket.remoteAddress ?? '');
  };
  const cookie = (request: IncomingMessage, value: string, seconds: number) => {
    const secure = options.proxied && request.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${seconds}${secure}`;
  };

  async function answer(request: IncomingMessage, response: ServerResponse, path: string): Promise<unknown> {
    const token = sessionToken(request);
    const user = accounts.session(token);
    const enter = async (entering: User) => {
      response.setHeader('set-cookie', cookie(request, await accounts.openSession(entering), SESSION_MS / 1000));
      return { name: entering.name };
    };
    const mustUser = () => {
      if (!user) throw new Refused(401, 'Önce giriş yap.');
      return user;
    };
    const [, name, room] = /^([a-z]+)(?:\/([a-z0-9]+))?$/.exec(path) ?? [];
    switch (`${request.method} ${name}${room ? '/' : ''}`) {
      case 'GET ben':
        return { name: user?.name ?? null, register: options.register };
      case 'POST kayit': {
        if (!options.register) throw new Refused(403, 'Bu sunucuda hesapları yönetici açıyor.');
        const body = await readJson(request);
        return enter(await accounts.register(text(body, 'name'), text(body, 'password'), address(request)));
      }
      case 'POST giris': {
        const body = await readJson(request);
        return enter(await accounts.login(text(body, 'name'), text(body, 'password'), address(request)));
      }
      case 'POST cikis':
        if (token) await accounts.closeSession(token);
        rooms.recheck();
        response.setHeader('set-cookie', cookie(request, '', 0));
        return {};
      case 'POST parola': {
        const body = await readJson(request);
        const changed = await accounts.changePassword(mustUser(), text(body, 'current'), text(body, 'next'), address(request));
        rooms.recheck();
        return enter(changed);
      }
      case 'GET belgeler':
        return accounts.documents(mustUser());
    }
    if (name !== 'belge' || !room || !ROOM_NAME.test(room)) throw new Refused(404, 'Böyle bir şey yok.');
    const grant = accounts.grant(room, user);
    switch (request.method) {
      case 'GET':
        if (grant.state !== 'open' || grant.access === 'none') return { ...grant, owner: null, link: null, members: [], mine: false };
        // Kimlerin eklendiğini yalnızca sahibi görür.
        return { ...grant, ...accounts.sharing(room), ...(grant.owner ? {} : { members: [] }), mine: grant.owner };
      case 'PUT': {
        const { link, members } = sharingOf(await readJson(request));
        await accounts.share(room, mustUser(), link, members);
        rooms.recheck();
        return {};
      }
      case 'DELETE':
        await accounts.deleteDocument(room, mustUser());
        rooms.recheck();
        return {};
    }
    throw new Refused(405, 'Bu istek burada geçerli değil.');
  }

  return async (request: IncomingMessage, response: ServerResponse, path: string): Promise<void> => {
    let status = 200;
    let body: unknown;
    try {
      if (request.method !== 'GET' && !sameOrigin(request)) throw new Refused(403, 'İstek başka bir siteden geliyor.');
      body = await answer(request, response, path);
    } catch (error) {
      if (!(error instanceof Refused)) console.error(`${request.method} /api/${path}`, error);
      status = error instanceof Refused ? error.status : 500;
      body = { error: error instanceof Refused ? error.message : 'Sunucuda bir hata oldu.' };
    }
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    response.end(JSON.stringify(body));
  };
}
