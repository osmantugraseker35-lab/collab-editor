const uiEnglish = typeof document !== 'undefined' && document.documentElement.lang === 'en';
import { Doc, type Anchor } from '../crdt/doc.ts';
import { Room } from '../sync/room.ts';
import { h, ink } from './dom.ts';
import { openEditor, type Person } from './editor.ts';
import { FakeNetwork, type FakeCable } from './network.ts';
import { accountDocuments, accountName } from './account.ts';
import { documents, forget } from './storage.ts';
import { EXE } from './exe.ts';

const PEOPLE = ['Ayşe', 'Berk', 'Ceren'];
const START = (uiEnglish ? "Meeting notes: meet in the hall." : 'Toplantı notu: salonda buluşuyoruz.');
/** İç yapı listesinde en çok bu kadar parça gösterilir. */
const SPAN_LIMIT = 300;

interface Desk {
  readonly name: string;
  readonly doc: Doc;
  readonly cable: FakeCable;
  readonly people: Map<number, Person>;
  readonly editor: ReturnType<typeof openEditor>;
  readonly toggle: HTMLButtonElement;
  readonly element: HTMLElement;
}

/** Üç kopyanın aynı sayfada, ayarlanabilir bir ağ üzerinden eşitlendiği deney. */
export function openLab(main: HTMLElement): () => void {
  document.title = (document.documentElement.lang === "en" ? "Collab Editor" : 'beraber');
  if (EXE) {
    // Masaüstünde ana sayfa yalnızca belgelerdir, deney sitede durur.
    const list = documents();
    main.replaceChildren(h('section', {},
      h('h2', {}, (document.documentElement.lang === "en" ? "Documents" : 'Belgeler')),
      list.length > 0
        ? h('ul', { class: 'documents' }, ...list.map(({ room, title }) => entry(room, title || (document.documentElement.lang === "en" ? "Untitled document" : 'Boş belge'))))
        : h('p', {}, (document.documentElement.lang === "en" ? "Choose New document to start writing or Join to enter an invitation code." : '"Yeni belge" ile yazmaya başla, ya da sana verilen kodla "Katıl".'))));
    return () => {};
  }
  let closed = false;
  let frame = 0;
  const refresh = () => {
    frame ||= requestAnimationFrame(() => {
      frame = 0;
      if (!closed) show();
    });
  };
  const room = new Room();
  const network = new FakeNetwork(room, refresh);
  network.latency = 150;
  // Renkler ayrı düşsün diye kimlikler elle verilir. Ortak metni dördüncü bir yazar yazmıştır.
  const seed = new Doc(3);
  seed.insert(0, START);
  const base = seed.encode()!;
  room.doc.apply(base);

  const desks = PEOPLE.map((name, i) => openDesk(name, i));
  const status = h('p', { class: 'status', role: 'status' });
  const latency = h('input', { type: 'range', min: 0, max: 2000, step: 50, value: network.latency, oninput: () => {
    network.latency = latency.valueAsNumber;
    delay.textContent = `${network.latency} ms`;
  } });
  const delay = h('output', {}, `${network.latency} ms`);
  const play = h('button', { type: 'button', class: 'primary', onclick: () => void demonstrate() }, (document.documentElement.lang === "en" ? "Play demo" : 'Örneği oynat'));
  const owner = h('select', { onchange: refresh }, ...PEOPLE.map((name, i) => h('option', { value: i }, name)));
  const inside = h('p', { class: 'inside' });
  const recent = documents();
  const mine = h('section', { hidden: true });
  void accountDocuments().then((list) => {
    if (list.length === 0) return;
    mine.append(h('h2', {}, (document.documentElement.lang === "en" ? "Your account documents" : 'Hesabındaki belgeler')), h('ul', { class: 'documents' }, ...list.map(({ room, title, owner, access }) =>
      h('li', {}, h('a', { href: `#/${room}` }, title || (document.documentElement.lang === "en" ? "Untitled document" : 'Boş belge')), h('span', {}, owner === accountName() ? '' : `${owner}, ${access === 'write' ? (uiEnglish ? "can edit" : 'yazabilirsin') : (uiEnglish ? "can view" : 'okuyabilirsin')}`)))));
    mine.hidden = false;
  });

  main.replaceChildren(
    mine,
    recent.length > 0 && h('section', {},
      h('h2', {}, (document.documentElement.lang === "en" ? "Documents in this browser" : 'Bu tarayıcıdaki belgeler')),
      h('ul', { class: 'documents' }, ...recent.map(({ room, title }) => entry(room, title || (document.documentElement.lang === "en" ? "Untitled document" : 'Boş belge')))),
    ) || '',
    h('section', { class: 'intro' },
      h('h1', {}, (document.documentElement.lang === "en" ? "Three writers, one document, interrupted connections" : 'Üç kişi, tek metin, kopuk bağlantı')),
      h('p', {}, (uiEnglish ? "Type in all three boxes. Disconnect one writer, keep typing, then reconnect. The three copies will match without losing any edits." : 'Üç kutuya da yaz. Birinin bağlantısını kes, yazmaya devam et, sonra geri bağla: kimsenin yazdığı kaybolmaz ve üç metin yine aynı olur.')),
      h('div', { class: 'controls' }, play, h('label', {}, (uiEnglish ? "Latency " : 'Gecikme '), latency, delay)),
    ),
    h('div', { class: 'desks' }, ...desks.map((desk) => desk.element)),
    status,
    h('section', {},
      h('h2', {}, (document.documentElement.lang === "en" ? "Inside the document" : 'Belgenin içi')),
      h('p', {}, (uiEnglish ? "Each character has a permanent ID. Its color identifies the writer. Deleted characters keep their position so edits made offline can still be placed correctly." : 'Her harfin değişmeyen bir kimliği vardır, rengi yazarını gösterir. Silinen harf yerinde kalır; biri çevrimdışıyken onun yanına yazmış olabilir.')),
      h('label', {}, (document.documentElement.lang === "en" ? "View copy by " : 'Kimin kopyası '), owner),
      inside,
    ),
  );
  for (const desk of desks) desk.cable.connect();
  show();

  function entry(room: string, title: string): HTMLElement {
    const remove = h('button', { type: 'button', 'aria-label': (uiEnglish ? `Delete ${title}` : `${title}: sil`), onclick: () => {
      if (remove.textContent === (uiEnglish ? "Delete" : 'Sil')) {
        remove.textContent = (uiEnglish ? "Confirm deletion" : 'Silinsin mi?');
        return;
      }
      void forget(room);
      item.remove();
    } }, (uiEnglish ? "Delete" : 'Sil'));
    const item = h('li', {}, h('a', { href: `#/${room}` }, title), remove);
    return item;
  }

  function openDesk(name: string, i: number): Desk {
    const doc = new Doc(i);
    doc.apply(base);
    const people = new Map<number, Person>();
    const cable = network.attach(doc, {
      presence(agent, text) {
        if (text) people.set(agent, JSON.parse(text) as Person);
        else people.delete(agent);
        editor.refreshPeople();
      },
    });
    const paper = h('div', { class: 'paper' });
    const editor = openEditor({
      parent: paper,
      doc,
      label: (uiEnglish ? `${name} is typing` : `${name} yazıyor`),
      people,
      moved: (anchor: Anchor, head: Anchor) => {
        cable.link.presence = JSON.stringify({ name, anchor, head } satisfies Person);
      },
    });
    const toggle = h('button', { type: 'button', onclick: () => {
      if (cable.connected) cut(desk);
      else cable.connect();
      refresh();
    } });
    const element = h('section', { class: 'desk' }, h('div', { class: 'desk-head' }, h('h2', { class: ink(i) }, name), toggle), paper);
    doc.subscribe(refresh);
    const desk: Desk = { name, doc, cable, people, editor, toggle, element };
    return desk;
  }

  function cut(desk: Desk): void {
    desk.cable.disconnect();
    desk.people.clear();
    desk.editor.refreshPeople();
  }

  function show(): void {
    for (const { cable, toggle, element, name } of desks) {
      toggle.textContent = cable.connected ? (document.documentElement.lang === "en" ? "Disconnect" : 'Bağlantıyı kes') : (document.documentElement.lang === "en" ? "Reconnect" : 'Yeniden bağla');
      toggle.ariaLabel = `${name}: ${toggle.textContent}`;
      element.classList.toggle('offline', !cable.connected);
    }
    const offline = desks.filter(({ cable }) => !cable.connected).map(({ name }) => name);
    const same = new Set(desks.map(({ doc }) => doc.toString())).size === 1;
    const text = same
      ? (document.documentElement.lang === "en" ? "All three copies match." : 'Üç metin aynı.')
      : offline.length > 0
        ? (uiEnglish ? `Copies differ. Offline writers: ${offline.join(", ")}.` : `Metinler farklı, bağlantısı kopuk: ${offline.join(', ')}.`)
        : (document.documentElement.lang === "en" ? "Copies differ. Changes are in transit." : 'Metinler farklı, değişiklikler yolda.');
    if (status.textContent !== text) status.textContent = text;
    status.classList.toggle('same', same);

    const spans = [...desks[Number(owner.value)].doc.spans()];
    inside.replaceChildren(
      ...spans.slice(0, SPAN_LIMIT).map(({ agent, seq, text, deleted }) => {
        const author = PEOPLE[agent] ?? (document.documentElement.lang === "en" ? "Initial text" : 'Başlangıç metni');
        const title = (uiEnglish ? `${author}, ${seq}–${seq + text.length - 1}${deleted ? ", deleted" : ""}` : `${author}, ${seq}–${seq + text.length - 1}${deleted ? ', silinmiş' : ''}`);
        return h(deleted ? 'del' : 'span', { class: ink(agent), title }, text);
      }),
      spans.length > SPAN_LIMIT ? (uiEnglish ? ` … and ${spans.length - SPAN_LIMIT} more segments` : ` … ve ${spans.length - SPAN_LIMIT} parça daha`) : '',
    );
  }

  /** Bağlantıları keser, üçüne aynı yere yazdırır, geri bağlar. */
  async function demonstrate(): Promise<void> {
    play.disabled = true;
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    for (const desk of desks) cut(desk);
    refresh();
    await pause(500);
    const lines = [(uiEnglish ? "tomorrow at 10 " : 'yarın saat 10’da '), (uiEnglish ? "in the new office " : 'yeni ofiste '), (uiEnglish ? "with the presentation " : 'sunumla birlikte ')];
    // Yeri metnin içinden bulunur, kullanıcı arada yazmış olabilir.
    const starts = desks.map(({ doc }) => {
      const at = doc.toString().indexOf(': ');
      return at < 0 ? doc.length : at + 2;
    });
    for (let i = 0; i < Math.max(...lines.map((line) => line.length)) && !closed; i++) {
      for (const [d, { doc, editor }] of desks.entries()) {
        const insert = lines[d][i];
        const from = Math.min(starts[d] + i, doc.length);
        if (insert) editor.view.dispatch({ changes: { from, insert }, selection: { anchor: from + 1 } });
      }
      await pause(70);
    }
    await pause(900);
    if (closed) return;
    for (const desk of desks) desk.cable.connect();
    refresh();
    play.disabled = false;
  }

  return () => {
    closed = true;
    for (const { cable, editor } of desks) {
      cable.disconnect();
      cable.link.dispose();
      editor.destroy();
    }
  };
}
