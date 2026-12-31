import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { startServer } from './server.ts';

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: process.env.PORT ?? '8080' },
    host: { type: 'string', default: process.env.HOST ?? '127.0.0.1' },
    veri: { type: 'string', default: process.env.VERI ?? 'veri' },
  },
});

const server = await startServer({
  port: Number(values.port),
  host: values.host,
  folder: values.veri,
  pages: fileURLToPath(new URL('../../dist', import.meta.url)),
  idleMs: 30_000,
  compactBytes: 256 * 2 ** 10,
  documentBytes: 4 * 2 ** 20,
});
console.log(`http://${values.host}:${server.port}`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => void server.close());
}
