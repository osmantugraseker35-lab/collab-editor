import { readFile, readdir } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join } from 'node:path';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import type { Connection, Room } from '../sync/room.ts';
import { ROOM_NAME, Rooms, type RoomOptions } from './rooms.ts';

export interface ServerOptions extends RoomOptions {
  readonly port: number;
  readonly host: string;
  /** Derlenmiş sayfaların klasörü. */
  readonly pages: string;
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

const SECURITY = {
  'content-security-policy':
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; " +
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  // Belge adresi aynı zamanda anahtardır, başka sitelere sızmasın.
  'referrer-policy': 'no-referrer',
};

const PATH = '/esitle/';
const MESSAGE_LIMIT = 8 * 2 ** 20;
/** Bu kadar geride kalan bağlantı kesilir, yeniden bağlanınca eksiğini toplu alır. */
const BACKLOG_LIMIT = 16 * 2 ** 20;
const PING_MS = 30_000;

export interface Server {
  readonly port: number;
  close(): Promise<void>;
}

export async function startServer(options: ServerOptions): Promise<Server> {
  const pages = await loadPages(options.pages);
  const rooms = new Rooms(options);
  const http = createServer((request, response) => servePage(pages, request, response));
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MESSAGE_LIMIT });

  http.on('upgrade', (request, socket, head) => {
    const name = request.url?.startsWith(PATH) ? request.url.slice(PATH.length) : '';
    if (!ROOM_NAME.test(name)) {
      socket.end('HTTP/1.1 404 Not Found\r\nconnection: close\r\n\r\n');
      return;
    }
    sockets.handleUpgrade(request, socket, head, (ws) => void serve(rooms, name, ws));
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
      ws.once('pong', () => waiting.delete(ws));
      ws.ping();
    }
  }, PING_MS);

  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(options.port, options.host, resolve);
  });
  return {
    port: (http.address() as AddressInfo).port,
    async close() {
      clearInterval(pings);
      http.close();
      await rooms.close();
      for (const ws of sockets.clients) ws.terminate();
      http.closeAllConnections();
    },
  };
}

async function serve(rooms: Rooms, name: string, ws: WebSocket): Promise<void> {
  const connection: Connection = {
    send(bytes) {
      if (ws.bufferedAmount > BACKLOG_LIMIT) ws.terminate();
      else ws.send(bytes);
    },
    reject(reason) {
      ws.close(1008, reason);
    },
  };
  // Belge diskten okunurken gelen iletiler bekler.
  let room: Room | null = null;
  const early: Buffer[] = [];
  ws.on('message', (data: RawData, binary) => {
    if (!binary) connection.reject('ileti ikili değil');
    else if (room) room.receive(connection, data as Buffer);
    else early.push(data as Buffer);
  });
  ws.on('error', () => ws.terminate());
  ws.on('close', () => void rooms.leave(name, connection));
  try {
    const joined = await rooms.join(name, connection);
    if (ws.readyState !== ws.OPEN) {
      await rooms.leave(name, connection);
      return;
    }
    for (const data of early) joined.receive(connection, data);
    room = joined;
  } catch (error) {
    console.error(`${name}: açılamadı`, error);
    ws.close(1011, 'belge açılamadı');
  }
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
    response.writeHead(200, { 'content-type': page.type, 'cache-control': cache, ...SECURITY });
    response.end(request.method === 'HEAD' ? undefined : page.data);
  }
}
