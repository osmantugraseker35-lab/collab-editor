const uiEnglish = typeof document !== 'undefined' && document.documentElement.lang === 'en';
/**
 * Masaüstü uygulaması (beraber.exe). Sayfa aynı sayfadır; kabuk `window.__beraber`'i koymuşsa kayıtlar
 * şifreli dosyalara gider ve "Paylaş" aynı ağdaki başka bir beraber.exe'ye açılır. Paylaşılan belgenin
 * odası paylaşanın sayfasında durur, kabuk yalnızca baytları taşır.
 */
import { Doc } from '../crdt/doc.ts';
import { encodeMessage, split } from '../sync/protocol.ts';
import { Link, type LinkEvents } from '../sync/link.ts';
import { Room, type Connection } from '../sync/room.ts';
import { h } from './dom.ts';
import { FakeNetwork, type FakeCable } from './network.ts';
import { LocalCopy } from './storage.ts';

interface Bridge {
  post(message: object): void;
  queue: Event_[];
  event(value: Event_): void;
}

type Event_ =
  | { t: 'shares'; rooms: string[] }
  | { t: 'shared'; room: string; code?: string; reason?: string }
  | { t: 'guest'; id: string; room: string; write: boolean }
  | { t: 'open'; id: string; room: string; write: boolean }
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

function session(room: string) {
  let found = shares.get(room);
  if (!found) {
    found = hold(room).then(({ doc }) => {
      const network = new FakeNetwork(new Room(), () => {});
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
        reject: () => post({ t: 'leave', id: event.id }),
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
    case 'unsaved':
      alert((uiEnglish ? `Could not save to disk. ${event.reason}` : `Kayıt diske yazılamadı: ${event.reason}`));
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
      describe: () => (uiEnglish ? "Sharing · Saved on this computer" : 'Paylaşılıyor, bu bilgisayarda kayıtlı'),
    };
  }
  const link = new Link(doc, () => {}, events);
  return { link, enter: () => {}, leave: () => {}, describe: () => (uiEnglish ? "Saved on this computer" : 'Bu bilgisayarda kayıtlı') };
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
        events.connection(stopped ? (uiEnglish ? "The host stopped sharing" : 'Paylaşan paylaşımı durdurdu') : event.reason, 0);
        if (!stopped) timer = setTimeout(enter, RETRY_MS);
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
      if (open) return !link.writable ? (uiEnglish ? "View only" : 'Yalnızca okuyabilirsin') : link.saved ? (uiEnglish ? "Received by host" : 'Paylaşana ulaştı') : (uiEnglish ? "Sending" : 'Gönderiliyor');
      return trouble ? (uiEnglish ? `${trouble} Your changes are saved on this computer.` : `${trouble} Yazdıkların bu bilgisayarda duruyor.`) : (uiEnglish ? "Connecting" : 'Bağlanıyor');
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

const NETWORK = (uiEnglish ? "Only computers on the same local network can join. Sharing over the internet is unavailable." : 'Yalnızca aynı ağdaki (aynı modem ya da Wi-Fi) bilgisayarlar katılabilir, internet üzerinden çalışmaz.');

/** `changed` paylaşım açılınca ya da kapanınca çağrılır, sayfa bağlantısını yeniden kursun. */
export function openShare(room: string, changed: () => void): void {
  if (invitation(room)) {
    const box = dialog((uiEnglish ? "Share" : 'Paylaş'),
      h('p', {}, (uiEnglish ? "You joined with a code. Only the host can invite others." : 'Bu belge sana bir kodla paylaşıldı. Başkalarını paylaşan ekleyebilir.')),
      h('div', { class: 'actions' },
        h('button', { type: 'button', onclick: () => { localStorage.removeItem(INVITE + room); localStorage.removeItem(READER + room); box.close(); changed(); } }, (uiEnglish ? "Leave session" : 'Paylaşımdan ayrıl')),
        h('button', { type: 'button', onclick: () => box.close() }, (uiEnglish ? "Close" : 'Kapat'))));
    return;
  }
  const mode = h('select', { 'aria-label': (uiEnglish ? "Participant permissions" : 'Katılan ne yapabilir') }, h('option', { value: 'write' }, (uiEnglish ? "Can edit" : 'yazabilir')), h('option', { value: 'read' }, (uiEnglish ? "Can view" : 'yalnız okur')));
  const code = h('input', { readonly: true, 'aria-label': (uiEnglish ? "Invitation code" : 'Davet kodu'), onclick: () => code.select() });
  const problem = h('p', { class: 'problem', role: 'alert' });
  const result = h('div', { hidden: true },
    h('p', { class: 'row' }, code, h('button', { type: 'button', onclick: () => void navigator.clipboard.writeText(code.value) }, (uiEnglish ? "Copy" : 'Kopyala'))),
    h('p', {}, (uiEnglish ? "Select Join in collab-editor.exe and paste this code. Anyone with the code can join." : 'Öteki kişi collab-editor.exe\'de "Katıl"a basıp bu kodu yapıştırır. Kodu kime verirsen o girer.')));
  const stop = h('button', { type: 'button', class: 'danger', hidden: !shares.has(room), onclick: () => {
    post({ t: 'stop', room });
    void shares.get(room)?.then(({ own }) => own.disconnect());
    shares.delete(room);
    box.close();
    changed();
  } }, (uiEnglish ? "Stop sharing" : 'Paylaşmayı durdur'));
  const share = h('button', { type: 'button', class: 'primary', onclick: async () => {
    const fresh = !shares.has(room);
    await session(room);
    sharing.set(room, (event) => {
      problem.textContent = event.reason ?? '';
      result.hidden = !event.code;
      code.value = event.code ?? '';
      stop.hidden = !event.code;
      if (fresh && event.code) changed();
    });
    post({ t: 'share', room, write: mode.value === 'write' });
  } }, (uiEnglish ? "Create code" : 'Kod oluştur'));
  mode.addEventListener('change', () => (result.hidden = true));
  const box = dialog((uiEnglish ? "Share" : 'Paylaş'),
    h('p', {}, NETWORK),
    h('p', {}, (uiEnglish ? "If Windows Firewall prompts you, allow access on the network you are using." : 'Windows güvenlik duvarı sorarsa bağlı olduğun ağ için izin ver.')),
    h('label', {}, (uiEnglish ? "Participants " : 'Katılan '), mode),
    result,
    problem,
    h('div', { class: 'actions' }, share, stop, h('button', { type: 'button', onclick: () => box.close() }, (uiEnglish ? "Close" : 'Kapat'))));
}

/** Kodla katılma penceresi. Bağlanınca belge açılır. */
export function openJoin(joined: (room: string) => void): void {
  const code = h('input', { required: true, autocomplete: 'off', placeholder: 'beraber1:…' });
  const name = h('input', { maxlength: 40, value: localStorage.getItem('ad') ?? '' });
  const problem = h('p', { class: 'problem', role: 'alert' });
  const go = h('button', { type: 'submit', class: 'primary' }, (uiEnglish ? "Join" : 'Katıl'));
  const form = h('form', { onsubmit: (event) => {
    event.preventDefault();
    const id = `c${++counter}`;
    const given = code.value.trim();
    go.disabled = true;
    problem.textContent = (uiEnglish ? "Connecting" : 'Bağlanıyor');
    waiting.set(id, (answer) => {
      if (answer.t === 'data') return;
      waiting.delete(id);
      go.disabled = false;
      if (answer.t !== 'open') {
        problem.textContent = answer.t === 'fail' ? answer.reason : (uiEnglish ? "Connection lost. Try again." : 'Bağlantı koptu, yeniden dene.');
        return;
      }
      post({ t: 'leave', id });
      localStorage.setItem('ad', name.value.trim());
      localStorage.setItem(INVITE + answer.room, given);
      if (answer.write) localStorage.removeItem(READER + answer.room);
      else localStorage.setItem(READER + answer.room, '1');
      box.close();
      joined(answer.room);
    });
    post({ t: 'join', id, code: given });
  } },
    h('p', {}, NETWORK),
    h('label', {}, (uiEnglish ? "Invitation code " : 'Davet kodu '), code),
    h('label', {}, (uiEnglish ? "Your name " : 'Adın '), name),
    problem,
    h('div', { class: 'actions' }, go, h('button', { type: 'button', onclick: () => box.close() }, (uiEnglish ? "Close" : 'Kapat'))));
  const box = dialog((uiEnglish ? "Join" : 'Katıl'), form);
}
