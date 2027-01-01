/**
 * Masaüstü uygulaması (beraber.exe). Sayfa aynı sayfadır; kabuk `window.__beraber`'i koymuşsa kayıtlar
 * şifreli dosyalara gider ve "Paylaş" aynı ağdaki başka bir beraber.exe'ye açılır. Paylaşılan belgenin
 * odası paylaşanın sayfasında durur, kabuk yalnızca baytları taşır.
 */
import { Doc } from '../crdt/doc.ts';
import { encodeMessage, split } from '../sync/protocol.ts';
import { Link, type LinkEvents } from '../sync/link.ts';
import { Room, type Connection } from '../sync/room.ts';
import { h, warn } from './dom.ts';
import { t, type Key } from './i18n.ts';
import { FakeNetwork, type FakeCable } from './network.ts';
import { guestRoom } from './guest.ts';
import { DOC, LocalCopy, remember } from './storage.ts';
import { VERSIONS } from './versions.ts';

interface Bridge {
  post(message: object): void;
  queue: Event_[];
  event(value: Event_): void;
}

type Event_ =
  | { t: 'shares'; rooms: string[] }
  | { t: 'shared'; room: string; code?: string; reason?: string }
  | { t: 'guest'; id: string; room: string; write: boolean }
  | { t: 'open'; id: string; room: string; write: boolean; host: string }
  | { t: 'flushed'; n: number; ok: boolean }
  | { t: 'data'; id: string; data: string }
  | { t: 'gone'; id: string; reason: string }
  | { t: 'fail'; id: string; reason: string }
  | { t: 'unsaved'; reason: string };

const bridge = (globalThis as { __beraber?: Bridge }).__beraber;
export const EXE = bridge !== undefined;

/** Kodla katılınan belgelerin kodu burada durur, yeniden açılınca aynı kodla bağlanılır. */
const INVITE = 'beraber-davet:';
/** Yalnız okur olarak katılınan belge, bağlantı yokken de yazdırılmaz. */
const READER = 'beraber-okur:';
const RETRY_MS = 3000;
/** Paylaşımı durduran tarafın kapanış nedeni. */
const STOPPED = 'durduruldu';
/** Paylaşan bu bağlantının gönderdiğini kabul etmedi. */
const REJECTED = 'reddedildi';
/** Adı davetten türetilmiş belge; eski sürümün kayıtlarında yoktur. */
const GUEST = 'beraber-konuk:';

export function toBase64(bytes: Uint8Array): string {
  let text = '';
  for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(text);
}

export const fromBase64 = (text: string) => Uint8Array.from(atob(text), (letter) => letter.charCodeAt(0));

function post(message: object): void {
  bridge!.post(message);
}

const send = (id: string, bytes: Uint8Array<ArrayBuffer>) => {
  for (const part of split(bytes)) post({ t: 'send', id, data: toBase64(part) });
};

// Belgeler

interface Held {
  readonly doc: Doc;
  readonly copy: LocalCopy;
}

const held = new Map<string, Promise<Held>>();

/** Pencere açık kaldıkça belge bellekte bir kez durur; paylaşılan belge başka sayfadayken de işler. */
export function hold(room: string): Promise<Held> {
  let found = held.get(room);
  if (!found) {
    const doc = new Doc();
    held.set(room, (found = LocalCopy.open(room, doc).then((copy) => ({ doc, copy }))));
  }
  return found;
}

// Paylaşan taraf

const shares = new Map<string, Promise<{ network: FakeNetwork; own: FakeCable }>>();
const guests = new Map<string, { room: Room; connection: Connection }>();

let flushes = 0;
const flushing = new Map<number, (ok: boolean) => void>();

/** Belgeyi yazar, kabuk diske indirdiğini söyleyince biter. */
async function persist(room: string, update: Uint8Array | null): Promise<void> {
  const { doc, copy } = await hold(room);
  // Odaya gelen, paylaşanın kendi kopyasına henüz ulaşmamış olabilir.
  if (update) doc.apply(update);
  copy.save();
  const n = ++flushes;
  const ok = await new Promise<boolean>((resolve) => {
    flushing.set(n, resolve);
    post({ t: 'flush', n, k: DOC + room });
  });
  if (ok) return;
  copy.invalidate();
  throw new Error('diske yazılamadı');
}

function session(room: string) {
  let found = shares.get(room);
  if (!found) {
    found = hold(room).then(({ doc }) => {
      const network = new FakeNetwork(new Room((update) => persist(room, update)), () => {});
      // Paylaşanın kendi belgesi de odaya bağlı bir kopyadır.
      const own = network.attach(doc, {});
      own.connect();
      return { network, own };
    });
    shares.set(room, found);
  }
  return found;
}

/** Sayfa açılınca daha önce paylaşılmış belgeler yeniden erişilir olur. */
export function resume(): void {
  if (!EXE) return;
  post({ t: 'shares' });
}

// Olaylar

/** Konuk bağlantıları olayları sırayla işlesin diye tek zincir. */
let chain: Promise<unknown> = Promise.resolve();
const waiting = new Map<string, (event: Event_) => void>();
const sharing = new Map<string, (event: Event_ & { t: 'shared' }) => void>();

async function handle(event: Event_): Promise<void> {
  switch (event.t) {
    case 'shares':
      await Promise.all(event.rooms.map(session));
      break;
    case 'shared':
      sharing.get(event.room)?.(event);
      break;
    case 'guest': {
      const { room } = (await session(event.room)).network;
      const connection: Connection = {
        write: event.write,
        user: '',
        send: (bytes) => send(event.id, bytes),
        reject: () => post({ t: 'leave', id: event.id, rejected: true }),
      };
      guests.set(event.id, { room, connection });
      room.join(connection);
      break;
    }
    case 'data': {
      const guest = guests.get(event.id);
      if (guest) guest.room.receive(guest.connection, fromBase64(event.data));
      else waiting.get(event.id)?.(event);
      break;
    }
    case 'gone': {
      const guest = guests.get(event.id);
      if (guest) guest.room.leave(guest.connection);
      guests.delete(event.id);
      waiting.get(event.id)?.(event);
      break;
    }
    case 'open':
    case 'fail':
      waiting.get(event.id)?.(event);
      break;
    case 'flushed':
      flushing.get(event.n)?.(event.ok);
      flushing.delete(event.n);
      break;
    case 'unsaved':
      alert(t('diskFailed', { reason: event.reason }));
  }
}

if (bridge) {
  const take = (event: Event_) => {
    chain = chain.then(() => handle(event)).catch((error) => console.error(error));
  };
  bridge.queue.forEach(take);
  bridge.event = take;
}

// Katılan taraf

let counter = 0;

export const invitation = (room: string) => (EXE ? localStorage.getItem(INVITE + room) : null);

export interface Wire {
  readonly link: Link;
  enter(): void;
  leave(): void;
  describe(trouble: string): string;
}

interface Events extends LinkEvents {
  connection(reason: string, code: number): void;
}

/** Belgenin bu pencerede nereye bağlı olduğu: başkasının paylaşımına, kendi paylaşımımıza ya da hiçbir yere. */
export async function wireFor(room: string, doc: Doc, events: Events): Promise<Wire> {
  const code = invitation(room);
  if (code) return guestWire(code, doc, events, localStorage.getItem(READER + room) !== null);
  const shared = shares.get(room);
  if (shared) {
    const cable = (await shared).network.attach(doc, events);
    return {
      link: cable.link,
      enter: () => cable.connect(),
      leave: () => cable.disconnect(),
      describe: () => t('sharingSaved'),
    };
  }
  const link = new Link(doc, () => {}, events);
  return { link, enter: () => {}, leave: () => {}, describe: () => t('savedHere') };
}

function guestWire(code: string, doc: Doc, events: Events, reader: boolean): Wire {
  let id = '';
  let open = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const link = new Link(doc, (bytes) => open && send(id, bytes), events);
  const enter = () => {
    if (id) return;
    clearTimeout(timer);
    if (reader) link.receive(encodeMessage({ kind: 'access', write: false }));
    id = `c${++counter}`;
    const mine = id;
    waiting.set(mine, (event) => {
      if (event.t === 'open') {
        open = true;
        events.connection('', 0);
        link.open();
      } else if (event.t === 'data') {
        link.receive(fromBase64(event.data));
      } else if (event.t === 'fail' || event.t === 'gone') {
        waiting.delete(mine);
        id = '';
        open = false;
        link.close();
        const stopped = event.reason === STOPPED;
        const rejected = event.reason === REJECTED;
        if (rejected) warn(t('rejected', { why: t('document') }), t('close'));
        events.connection(stopped ? t('stopped') : rejected ? '' : shellError(event.reason), 0);
        if (!stopped) timer = setTimeout(enter, rejected ? RETRY_MS * 20 : RETRY_MS);
      }
    });
    post({ t: 'join', id: mine, code });
  };
  return {
    link,
    enter,
    leave() {
      clearTimeout(timer);
      if (id) {
        waiting.delete(id);
        post({ t: 'leave', id });
      }
      id = '';
      open = false;
      link.close();
    },
    describe(trouble) {
      if (open) return !link.writable ? t('readOnly') : link.saved ? t('reached') : t('sending');
      return trouble ? t('keptHere', { trouble }) : t('connecting');
    },
  };
}

// Pencereler

function dialog(title: string, ...content: Node[]): HTMLDialogElement {
  const box = h('dialog', { onclose: () => box.remove() }, h('h2', {}, title), ...content);
  document.body.append(box);
  box.showModal();
  return box;
}

/** Kabuk hatayı kod olarak yollar, ayrıntısı varsa iki noktadan sonradır. */
function shellError(reason: string): string {
  const [code, ...rest] = reason.split(': ');
  const keys: Record<string, Key> = {
    'code-invalid': 'codeInvalid', 'host-closed': 'hostClosed', unreachable: 'unreachable', lost: 'lost',
    mismatch: 'mismatch', revoked: 'revoked', 'share-failed': 'shareFailed', 'host-full': 'hostFull',
  };
  return keys[code] ? t(keys[code], { reason: rest.join(': ') }) : reason;
}

/** `changed` paylaşım açılınca ya da kapanınca çağrılır, sayfa bağlantısını yeniden kursun. */
export function openShare(room: string, changed: () => void): void {
  if (invitation(room)) {
    const box = dialog(t('share'),
      h('p', {}, t('sharedToYou')),
      h('div', { class: 'actions' },
        h('button', { type: 'button', onclick: () => { localStorage.removeItem(INVITE + room); localStorage.removeItem(READER + room); box.close(); changed(); } }, t('leaveShare')),
        h('button', { type: 'button', onclick: () => box.close() }, t('close'))));
    return;
  }
  const mode = h('select', { 'aria-label': t('guestCan') }, h('option', { value: 'write' }, t('canWrite')), h('option', { value: 'read' }, t('canRead')));
  const code = h('input', { readonly: true, 'aria-label': t('inviteCode'), onclick: () => code.select() });
  const problem = h('p', { class: 'problem', role: 'alert' });
  const result = h('div', { hidden: true },
    h('p', { class: 'row' }, code, h('button', { type: 'button', onclick: () => void navigator.clipboard.writeText(code.value) }, t('copy'))),
    h('p', {}, t('codeHint')));
  const stop = h('button', { type: 'button', class: 'danger', hidden: !shares.has(room), onclick: () => {
    post({ t: 'stop', room });
    void shares.get(room)?.then(({ own }) => own.disconnect());
    shares.delete(room);
    box.close();
    changed();
  } }, t('stopSharing'));
  const share = h('button', { type: 'button', class: 'primary', onclick: async () => {
    const fresh = !shares.has(room);
    await session(room);
    sharing.set(room, (event) => {
      problem.textContent = shellError(event.reason ?? '');
      result.hidden = !event.code;
      code.value = event.code ?? '';
      stop.hidden = !event.code;
      if (fresh && event.code) changed();
    });
    post({ t: 'share', room, write: mode.value === 'write' });
  } }, t('createCode'));
  mode.addEventListener('change', () => (result.hidden = true));
  const box = dialog(t('share'),
    h('p', {}, t('network')),
    h('p', {}, t('firewall')),
    h('label', {}, t('guestRole'), mode),
    result,
    problem,
    h('div', { class: 'actions' }, share, stop, h('button', { type: 'button', onclick: () => box.close() }, t('close'))));
}

/**
 * 2.3.0 ve öncesi davette söylenen adı kullanıyordu. O kopya davete bağlı ada taşınır, eskisi yerel
 * belge olarak kalır ve artık kimseyle eşitlenmez. Belgenin açılacağı adı döndürür.
 */
export async function adopt(room: string): Promise<string> {
  const code = invitation(room);
  if (!code || localStorage.getItem(GUEST + room) !== null) return room;
  const bytes = fromBase64(code.replace(/\s/g, '').replace(/^beraber1:/, '').replaceAll('-', '+').replaceAll('_', '/'));
  const start = 1 + bytes[0] * 4 + 2;
  const host = [...bytes.subarray(start, start + 32)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  const local = await guestRoom(host, room);
  for (const prefix of [DOC, VERSIONS]) {
    const saved = localStorage.getItem(prefix + room);
    if (saved !== null && localStorage.getItem(prefix + local) === null) localStorage.setItem(prefix + local, saved);
  }
  // Aynı belgeye yeni bir davetle girilmişse o kod ve yetki geçerlidir.
  if (localStorage.getItem(INVITE + local) === null) keep(local, code, localStorage.getItem(READER + room) === null);
  localStorage.removeItem(INVITE + room);
  localStorage.removeItem(READER + room);
  remember(local, '');
  return local;
}

function keep(room: string, code: string, write: boolean): void {
  localStorage.setItem(GUEST + room, '1');
  localStorage.setItem(INVITE + room, code);
  if (write) localStorage.removeItem(READER + room);
  else localStorage.setItem(READER + room, '1');
}

/** Kodla katılma penceresi. Bağlanınca belge açılır. */
export function openJoin(joined: (room: string) => void): void {
  const code = h('input', { required: true, autocomplete: 'off', placeholder: 'beraber1:…' });
  const name = h('input', { maxlength: 40, value: localStorage.getItem('ad') ?? '' });
  const problem = h('p', { class: 'problem', role: 'alert' });
  const go = h('button', { type: 'submit', class: 'primary' }, t('join'));
  const form = h('form', { onsubmit: (event) => {
    event.preventDefault();
    const id = `c${++counter}`;
    const given = code.value.trim();
    go.disabled = true;
    problem.textContent = t('connecting');
    waiting.set(id, async (answer) => {
      if (answer.t === 'data') return;
      waiting.delete(id);
      go.disabled = false;
      if (answer.t !== 'open') {
        problem.textContent = answer.t === 'fail' ? shellError(answer.reason) : t('dropped');
        return;
      }
      post({ t: 'leave', id });
      localStorage.setItem('ad', name.value.trim());
      const room = await guestRoom(answer.host, answer.room).catch(() => null);
      if (room === null) {
        problem.textContent = t('codeInvalid');
        return;
      }
      keep(room, given, answer.write);
      box.close();
      joined(room);
    });
    post({ t: 'join', id, code: given });
  } },
    h('p', {}, t('network')),
    h('label', {}, t('inviteLabel'), code),
    h('label', {}, t('yourName'), name),
    problem,
    h('div', { class: 'actions' }, go, h('button', { type: 'button', onclick: () => box.close() }, t('close'))));
  const box = dialog(t('join'), form);
}
