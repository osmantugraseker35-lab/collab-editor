import cluster from 'node:cluster';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { startServer } from './server.ts';

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: process.env.PORT ?? '8080' },
    host: { type: 'string', default: process.env.HOST ?? '127.0.0.1' },
    veri: { type: 'string', default: process.env.VERI ?? 'veri' },
    surec: { type: 'string', default: process.env.SUREC ?? '1' },
    sinir: { type: 'string', default: process.env.SINIR ?? '' },
    'ileti-siniri': { type: 'string', default: process.env.ILETI_SINIRI ?? '64' },
    'ileti-suresi': { type: 'string', default: process.env.ILETI_SURESI ?? '60' },
    'bekleyen-siniri': { type: 'string', default: process.env.BEKLEYEN_SINIRI ?? '4' },
    kayit: { type: 'string', default: process.env.KAYIT ?? 'acik' },
    misafir: { type: 'string', default: process.env.MISAFIR ?? 'acik' },
    vekil: { type: 'boolean', default: process.env.VEKIL === '1' },
  },
});

type Numeric = 'port' | 'surec' | 'sinir' | 'ileti-siniri' | 'ileti-suresi' | 'bekleyen-siniri';

function number(name: Numeric, least: number, most: number): number {
  const value = Number(values[name]);
  if (Number.isInteger(value) && value >= least && value <= most) return value;
  console.error(`--${name} ${least} ile ${most} arasında bir sayı olmalı, "${values[name]}" değil.`);
  process.exit(2);
}

function open(name: 'kayit' | 'misafir'): boolean {
  if (values[name] === 'acik' || values[name] === 'kapali') return values[name] === 'acik';
  console.error(`--${name} "acik" ya da "kapali" olmalı, "${values[name]}" değil.`);
  process.exit(2);
}

const port = number('port', 0, 65535);
const processes = number('surec', 1, 64);
const options = {
  port,
  host: values.host,
  folder: values.veri,
  pages: fileURLToPath(new URL('../../dist', import.meta.url)),
  idleMs: 30_000,
  tidyMs: 60_000,
  compactBytes: 256 * 2 ** 10,
  documentBytes: values.sinir === '' ? Infinity : number('sinir', 1, 1_000_000) * 2 ** 20,
  messageBytes: number('ileti-siniri', 33, 4096) * 2 ** 20,
  partTimeoutMs: number('ileti-suresi', 1, 86_400) * 1000,
  pendingBytes: number('bekleyen-siniri', 1, 4096) * 2 ** 20,
  register: open('kayit'),
  guests: open('misafir'),
  proxied: values.vekil,
};

if (processes > 1 && cluster.isPrimary) {
  superviseWorkers();
} else {
  const server = await startServer(options);
  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    await server.close();
    process.exit();
  };
  process.on('SIGINT', close);
  process.on('SIGTERM', close);
  if (cluster.isWorker) {
    process.once('message', close);
    process.once('disconnect', close);
  }
  if (!cluster.isWorker) console.log(`http://${values.host}:${server.port}`);
}

/** Aynı portta birkaç süreç çalıştırır, ölenin yerine yenisini açar. */
function superviseWorkers(): void {
  cluster.schedulingPolicy = cluster.SCHED_RR;
  let ready = false;
  let closing = false;
  cluster.on('listening', (_, address) => {
    if (!ready) console.log(`http://${values.host}:${address.port}`);
    ready = true;
  });
  cluster.on('exit', (worker, code, signal) => {
    if (closing) return;
    // Hiç açılamadıysa sebep kalıcıdır (port dolu, klasör yazılamıyor), denemeyi sürdürmenin anlamı yok.
    if (!ready) process.exit(code || 1);
    console.error(`süreç ${worker.process.pid} kapandı (${signal ?? code}), yenisi açılıyor`);
    setTimeout(() => closing || cluster.fork(), 500);
  });
  for (let i = 0; i < processes; i++) cluster.fork();
  const close = () => {
    closing = true;
    for (const worker of Object.values(cluster.workers ?? {})) worker?.send('kapan');
  };
  process.on('SIGINT', close);
  process.on('SIGTERM', close);
}
