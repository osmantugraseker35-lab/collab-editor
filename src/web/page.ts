import { Doc, type Anchor } from '../crdt/doc.ts';
import { Link } from '../sync/link.ts';
import { h, ink } from './dom.ts';
import { openEditor, type Person } from './editor.ts';
import { LocalCopy, remember, titleOf } from './storage.ts';

const NAME = 'ad';
const RETRY_MS = 500;
const RETRY_LIMIT_MS = 15_000;

function parsePerson(text: string): Person | null {
  try {
    const { name, anchor, head } = JSON.parse(text) as Person;
    const valid = (mark: Anchor) => mark === null || (Number.isSafeInteger(mark.agent) && Number.isSafeInteger(mark.seq));
    return typeof name === 'string' && valid(anchor) && valid(head) ? { name: name.slice(0, 40), anchor, head } : null;
  } catch {
    return null;
  }
}

/** Adresi bilen herkesin yazabildiği belge. */
export async function openPage(main: HTMLElement, room: string): Promise<() => void> {
  const doc = new Doc();
  let copy: LocalCopy | null = null;
  try {
    copy = await LocalCopy.open(room, doc);
  } catch (error) {
    // Gizli pencerede depolama kapalı olabilir, belge yine de sunucuyla çalışır.
    console.warn('yerel kopya açılamadı', error);
  }
  remember(room, doc.toString());

  const people = new Map<number, Person>();
  let marks: { anchor: Anchor; head: Anchor } = { anchor: null, head: null };
  let trouble = '';
  const status = h('p', { class: 'status', role: 'status' });
  const others = h('p', { class: 'others' });
  const name = h('input', { value: localStorage.getItem(NAME) ?? '', maxlength: 40, autocomplete: 'nickname', placeholder: 'Misafir', oninput: () => {
    localStorage.setItem(NAME, name.value);
    announce();
  } });
  const paper = h('div', { class: 'paper' });

  const wire = import.meta.env.VITE_SUNUCUSUZ ? openTabs(room, doc, events()) : openSocket(room, doc, events());
  const editor = openEditor({
    parent: paper,
    doc,
    label: 'Belge',
    people,
    moved: (anchor, head) => {
      marks = { anchor, head };
      announce();
    },
  });
  main.replaceChildren(
    h('h1', { class: 'hidden' }, 'Belge'),
    h('div', { class: 'bar' },
      h('label', {}, 'Adın ', name),
      others,
      status,
      h('div', { class: 'actions' },
        h('button', { type: 'button', onclick: (event) => void share(event.currentTarget as HTMLButtonElement) }, 'Bağlantıyı kopyala'),
        h('button', { type: 'button', onclick: download }, 'İndir'),
      ),
    ),
    paper,
  );
  const unsubscribe = doc.subscribe(show);
  const hide = () => {
    copy?.save();
    wire.leave();
  };
  addEventListener('pagehide', hide);
  addEventListener('pageshow', wire.enter);
  announce();
  wire.enter();
  show();
  editor.view.focus();

  function events() {
    return {
      saved: () => show(),
      presence(agent: number, text: string) {
        const person = text ? parsePerson(text) : null;
        if (person) people.set(agent, person);
        else people.delete(agent);
        editor.refreshPeople();
        show();
      },
      connection(reason: string) {
        trouble = reason;
        people.clear();
        editor.refreshPeople();
        show();
      },
    };
  }

  function announce(): void {
    wire.link.presence = JSON.stringify({ name: name.value.trim() || 'Misafir', ...marks } satisfies Person);
  }

  function show(): void {
    const text = wire.describe(trouble, copy !== null);
    if (status.textContent !== text) status.textContent = text;
    document.title = titleOf(doc.toString()) || 'Boş belge';
    others.replaceChildren(...[...people].map(([agent, person]) => h('span', { class: `person ${ink(agent)}` }, person.name)));
  }

  async function share(button: HTMLButtonElement): Promise<void> {
    try {
      await navigator.clipboard.writeText(location.href);
      button.textContent = 'Kopyalandı';
    } catch {
      button.textContent = 'Kopyalanamadı, adresi elle al';
    }
    setTimeout(() => (button.textContent = 'Bağlantıyı kopyala'), 2000);
  }

  function download(): void {
    const url = URL.createObjectURL(new Blob([doc.toString()], { type: 'text/plain' }));
    h('a', { href: url, download: 'belge.txt' }).click();
    setTimeout(() => URL.revokeObjectURL(url));
  }

  return () => {
    removeEventListener('pagehide', hide);
    removeEventListener('pageshow', wire.enter);
    hide();
    unsubscribe();
    wire.link.dispose();
    editor.destroy();
    copy?.close();
  };
}

interface Events {
  saved(): void;
  presence(agent: number, text: string): void;
  connection(reason: string): void;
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
  const link = new Link(doc, (bytes) => socket?.send(bytes), events);

  const enter = () => {
    if (socket) return;
    clearTimeout(timer);
    const url = new URL(`esitle/${room}`, location.href);
    url.protocol = url.protocol.replace('http', 'ws');
    url.hash = '';
    const current = new WebSocket(url);
    socket = current;
    current.binaryType = 'arraybuffer';
    current.onopen = () => {
      link.open();
      events.connection('');
    };
    current.onmessage = ({ data }) => {
      wait = RETRY_MS;
      link.receive(new Uint8Array(data as ArrayBuffer));
    };
    current.onclose = ({ reason }) => {
      if (socket !== current) return;
      socket = null;
      link.close();
      events.connection(reason);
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
      if (socket?.readyState === WebSocket.OPEN) return link.saved ? 'Kaydedildi' : 'Kaydediliyor';
      const kept = local ? 'yazdıkların bu tarayıcıda duruyor' : 'bu sayfayı kapatma';
      return `Bağlantı yok${trouble && ` (${trouble})`}, ${kept}`;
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
    describe: (_, local) => (local ? 'Bu tarayıcıda duruyor' : 'Tarayıcı saklamaya izin vermiyor, sayfayı kapatma'),
  };
}
