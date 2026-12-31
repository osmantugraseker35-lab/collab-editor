import type { Doc, Step } from './doc.ts';

interface Move {
  readonly agent: number;
  readonly from: number;
  readonly to: number;
  readonly length: number;
}

interface Range {
  readonly agent: number;
  readonly seq: number;
  readonly length: number;
}

/**
 * Yalnızca bu kopyada yapılanları geri alır, başkalarının yazdıklarına dokunmaz.
 *
 * Silme geri alınınca metin yeni kimliklerle yazılır. Daha eski kayıtlar silinen kimlikleri gösterdiği için
 * hangi karakterin nereye taşındığı saklanır.
 */
export class History {
  readonly #doc: Doc;
  readonly #mergeMs: number;
  #undo: Step[][] = [];
  #redo: Step[][] = [];
  #moves: Move[] = [];
  #last = -Infinity;
  #reverted: Step[] = [];

  /** `mergeMs` içinde art arda yapılan değişiklikler tek adım sayılır. */
  constructor(doc: Doc, mergeMs = 500) {
    this.#doc = doc;
    this.#mergeMs = mergeMs;
    doc.subscribe(({ origin, steps }) => {
      if (origin === 'history') this.#reverted = steps;
      if (origin !== 'local') return;
      const now = performance.now();
      const group = this.#undo.at(-1);
      if (group && now - this.#last < this.#mergeMs) append(group, steps);
      else this.#undo.push(append([], steps));
      this.#last = now;
      this.#redo = [];
    });
  }

  /** Sıradaki değişiklik yeni bir adım başlatsın. */
  separate(): void {
    this.#last = -Infinity;
  }

  undo(): boolean {
    return this.#move(this.#undo, this.#redo);
  }

  redo(): boolean {
    return this.#move(this.#redo, this.#undo);
  }

  #move(from: Step[][], to: Step[][]): boolean {
    this.separate();
    for (let group = from.pop(); group; group = from.pop()) {
      const reverted = this.#revert(group);
      // Başkası zaten silmişse adımın görünür bir etkisi olmaz, bir öncekine geçilir.
      if (reverted.length === 0) continue;
      to.push(reverted);
      return true;
    }
    return false;
  }

  #revert(steps: Step[]): Step[] {
    const doc = this.#doc;
    this.#reverted = [];
    doc.transact('history', () => {
      for (const step of steps.toReversed()) {
        const agent = step.kind === 'insert' ? doc.agent : step.agent;
        for (const range of this.#current({ agent, seq: step.seq, length: step.length })) {
          if (step.kind === 'insert') {
            doc.deleteIds(range.agent, range.seq, range.length);
          } else {
            const moved = doc.rewriteIds(range.agent, range.seq, range.length);
            this.#moves.push(...moved.map((move) => ({ agent: range.agent, ...move })));
          }
        }
      }
    });
    return this.#reverted;
  }

  /** Karakterlerin şimdiki kimlikleri. */
  #current(range: Range): Range[] {
    const move = this.#moves.find(
      ({ agent, from, length }) => agent === range.agent && from < range.seq + range.length && range.seq < from + length,
    );
    if (!move) return [range];
    const start = Math.max(range.seq, move.from);
    const end = Math.min(range.seq + range.length, move.from + move.length);
    const parts: Range[] = [];
    if (range.seq < start) parts.push(...this.#current({ ...range, length: start - range.seq }));
    parts.push(...this.#current({ agent: this.#doc.agent, seq: move.to + start - move.from, length: end - start }));
    if (end < range.seq + range.length) {
      parts.push(...this.#current({ ...range, seq: end, length: range.seq + range.length - end }));
    }
    return parts;
  }
}

/** Adımları gruba ekler, art arda yazılan harfleri tek adımda toplar. */
function append(group: Step[], steps: readonly Step[]): Step[] {
  for (const step of steps) {
    const last = group.at(-1);
    if (last?.kind === 'insert' && step.kind === 'insert' && last.seq + last.length === step.seq) {
      group[group.length - 1] = { ...last, length: last.length + step.length };
    } else {
      group.push(step);
    }
  }
  return group;
}
