const uiEnglish = typeof document !== 'undefined' && document.documentElement.lang === 'en';
import type { Doc } from '../crdt/doc.ts';
import { h } from './dom.ts';

const PREFIX = 'beraber-surum:';
const LIMIT = 40;
const EVERY_MS = 5 * 60_000;

export interface Version {
  readonly time: number;
  readonly text: string;
  /** Elle kaydedilen sürüm, yer açılırken en son silinir. */
  readonly kept: boolean;
}

/** Yeni sürümü başa koyar. Metin değişmemişse yeni sürüm açılmaz, yalnızca elle kaydedildiği işlenir. */
export function added(list: readonly Version[], version: Version, limit = LIMIT): Version[] {
  const [last, ...older] = list;
  if (last?.text === version.text) return [{ ...last, kept: last.kept || version.kept }, ...older];
  const result = [version, ...list];
  while (result.length > limit) {
    const at = result.findLastIndex(({ kept }) => !kept);
    result.splice(at > 0 ? at : result.length - 1, 1);
  }
  return result;
}

export function countWords(text: string): number {
  return text.match(/[\p{L}\p{N}]+(?:['’\-.][\p{L}\p{N}]+)*/gu)?.length ?? 0;
}

export function dropVersions(room: string): void {
  localStorage.removeItem(PREFIX + room);
}

/** Belgenin bu tarayıcıdaki eski hâlleri. */
export class Versions {
  readonly #key: string;
  readonly #doc: Doc;
  readonly #timer: ReturnType<typeof setInterval>;

  constructor(room: string, doc: Doc) {
    this.#key = PREFIX + room;
    this.#doc = doc;
    this.keep();
    this.#timer = setInterval(() => this.keep(), EVERY_MS);
  }

  get list(): Version[] {
    try {
      return JSON.parse(localStorage.getItem(this.#key) ?? '[]') as Version[];
    } catch {
      return [];
    }
  }

  /** Şimdiki hâli saklar. Yer yoksa eskilerden vazgeçer. */
  keep(kept = false): boolean {
    const text = this.#doc.toString();
    if (!text.trim()) return false;
    for (let limit = LIMIT; limit > 0; limit = limit >> 1) {
      try {
        localStorage.setItem(this.#key, JSON.stringify(added(this.list, { time: Date.now(), text, kept }, limit).slice(0, limit)));
        return true;
      } catch {
        // Depolama dolu ya da kapalı.
      }
    }
    return false;
  }

  /** Eski hâlleri siler, şimdiki metin kalır. */
  clear(): void {
    localStorage.removeItem(this.#key);
    this.keep();
  }

  close(): void {
    clearInterval(this.#timer);
    this.keep();
  }
}

const when = (time: number) =>
  new Date(time).toLocaleString(uiEnglish ? 'en' : 'tr', { dateStyle: 'medium', timeStyle: 'short', ...(uiEnglish ? {} : { timeZone: 'Europe/Istanbul' }) });

/** Eski hâlleri gösterir, seçilene dönülmek istenirse `restore` çağrılır. */
export function openVersions(versions: Versions, restore: ((text: string) => void) | null): void {
  versions.keep();
  const list = versions.list;
  const preview = h('pre', { tabindex: 0, 'aria-label': (uiEnglish ? "Selected version" : 'Seçilen sürüm') });
  const back = h('button', { type: 'button', class: 'primary', onclick: () => {
    dialog.close();
    restore!(list[Number(choice.value)].text);
  } }, (uiEnglish ? "Restore this version" : 'Bu hâle dön'));
  const choice = h('select', { size: Math.min(8, Math.max(2, list.length)), 'aria-label': (uiEnglish ? "Versions" : 'Sürümler'), onchange: show }, ...list.map(({ time, text, kept }, i) =>
    h('option', { value: i }, (uiEnglish ? `${i === 0 ? "Current version" : when(time)}, ${countWords(text)} ${countWords(text) === 1 ? "word" : "words"}${kept ? ", saved manually" : ""}` : `${i === 0 ? 'Şimdiki hâli' : when(time)}, ${countWords(text)} sözcük${kept ? ', elle kaydedildi' : ''}`))));
  const dialog = h('dialog', { onclose: () => dialog.remove() },
    h('h2', {}, (uiEnglish ? "History" : 'Geçmiş')),
    list.length > 0
      ? h('p', {}, (uiEnglish ? "Select a version to preview it below. Press Ctrl+Z to undo a restore." : 'Birini seç, altta görünür. Döndükten sonra Ctrl+Z ile vazgeçebilirsin.'))
      : h('p', {}, (uiEnglish ? "This document is empty. Previous versions will appear here as you type." : 'Belge boş. Yazdıkça eski hâlleri burada birikir.')),
    list.length > 0 && choice,
    list.length > 0 && preview,
    h('div', { class: 'actions' },
      list.length > 0 && restore !== null && back,
      list.length > 1 && h('button', { type: 'button', onclick: () => {
        versions.clear();
        dialog.close();
      } }, (uiEnglish ? "Clear history" : 'Geçmişi sil')),
      h('button', { type: 'button', onclick: () => dialog.close() }, (uiEnglish ? "Close" : 'Kapat'))),
  );
  function show(): void {
    preview.textContent = list[Number(choice.value)].text;
    back.disabled = choice.value === '0';
  }
  document.body.append(dialog);
  dialog.showModal();
  if (list.length > 0) {
    choice.value = '0';
    show();
  }
}
