import { defaultKeymap } from '@codemirror/commands';
import { Annotation, Compartment, EditorState, StateEffect, type Extension, type Range } from '@codemirror/state';
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  drawSelection,
  keymap,
  placeholder,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view';
import { t } from './i18n.ts';
import type { Anchor, Change, Doc } from '../crdt/doc.ts';
import { History } from '../crdt/history.ts';
import { ink } from './dom.ts';
import { countWords } from './versions.ts';

export interface Person {
  readonly name: string;
  readonly head: Anchor;
  readonly anchor: Anchor;
}

export interface EditorOptions {
  readonly parent: HTMLElement;
  readonly doc: Doc;
  readonly label: string;
  readonly people: ReadonlyMap<number, Person>;
  /** İmleç oynadıkça yeni yeriyle çağrılır. */
  moved(anchor: Anchor, head: Anchor): void;
}

/** Belgeden gelen değişiklik düzenleyiciye işlenirken yeniden belgeye yazılmasın. */
const fromDoc = Annotation.define<true>();
const peopleChanged = StateEffect.define<null>();

/** Bundan uzun değişiklik listesi tek tek değil, metnin farkı alınarak işlenir. */
const EDIT_LIMIT = 200;

class Editor {
  readonly view: EditorView;
  readonly history: History;
  readonly #doc: Doc;
  readonly #unsubscribe: () => void;
  readonly #lock = new Compartment();
  #typing = false;
  /** Belgedeki sözcük sayısı. Her değişiklikte yalnızca değişen satırlar yeniden sayılır. */
  words: number;

  constructor(options: EditorOptions) {
    const { doc } = options;
    this.#doc = doc;
    this.history = new History(doc);
    const move = (work: () => boolean) => () => {
      if (!this.view.state.readOnly) work.call(this.history);
      return true;
    };
    const undo = move(this.history.undo);
    const redo = move(this.history.redo);
    const extensions: Extension[] = [
      // Belgedeki satır sonu tek karakter kalmalı, yoksa konumlar kayar.
      EditorState.lineSeparator.of('\n'),
      EditorView.lineWrapping,
      EditorView.contentAttributes.of({ 'aria-label': options.label, spellcheck: 'false' }),
      drawSelection(),
      placeholder(t('startWriting')),
      keymap.of([
        { key: 'Mod-z', run: undo, preventDefault: true },
        { key: 'Mod-y', run: redo, preventDefault: true },
        { key: 'Mod-Shift-z', run: redo, preventDefault: true },
        ...defaultKeymap,
      ]),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) this.words += wordChange(update);
        if (update.docChanged) this.#type(update);
        else if (update.selectionSet) this.history.separate();
        if (update.docChanged || update.selectionSet || update.focusChanged) {
          const { anchor, head } = update.state.selection.main;
          options.moved(doc.anchor(anchor), doc.anchor(head));
        }
      }),
      cursors(doc, options.people),
      this.#lock.of(EditorState.readOnly.of(false)),
    ];
    const text = doc.toString();
    this.words = countWords(text);
    this.view = new EditorView({ parent: options.parent, state: EditorState.create({ doc: text, extensions }) });
    this.#unsubscribe = doc.subscribe((change) => {
      if (!this.#typing) this.#show(change);
    });
  }

  refreshPeople(): void {
    this.view.dispatch({ effects: peopleChanged.of(null) });
  }

  set readOnly(value: boolean) {
    if (value !== this.view.state.readOnly) this.view.dispatch({ effects: this.#lock.reconfigure(EditorState.readOnly.of(value)) });
  }

  destroy(): void {
    this.#unsubscribe();
    this.view.destroy();
  }

  /** Düzenleyicide yapılanı belgeye yazar. */
  #type(update: ViewUpdate): void {
    if (update.transactions.some((transaction) => transaction.annotation(fromDoc))) return;
    this.#typing = true;
    try {
      this.#doc.transact('local', () => {
        update.changes.iterChanges((fromA, toA, fromB, _, inserted) => {
          this.#doc.delete(fromB, toA - fromA);
          this.#doc.insert(fromB, inserted.sliceString(0, undefined, '\n'));
        });
      });
    } finally {
      this.#typing = false;
    }
  }

  /** Belgedeki değişikliği düzenleyicide gösterir. */
  #show({ edits, origin }: Change): void {
    const annotations = fromDoc.of(true);
    if (edits.length > EDIT_LIMIT) {
      this.view.dispatch({ changes: difference(this.view.state.doc.toString(), this.#doc.toString()), annotations });
      return;
    }
    const last = edits.at(-1)!;
    this.view.dispatch(
      ...edits.map(({ at, remove, insert }) => ({
        changes: { from: at, to: at + remove, insert },
        annotations,
        sequential: true,
      })),
      ...(origin === 'history'
        ? [{ selection: { anchor: last.at + last.insert.length }, scrollIntoView: true, annotations, sequential: true }]
        : []),
    );
  }
}

/** Sözcük satır sonunu aşmaz, değişikliklerin düştüğü satırların dışındaki sayı aynı kalır. */
function wordChange({ changes, startState, state }: ViewUpdate): number {
  let [fromA, toA, fromB, toB] = [Infinity, 0, Infinity, 0];
  changes.iterChangedRanges((a, b, c, d) => {
    [fromA, toA, fromB, toB] = [Math.min(fromA, a), Math.max(toA, b), Math.min(fromB, c), Math.max(toB, d)];
  });
  const count = ({ doc }: EditorState, from: number, to: number) => countWords(doc.sliceString(doc.lineAt(from).from, doc.lineAt(to).to));
  return count(state, fromB, toB) - count(startState, fromA, toA);
}

export function openEditor(options: EditorOptions): Editor {
  return new Editor(options);
}

/** Baştan ve sondan ortak kısmı atıp aradakini değiştirir. */
export function difference(before: string, after: string): { from: number; to: number; insert: string } {
  const limit = Math.min(before.length, after.length);
  let from = 0;
  while (from < limit && before[from] === after[from]) from++;
  let end = 0;
  while (end < limit - from && before.at(-1 - end) === after.at(-1 - end)) end++;
  // Emoji gibi iki birimlik karakterlerin ortasından bölünmez.
  if (from > 0 && /[\ud800-\udbff]/.test(before[from - 1])) from--;
  if (end > 0 && /[\udc00-\udfff]/.test(before[before.length - end])) end--;
  return { from, to: before.length - end, insert: after.slice(from, after.length - end) };
}

class Caret extends WidgetType {
  readonly #agent: number;
  readonly #name: string;
  readonly #at: number;

  constructor(agent: number, name: string, at: number) {
    super();
    this.#agent = agent;
    this.#name = name;
    this.#at = at;
  }

  // Yer de karşılaştırılır: imleç oynayınca öğe yenilenir ve ad kısa süre yeniden görünür.
  override eq(other: Caret): boolean {
    return other.#agent === this.#agent && other.#name === this.#name && other.#at === this.#at;
  }

  override toDOM(): HTMLElement {
    const caret = document.createElement('span');
    caret.className = `caret ${ink(this.#agent)}`;
    caret.ariaHidden = 'true';
    const name = document.createElement('span');
    name.textContent = this.#name;
    caret.append('\u2060', name, '\u2060');
    return caret;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

/** Diğerlerinin imleçleri ve seçimleri. */
function cursors(doc: Doc, people: ReadonlyMap<number, Person>): Extension {
  const draw = (): DecorationSet => {
    const ranges: Range<Decoration>[] = [];
    for (const [agent, { name, anchor, head }] of people) {
      const [from, to] = [doc.locate(anchor), doc.locate(head)];
      if (to === null) continue;
      if (from !== null && from !== to) {
        ranges.push(Decoration.mark({ class: `selected ${ink(agent)}` }).range(Math.min(from, to), Math.max(from, to)));
      }
      ranges.push(Decoration.widget({ widget: new Caret(agent, name, to), side: 1 }).range(to));
    }
    return Decoration.set(ranges, true);
  };
  return ViewPlugin.fromClass(
    class {
      decorations = draw();

      update(update: ViewUpdate): void {
        // Yazılan harf belgeye bu güncellemeden sonra işlenir; o ana kadar eski çizim kaydırılır.
        this.decorations = this.decorations.map(update.changes);
        const refresh = update.transactions.some((t) => t.annotation(fromDoc) || t.effects.some((e) => e.is(peopleChanged)));
        if (refresh && update.state.doc.length === doc.length) this.decorations = draw();
      }
    },
    { decorations: (plugin) => plugin.decorations },
  );
}
