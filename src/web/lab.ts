import { Doc, type Anchor } from '../crdt/doc.ts';
import { Room } from '../sync/room.ts';
import { h, ink } from './dom.ts';
import { openEditor, type Person } from './editor.ts';
import { FakeNetwork, type FakeCable } from './network.ts';
import { t } from './i18n.ts';
import { accountDocuments, accountName } from './account.ts';
import { documents, forget } from './storage.ts';
import { EXE } from './exe.ts';
import { keepLab, SEED_AGENT, takeLab } from './labstate.ts';

const PEOPLE = ['Ayşe', 'Berk', 'Ceren'];
const START = t('labStart');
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
  document.title = t('brand');
  if (EXE) {
    // Masaüstünde ana sayfa yalnızca belgelerdir, deney sitede durur.
    const list = documents();
    main.replaceChildren(h('section', {},
      h('h2', {}, t('documents')),
      list.length > 0
        ? h('ul', { class: 'documents' }, ...list.map(({ room, title }) => entry(room, title || t('emptyDocument'))))
        : h('p', {}, t('startHint'))));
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
  // Dil değiştirilip sayfa yeniden yüklendiyse kaldığı yerden sürer.
  const kept = takeLab();
  network.latency = kept?.latency ?? 150;
  // Renkler ayrı düşsün diye kimlikler elle verilir. Ortak metni dördüncü bir yazar yazmıştır.
  const seed = new Doc(SEED_AGENT);
  seed.insert(0, START);
  const base = seed.encode()!;
  room.doc.apply(kept?.docs?.[0] ?? base);

  const desks = PEOPLE.map((name, i) => openDesk(name, i));
  const status = h('p', { class: 'status', role: 'status' });
  const latency = h('input', { type: 'range', min: 0, max: 2000, step: 50, value: network.latency, oninput: () => {
    network.latency = latency.valueAsNumber;
    delay.textContent = `${network.latency} ms`;
  } });
  const delay = h('output', {}, `${network.latency} ms`);
  const play = h('button', { type: 'button', class: 'primary', onclick: () => void demonstrate() }, t('playExample'));
  const owner = h('select', { onchange: refresh }, ...PEOPLE.map((name, i) => h('option', { value: i }, name)));
  const inside = h('p', { class: 'inside' });
  const recent = documents();
  const mine = h('section', { hidden: true });
  void accountDocuments().then((list) => {
    if (list.length === 0) return;
    mine.append(h('h2', {}, t('accountDocuments')), h('ul', { class: 'documents' }, ...list.map(({ room, title, owner, access }) =>
      h('li', {}, h('a', { href: `#/${room}` }, title || t('emptyDocument')), h('span', {}, owner === accountName() ? '' : t(access === 'write' ? 'youWrite' : 'youRead', { owner }))))));
    mine.hidden = false;
  });

  main.replaceChildren(
    mine,
    recent.length > 0 && h('section', {},
      h('h2', {}, t('browserDocuments')),
      h('ul', { class: 'documents' }, ...recent.map(({ room, title }) => entry(room, title || t('emptyDocument')))),
    ) || '',
    h('section', { class: 'intro' },
      h('h1', {}, t('labTitle')),
      h('p', {}, t('labIntro')),
      h('div', { class: 'controls' }, play, h('label', {}, t('latency'), latency, delay)),
    ),
    h('div', { class: 'desks' }, ...desks.map((desk) => desk.element)),
    status,
    h('section', {},
      h('h2', {}, t('inside')),
      h('p', {}, t('insideText')),
      h('label', {}, t('whoseCopy'), owner),
      inside,
    ),
  );
  if (kept) owner.value = String(kept.owner);
  desks.forEach((desk, i) => {
    if (kept?.connected[i] ?? true) desk.cable.connect();
  });
  show();
  const keep = () => keepLab([room.doc, ...desks.map(({ doc }) => doc)], {
    connected: desks.map(({ cable }) => cable.connected),
    latency: network.latency,
    owner: Number(owner.value),
  });
  addEventListener('dil', keep);

  function entry(room: string, title: string): HTMLElement {
    const remove = h('button', { type: 'button', 'aria-label': t('deleteEntry', { title }), onclick: () => {
      if (remove.textContent === t('delete')) {
        remove.textContent = t('confirmDelete');
        return;
      }
      void forget(room);
      item.remove();
    } }, t('delete'));
    const item = h('li', {}, h('a', { href: `#/${room}` }, title), remove);
    return item;
  }

  function openDesk(name: string, i: number): Desk {
    const doc = new Doc(i);
    if (kept?.docs) doc.restore(kept.docs[i + 1]);
    else doc.apply(base);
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
      label: t('writing', { name }),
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
      toggle.textContent = cable.connected ? t('cut') : t('reconnect');
      toggle.ariaLabel = `${name}: ${toggle.textContent}`;
      element.classList.toggle('offline', !cable.connected);
    }
    const offline = desks.filter(({ cable }) => !cable.connected).map(({ name }) => name);
    const same = new Set(desks.map(({ doc }) => doc.toString())).size === 1;
    const text = same
      ? t('same')
      : offline.length > 0
        ? t('differentOffline', { names: offline.join(', ') })
        : t('differentPending');
    if (status.textContent !== text) status.textContent = text;
    status.classList.toggle('same', same);

    const spans = [...desks[Number(owner.value)].doc.spans()];
    inside.replaceChildren(
      ...spans.slice(0, SPAN_LIMIT).map(({ agent, seq, text, deleted }) => {
        const author = PEOPLE[agent] ?? t('seedAuthor');
        const title = `${author}, ${seq}–${seq + text.length - 1}${deleted ? t('erased') : ''}`;
        return h(deleted ? 'del' : 'span', { class: ink(agent), title }, text);
      }),
      spans.length > SPAN_LIMIT ? t('moreSpans', { n: spans.length - SPAN_LIMIT }) : '',
    );
  }

  /** Bağlantıları keser, üçüne aynı yere yazdırır, geri bağlar. */
  async function demonstrate(): Promise<void> {
    play.disabled = true;
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    for (const desk of desks) cut(desk);
    refresh();
    await pause(500);
    const lines = [t('labFirst'), t('labSecond'), t('labThird')];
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
    removeEventListener('dil', keep);
    for (const { cable, editor } of desks) {
      cable.disconnect();
      cable.link.dispose();
      editor.destroy();
    }
  };
}
