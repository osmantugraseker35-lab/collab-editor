const uiEnglish = typeof document !== 'undefined' && document.documentElement.lang === 'en';
import { Doc, type Anchor } from '../crdt/doc.ts';
import { split } from '../sync/protocol.ts';
import { Link } from '../sync/link.ts';
import { titleFrom } from '../sync/title.ts';
import { accountName, login, openSharing, SERVERLESS } from './account.ts';
import { h, ink } from './dom.ts';
import { difference, openEditor, type Person } from './editor.ts';
import { EXE, hold, openShare, wireFor, type Wire as ExeWire } from './exe.ts';
import { LocalCopy, remember } from './storage.ts';
import { openVersions, Versions } from './versions.ts';

const NAME = 'ad';
const RETRY_MS = 500;
const RETRY_LIMIT_MS = 15_000;
/** Sunucunun kapanış kodları. */
const FORBIDDEN = 4403;
const DELETED = 4410;

function parsePerson(text: string): Person | null {
  try {
    const { name, anchor, head } = JSON.parse(text) as Person;
    const valid = (mark: Anchor) => mark === null || (Number.isSafeInteger(mark.agent) && Number.isSafeInteger(mark.seq));
    return typeof name === 'string' && valid(anchor) && valid(head) ? { name: name.slice(0, 40), anchor, head } : null;
  } catch {
    return null;
  }
}

/** Yapılan işe göre dışarıdan istenenler. */
export interface PageActions {
  /** Metni yeni bir belgeye taşır. */
  copy(text: string): void;
  /** Giriş yapıldı, sayfa yeniden açılsın. */
  entered(): void;
}

/** Ortak yazılan belgenin sayfası. */
export async function openPage(main: HTMLElement, room: string, actions: PageActions, start = ''): Promise<() => void> {
  let doc = new Doc();
  let copy: LocalCopy | null = null;
  try {
    if (EXE) ({ doc, copy } = await hold(room));
    else copy = await LocalCopy.open(room, doc);
  } catch (error) {
    // Gizli pencerede depolama kapalı olabilir, belge yine de sunucuyla çalışır.
    console.warn((uiEnglish ? "could not open the local copy" : 'yerel kopya açılamadı'), error);
  }
  if (start && doc.length === 0) doc.insert(0, start);
  remember(room, titleFrom(doc.pieces()));
  const versions = new Versions(room, doc);

  const people = new Map<number, Person>();
  let marks: { anchor: Anchor; head: Anchor } = { anchor: null, head: null };
  let trouble = '';
  let closedWith = 0;
  const account = accountName();
  const status = h('p', { class: 'status', role: 'status' });
  const others = h('p', { class: 'others' });
  const words = h('p', { class: 'words' });
  const name = h('input', { value: localStorage.getItem(NAME) ?? '', maxlength: 40, autocomplete: 'nickname', placeholder: (uiEnglish ? "Guest" : 'Misafir'), oninput: () => {
    localStorage.setItem(NAME, name.value);
    announce();
  } });
  const paper = h('div', { class: 'paper' });
  const denied = h('div', { class: 'denied', hidden: true });

  const desktop: ExeWire | null = EXE ? await wireFor(room, doc, events()) : null;
  const wire: Wire = desktop
    ?? (import.meta.env.VITE_SUNUCUSUZ ? openTabs(room, doc, events()) : openSocket(room, doc, events()));
  const editor = openEditor({
    parent: paper,
    doc,
    label: (uiEnglish ? "Document" : 'Belge'),
    people,
    moved: (anchor, head) => {
      marks = { anchor, head };
      announce();
    },
  });
  main.replaceChildren(
    h('h1', { class: 'hidden' }, (uiEnglish ? "Document" : 'Belge')),
    h('div', { class: 'bar' },
      !account && h('label', {}, (uiEnglish ? "Your name " : 'Adın '), name),
      others,
      status,
      words,
      h('div', { class: 'actions' },
        h('button', { type: 'button', title: 'Ctrl+S', onclick: keep }, (uiEnglish ? "Save version" : 'Sürüm kaydet')),
        h('button', { type: 'button', onclick: () => openVersions(versions, editor.view.state.readOnly ? null : restore) }, (uiEnglish ? "History" : 'Geçmiş')),
        EXE
          ? h('button', { type: 'button', onclick: () => openShare(room, () => dispatchEvent(new Event('hashchange'))) }, (uiEnglish ? "Share" : 'Paylaş'))
          : SERVERLESS
          ? h('button', { type: 'button', onclick: (event) => void share(event.currentTarget as HTMLButtonElement) }, (uiEnglish ? "Copy link" : 'Bağlantıyı kopyala'))
          : h('button', { type: 'button', onclick: () => void openSharing(room, () => actions.copy(doc.toString())) }, (uiEnglish ? "Share" : 'Paylaş')),
        h('button', { type: 'button', onclick: download }, (uiEnglish ? "Download" : 'İndir')),
      ),
    ),
    paper,
    denied,
  );
  const unsubscribe = doc.subscribe(show);
  const hide = () => {
    copy?.save();
    wire.leave();
  };
  addEventListener('pagehide', hide);
  addEventListener('pageshow', wire.enter);
  addEventListener('keydown', shortcut);
  announce();
  wire.enter();
  show();
  editor.view.focus();

  function events() {
    return {
      saved: () => show(),
      access: () => show(),
      presence(agent: number, text: string, user: string) {
        const person = text ? parsePerson(text) : null;
        // Hesap adını sunucu doğrular, elle yazılan ad hesapla karışmasın.
        if (person) people.set(agent, { ...person, name: user || (SERVERLESS ? person.name : (uiEnglish ? `${person.name} (guest)` : `${person.name} (misafir)`)) });
        else people.delete(agent);
        editor.refreshPeople();
        show();
      },
      connection(reason: string, code: number) {
        trouble = reason;
        closedWith = code;
        people.clear();
        editor.refreshPeople();
        show();
      },
    };
  }

  function announce(): void {
    wire.link.presence = JSON.stringify({ name: account ?? (name.value.trim() || (uiEnglish ? "Guest" : 'Misafir')), ...marks } satisfies Person);
  }

  function show(): void {
    const shut = closedWith === FORBIDDEN || closedWith === DELETED;
    const text = closedWith === DELETED ? (uiEnglish ? "This document was deleted. You are viewing the local copy in this browser." : 'Belge silindi, burada gördüğün bu tarayıcıdaki kopyası')
      : closedWith === FORBIDDEN ? (uiEnglish ? "You no longer have access. You are viewing the local copy in this browser." : 'Bu belgeye girme iznin yok, burada gördüğün bu tarayıcıdaki kopyası')
        : wire.describe(trouble, copy !== null);
    editor.readOnly = shut || !wire.link.writable;
    const empty = shut && doc.length === 0;
    if (empty && denied.hidden) denied.replaceChildren(...explain());
    denied.hidden = !empty;
    paper.hidden = empty;
    status.hidden = empty;
    if (status.textContent !== text) status.textContent = text;
    words.textContent = (uiEnglish ? `${editor.words} ${editor.words === 1 ? "word" : "words"}` : `${editor.words} sözcük`);
    document.title = titleFrom(doc.pieces()) || 'Boş belge';
    others.replaceChildren(...[...people].map(([agent, person]) => h('span', { class: `person ${ink(agent)}` }, person.name)));
  }

  /** Girilemeyen belgenin yerinde duran açıklama. */
  function explain(): HTMLElement[] {
    if (closedWith === DELETED) return [h('h2', {}, (uiEnglish ? "This document was deleted" : 'Bu belge silinmiş')), h('p', {}, h('a', { href: '#/' }, (uiEnglish ? "Back to home" : 'Ana sayfaya dön')))];
    const advice = account
      ? (uiEnglish ? `Signed in as ${account}. Ask the owner to add you. The document will open automatically when you have access.` : `${account} hesabıyla girdin. Sahibinden seni belgeye eklemesini iste, eklenince burada kendiliğinden açılır.`)
      : (uiEnglish ? "This document is private. Sign in with an account that has access." : 'Belge herkese açık değil. Eklenen hesaplardan biri seninse giriş yap.');
    return [
      h('h2', {}, (uiEnglish ? "You do not have access to this document" : 'Bu belgeye girme iznin yok')),
      h('p', {}, advice),
      ...(account ? [] : [h('button', { type: 'button', class: 'primary', onclick: () => login(actions.entered) }, (uiEnglish ? "Sign in" : 'Giriş yap'))]),
    ];
  }

  function keep(): void {
    copy?.save();
    const button = main.querySelector<HTMLButtonElement>('.actions button')!;
    button.textContent = versions.keep(true) ? (uiEnglish ? "Saved" : 'Kaydedildi') : (uiEnglish ? "Could not save" : 'Kaydedilemedi');
    setTimeout(() => (button.textContent = (uiEnglish ? "Save version" : 'Sürüm kaydet')), 1500);
  }

  function shortcut(event: KeyboardEvent): void {
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.key.toLowerCase() !== 's') return;
    event.preventDefault();
    keep();
  }

  /** Eski hâle dönmek de bir düzenlemedir, geri alınır ve herkese gider. */
  function restore(text: string): void {
    const now = doc.toString();
    if (now !== text) editor.view.dispatch({ changes: difference(now, text) });
    editor.view.focus();
  }

  async function share(button: HTMLButtonElement): Promise<void> {
    try {
      await navigator.clipboard.writeText(location.href);
      button.textContent = (uiEnglish ? "Copied" : 'Kopyalandı');
    } catch {
      button.textContent = (uiEnglish ? "Could not copy. Copy the address manually." : 'Kopyalanamadı, adresi elle al');
    }
    setTimeout(() => (button.textContent = (uiEnglish ? "Copy link" : 'Bağlantıyı kopyala')), 2000);
  }

  function download(): void {
    const url = URL.createObjectURL(new Blob([doc.toString()], { type: 'text/plain' }));
    h('a', { href: url, download: `${(titleFrom(doc.pieces()) || 'belge').replaceAll(/[\\/:*?"<>|]/g, '').slice(0, 60).trim() || 'belge'}.txt` }).click();
    setTimeout(() => URL.revokeObjectURL(url));
  }

  return () => {
    removeEventListener('pagehide', hide);
    removeEventListener('pageshow', wire.enter);
    removeEventListener('keydown', shortcut);
    versions.close();
    hide();
    unsubscribe();
    wire.link.dispose();
    editor.destroy();
    // Masaüstünde belge pencere kapanana kadar açık kalır.
    if (!EXE) copy?.close();
  };
}

interface Events {
  saved(): void;
  access(write: boolean): void;
  presence(agent: number, text: string, user: string): void;
  connection(reason: string, code: number): void;
}

interface Wire {
  readonly link: Link;
  enter(): void;
  leave(): void;
  describe(trouble: string, local: boolean): string;
}

/** Sunucuya bağlantı. Koparsa giderek seyrekleşen aralıklarla yeniden dener. */
function openSocket(room: string, doc: Doc, events: Events): Wire {
  let socket: WebSocket | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wait = RETRY_MS;
  const link = new Link(doc, (bytes) => {
    for (const part of split(bytes)) socket?.send(part);
  }, events);

  const enter = () => {
    if (socket) return;
    clearTimeout(timer);
    const url = new URL(`esitle/${room}`, location.href);
    url.protocol = url.protocol.replace('http', 'ws');
    url.hash = '';
    const current = new WebSocket(url);
    let entered = false;
    socket = current;
    current.binaryType = 'arraybuffer';
    current.onopen = () => {
      link.open();
    };
    current.onmessage = ({ data }) => {
      // Bağlantı kurulsa da izin yoksa hemen kapanır, içeri girildiği ilk iletiden anlaşılır.
      if (!entered) events.connection('', 0);
      entered = true;
      wait = RETRY_MS;
      link.receive(new Uint8Array(data as ArrayBuffer));
    };
    current.onclose = ({ reason, code }) => {
      if (socket !== current) return;
      socket = null;
      link.close();
      events.connection(reason, code);
      if (code === DELETED) return;
      // Herkes aynı anda geri dönmesin diye süreye rastgelelik katılır.
      timer = setTimeout(enter, wait * (0.5 + Math.random()));
      wait = Math.min(wait * 2, RETRY_LIMIT_MS);
    };
  };
  addEventListener('online', enter);
  return {
    link,
    enter,
    leave() {
      clearTimeout(timer);
      const current = socket;
      socket = null;
      link.close();
      current?.close();
    },
    describe(trouble, local) {
      if (socket?.readyState === WebSocket.OPEN && !link.writable) return (uiEnglish ? "View only" : 'Yalnızca okuyabilirsin');
      if (socket?.readyState === WebSocket.OPEN) return link.saved ? (uiEnglish ? "Saved" : 'Kaydedildi') : (uiEnglish ? "Saving" : 'Kaydediliyor');
      const kept = local ? (uiEnglish ? "your changes are saved in this browser" : 'yazdıkların bu tarayıcıda duruyor') : (uiEnglish ? "keep this page open" : 'bu sayfayı kapatma');
      return (uiEnglish ? `Offline${trouble && ` (${trouble})`}, ${kept}` : `Bağlantı yok${trouble && ` (${trouble})`}, ${kept}`);
    },
  };
}

/** Sunucusuz yayında aynı tarayıcının sekmeleri birbirine bağlanır. */
function openTabs(room: string, doc: Doc, events: Events): Wire {
  let channel: BroadcastChannel | null = null;
  const link = new Link(doc, (bytes) => channel?.postMessage(bytes), events);
  return {
    link,
    enter() {
      if (channel) return;
      channel = new BroadcastChannel(`beraber:${room}`);
      channel.onmessage = ({ data }) => link.receive(data as Uint8Array);
      link.open();
    },
    leave() {
      link.farewell();
      link.close();
      channel?.close();
      channel = null;
    },
    describe: (_, local) => (local ? (uiEnglish ? "Saved in this browser" : 'Bu tarayıcıda duruyor') : (uiEnglish ? "Storage is blocked. Keep this page open." : 'Tarayıcı saklamaya izin vermiyor, sayfayı kapatma')),
  };
}
