import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join } from 'node:path';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import { PART_SIZE, partAt } from '../sync/protocol.ts';
import type { Room } from '../sync/room.ts';
import { Accounts, keyOf } from './accounts.ts';
import { createApi, sameOrigin, sessionToken, type ApiOptions } from './api.ts';
import { ROOM_NAME, Rooms, type RoomOptions, type Visitor } from './rooms.ts';
import { Store } from './store.ts';

export interface ServerOptions extends RoomOptions, ApiOptions {
  readonly port: number;
  readonly host: string;
  /** Hesapsız yeni belge açılabilir mi? */
  readonly guests: boolean;
  /** Derlenmiş sayfaların klasörü. */
  readonly pages: string;
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

/** `inline`, sayfadaki satır içi betiklerin özetleri. */
const security = (inline = '') => ({
  'content-security-policy':
    `default-src 'none'; script-src 'self'${inline}; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; ` +
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  // Belge adresi aynı zamanda anahtardır, başka sitelere sızmasın.
  'referrer-policy': 'no-referrer',
});

const SECURITY = security();

const PATH = '/esitle/';
const API = '/api/';
const PING_MS = 30_000;
/** En büyük ileti dışında bu kadar birikmişi olan bağlantı kesilir. */
const BACKLOG = 64 << 20;

export interface Server {
  readonly port: number;
  close(): Promise<void>;
}

export async function startServer(options: ServerOptions): Promise<Server> {
  const pages = await loadPages(options.pages);
  const store = new Store(options.folder, keyOf);
  await store.importLogs(options.folder);
  const accounts = new Accounts(store, options.guests);
  const rooms = new Rooms(options, store, accounts);
  const api = createApi(accounts, rooms, options);
  const http = createServer((request, response) => {
    const path = request.url!.split('?')[0];
    if (path.startsWith(API)) void api(request, response, path.slice(API.length));
    else servePage(pages, request, response);
  });
  // Büyük iletiler parça parça gelir.
  const sockets = new WebSocketServer({ noServer: true, maxPayload: PART_SIZE + 64 });

  http.on('upgrade', (request, socket, head) => {
    const name = request.url?.startsWith(PATH) ? request.url.slice(PATH.length) : '';
    const refusal = !ROOM_NAME.test(name) ? '404 Not Found' : !sameOrigin(request) ? '403 Forbidden' : null;
    if (refusal) {
      socket.end(`HTTP/1.1 ${refusal}\r\nconnection: close\r\n\r\n`);
      return;
    }
    const token = sessionToken(request);
    sockets.handleUpgrade(request, socket, head, (ws) => {
      // Yavaş bağlantıda yoklamanın cevabı büyük iletinin arkasında kalır, gelen her şey yaşıyor demektir.
      const alive = () => waiting.delete(ws);
      ws.on('pong', alive);
      ws.on('message', alive);
      serve(rooms, name, token, accounts, ws);
    });
  });

  const waiting = new WeakSet<WebSocket>();
  const pings = setInterval(() => {
    for (const ws of sockets.clients) {
      // Bir önceki yoklamaya cevap gelmemiş, bağlantı ölü.
      if (waiting.has(ws)) {
        ws.terminate();
        continue;
      }
      waiting.add(ws);
      ws.ping();
    }
  }, PING_MS);

  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(options.port, options.host, resolve);
  });
  const close = async () => {
    clearInterval(pings);
    http.close();
    await rooms.close();
    await store.close();
    for (const ws of sockets.clients) ws.terminate();
    http.closeAllConnections();
  };
  let closing: Promise<void> | undefined;
  return {
    port: (http.address() as AddressInfo).port,
    close: () => (closing ??= close()),
  };
}

function serve(rooms: Rooms, name: string, token: string | undefined, accounts: Accounts, ws: WebSocket): void {
  const outbox = sender(ws);
  const visitor: Visitor = {
    token,
    account: accounts.session(token),
    write: false,
    user: '',
    send: outbox.send,
    reject(reason, code = 1008) {
      outbox.clear();
      ws.close(code, reason);
    },
  };
  let room: Room | null = null;
  ws.on('error', () => ws.terminate());
  ws.on('close', () => rooms.leave(name, visitor));
  ws.on('message', (data: RawData, binary) => {
    if (!binary) visitor.reject('ileti ikili değil');
    else if (ws.readyState === ws.OPEN) room?.receive(visitor, data as Buffer);
  });
  try {
    room = rooms.join(name, visitor);
  } catch (error) {
    console.error(`${name}: açılamadı`, error);
    ws.close(1011, 'belge açılamadı');
  }
}

/** İletileri sırasıyla, büyükleri parçalayarak ve soket boşaldıkça gönderir. */
function sender(ws: WebSocket) {
  let queue: Uint8Array<ArrayBuffer>[] = [];
  let at = 0;
  let queued = 0;
  const clear = () => {
    queue = [];
    at = queued = 0;
  };
  const pump = () => {
    while (queue.length > 0 && ws.readyState === ws.OPEN && ws.bufferedAmount < PART_SIZE) {
      const message = queue[0];
      const part = partAt(message, at);
      at += PART_SIZE;
      if (at >= message.length) {
        queue.shift();
        queued -= message.length;
        at = 0;
      }
      ws.send(part, pump);
    }
  };
  return {
    send(message: Uint8Array<ArrayBuffer>): void {
      queue.push(message);
      queued += message.length;
      // Kesilen bağlantı yeniden bağlanınca eksiğini toplu alır.
      if (queued > BACKLOG && queued - queue.reduce((most, { length }) => Math.max(most, length), 0) > BACKLOG) {
        clear();
        ws.terminate();
      } else pump();
    },
    clear,
  };
}

/** Dosyalar açılışta belleğe alınır; istekteki yol dosya sistemine hiç dokunmaz. */
async function loadPages(folder: string): Promise<Map<string, { type: string; data: Buffer }>> {
  const pages = new Map<string, { type: string; data: Buffer }>();
  const entries = await readdir(folder, { recursive: true, withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    const url = path.slice(folder.length).replaceAll('\\', '/').replace(/^\/*/, '/');
    pages.set(url, { type: TYPES[extname(path)] ?? 'application/octet-stream', data: await readFile(path) });
  }
  return pages;
}

function scriptHashes(html: Buffer): string {
  return [...html.toString().matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map(([, body]) => ` 'sha256-${createHash('sha256').update(body.replace(/\r\n?/g, '\n')).digest('base64')}'`)
    .join('');
}

function servePage(pages: Map<string, { type: string; data: Buffer }>, request: IncomingMessage, response: ServerResponse): void {
  const url = request.url!.split('?')[0];
  const page = pages.get(url === '/' ? '/index.html' : url);
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405, { allow: 'GET, HEAD' }).end();
  } else if (!page) {
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', ...SECURITY }).end('Sayfa bulunamadı.\n');
  } else {
    // Derleme çıktısının adında içeriğinin özeti var, değişen dosya yeni ad alır.
    const cache = url.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache';
    const headers = page.type.startsWith('text/html') ? security(scriptHashes(page.data)) : SECURITY;
    response.writeHead(200, { 'content-type': page.type, 'cache-control': cache, ...headers });
    response.end(request.method === 'HEAD' ? undefined : page.data);
  }
}
