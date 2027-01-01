import { FormatError } from './bytes.ts';
import { Sequence } from './sequence.ts';
import { Deletion, NONE, Span, type Entry } from './span.ts';
import { decodeOps, encodeOps, type Id, type InsertOp, type Op, type Vector } from './update.ts';

/** Görünen metinde bir değişiklik. Listedekiler sırayla uygulanır, her konum bir öncekinin sonucuna göredir. */
export interface Edit {
  readonly at: number;
  readonly remove: number;
  readonly insert: string;
}

/** Bu kopyada yapılan işlemin kaydı, geri almak için. */
export type Step =
  | { readonly kind: 'insert'; readonly seq: number; readonly length: number }
  | { readonly kind: 'delete'; readonly agent: number; readonly seq: number; readonly length: number };

export interface Change {
  readonly origin: 'local' | 'remote' | 'history';
  readonly edits: Edit[];
  readonly steps: Step[];
}

/** Metindeki bir yer. Solundaki karakterin kimliğiyle saklanır, metin değişse de yerini korur. */
export type Anchor = Id | null;

interface Queue {
  ops: Op[];
  head: number;
}

const OWN = 0;

/** Çakışma olasılığı ihmal edilebilsin diye 48 bit. Her açılışta yeni bir kimlik alınır. */
function randomAgent(): number {
  const [high, low] = crypto.getRandomValues(new Uint32Array(2));
  return (high & 0xffff) * 2 ** 32 + low;
}

/** İşlemin uygulanabilmesi için gelmiş olması gereken karakterler. */
function dependencies(op: Op): Id[] {
  if (op.kind === 'insert') return [op.left, op.right].filter((id) => id !== null);
  return [op.step === 1 ? { ...op.target, seq: op.target.seq + op.length - 1 } : op.target];
}

/** Uzun eklemeyi en çok `units` birimlik parçalara ayırır. */
function cut(op: Op, units: number): Op[] {
  if (op.kind !== 'insert' || op.text.length <= units) return [op];
  const pieces: Op[] = [];
  for (let at = 0, end = 0; at < op.text.length; at = end) {
    end = Math.min(op.text.length, at + units);
    if (splitsPair(op.text, end)) end++;
    const left = at === 0 ? op.left : { agent: op.agent, seq: op.seq + at - 1 };
    pieces.push({ ...op, seq: op.seq + at, text: op.text.slice(at, end), left });
  }
  return pieces;
}

function splitsPair(text: string, offset: number): boolean {
  return offset > 0 && offset < text.length && text.codePointAt(offset - 1)! > 0xffff;
}

/**
 * Birden çok kopyada aynı anda düzenlenebilen metin.
 *
 * Kopyalar aynı işlemleri hangi sırayla alırsa alsın aynı metne varır. Ekleme sırasını YATA'nın
 * Fugue'a denk olan değiştirilmiş hâli belirler; aynı yere aynı anda yazılan iki cümle iç içe geçmez.
 */
export class Doc {
  readonly agent: number;
  /** Açıkken silinen metin tutulmaz, yalnızca yeri kalır. Metni atılan silme geri alınamaz. */
  forget = false;
  #forgotten = 0;
  readonly #sequence = new Sequence();
  // Yazarlar içeride küçük dizinlerle tutulur, 0 bu kopyadır.
  readonly #names: number[];
  readonly #indexes: Map<number, number>;
  readonly #logs: Entry[][] = [[]];
  readonly #next: number[] = [0];
  /** Bağlı olduğu işlem henüz gelmemiş olanlar. */
  readonly #queues = new Map<number, Queue>();
  readonly #blocked = new Map<number, Set<number>>();
  readonly #listeners = new Set<(change: Change) => void>();
  #open: Change | null = null;

  constructor(agent = randomAgent()) {
    this.agent = agent;
    this.#names = [agent];
    this.#indexes = new Map([[agent, OWN]]);
  }

  get length(): number {
    return this.#sequence.visible;
  }

  /** Bu belgede metni atılan karakter sayısı. Arttıysa belgenin eski kayıtlarında silinmiş metin vardır. */
  get forgotten(): number {
    return this.#forgotten;
  }

  toString(): string {
    return [...this.pieces()].join('');
  }

  /** Görünen metin sırayla, parça parça. Yalnızca başı gereken bütün metni birleştirmesin. */
  *pieces(): Generator<string> {
    for (const span of this.#sequence) if (!span.deleted) yield span.text;
  }

  subscribe(listener: (change: Change) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** İçindeki değişikliklerin hepsi dinleyicilere tek seferde bildirilir. */
  transact<T>(origin: Change['origin'], work: () => T): T {
    if (this.#open) return work();
    const change: Change = { origin, edits: [], steps: [] };
    this.#open = change;
    try {
      return work();
    } finally {
      this.#open = null;
      if (change.edits.length > 0) for (const listener of this.#listeners) listener(change);
    }
  }

  // Yerel düzenleme

  insert(index: number, text: string): void {
    this.#checkRange(index, 0);
    text = text.toWellFormed();
    if (text === '') return;
    this.transact('local', () => {
      let left: Span | null = null;
      if (index > 0) {
        const [span, offset] = this.#sequence.at(index - 1);
        this.#splitWhole(span, offset + 1);
        left = span;
      }
      this.#place(left, index, text);
    });
  }

  delete(index: number, count: number): void {
    this.#checkRange(index, count);
    if (count === 0) return;
    this.transact('local', () => {
      const [first, offset] = this.#sequence.at(index);
      let span = this.#splitWhole(first, offset);
      // Son sınır baştan denetlenir ki hata çıkarsa silme yarım kalmasın.
      const [last, end] = this.#sequence.at(index + count - 1);
      if (splitsPair(last.text, end + 1)) throw new RangeError('konum bir karakterin ortasında');
      for (;;) {
        if (span.length > count) this.#split(span, count);
        count -= span.length;
        this.#remove(span, index);
        if (count === 0) break;
        [span] = this.#sequence.at(index);
      }
    });
  }

  #checkRange(index: number, count: number): void {
    if (!Number.isInteger(index) || !Number.isInteger(count) || index < 0 || count < 0 || index + count > this.length) {
      throw new RangeError(`aralık belgenin dışında: ${index}, ${count}`);
    }
  }

  /** `left` parçasının hemen ardına bu kopyanın adına yazar. */
  #place(left: Span | null, index: number, text: string): void {
    const seq = this.#next[OWN];
    const right = left ? this.#sequence.next(left) : this.#sequence.first();
    const span = new Span(
      OWN,
      seq,
      text,
      left ? left.agent : NONE,
      left ? left.end - 1 : NONE,
      right ? right.agent : NONE,
      right ? right.seq : NONE,
      false,
    );
    this.#store(left, span);
    this.#open!.steps.push({ kind: 'insert', seq, length: text.length });
    this.#open!.edits.push({ at: index, remove: 0, insert: text });
  }

  /** Parçayı sıraya ve yazarının kaydına ekler. Soldakinin devamıysa onu uzatır. */
  #store(place: Span | null, span: Span): void {
    if (place && !place.deleted && !span.deleted && place.continuesWith(span)) {
      place.text += span.text;
      place.length += span.length;
      this.#sequence.resize(place, span.length, span.length);
    } else {
      this.#sequence.insertAfter(place, span);
      this.#logs[span.agent].push(span);
    }
    this.#next[span.agent] = span.end;
  }

  /** Görünen bir parçayı bu kopyanın adına siler. */
  #remove(span: Span, index: number): void {
    const { agent, seq, length } = span;
    this.#logDeletion(OWN, agent, seq, length, 1);
    this.#open!.steps.push({ kind: 'delete', agent: this.#names[agent], seq, length });
    this.#open!.edits.push({ at: index, remove: length, insert: '' });
    this.#bury(span);
  }

  #bury(span: Span): void {
    this.#sequence.resize(span, 0, -span.length);
    span.deleted = true;
    if (this.forget) {
      span.text = '';
      this.#forgotten += span.length;
    }
    // Harf harf silmek geride harf başına bir parça bırakmasın.
    const previous = this.#sequence.previousInLeaf(span);
    const joined = previous !== null && this.#join(previous, span) ? previous : span;
    const next = this.#sequence.next(joined);
    if (next) this.#join(joined, next);
  }

  #join(span: Span, next: Span): boolean {
    if (!span.deleted || !next.deleted || span.gone !== next.gone || !span.continuesWith(next)) return false;
    if (!this.#sequence.join(span, next)) return false;
    const log = this.#logs[span.agent];
    log.splice(this.#search(log, next.seq), 1);
    return true;
  }

  #logDeletion(agent: number, targetAgent: number, targetSeq: number, length: number, step: 1 | -1): void {
    const log = this.#logs[agent];
    const last = log.at(-1);
    if (!(last instanceof Deletion && last.absorb(targetAgent, targetSeq, length, step))) {
      log.push(new Deletion(this.#next[agent], length, targetAgent, targetSeq, step));
    }
    this.#next[agent] += length;
  }

  // Parça işlemleri

  /** `seq` numaralı işlemi içeren kaydın yeri. */
  #search(log: Entry[], seq: number): number {
    let low = 0;
    let high = log.length - 1;
    if (high >= 0 && log[high].seq <= seq) return high;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (log[middle].seq <= seq) low = middle;
      else high = middle - 1;
    }
    return low;
  }

  #span(agent: number, seq: number): Span {
    const log = this.#logs[agent];
    const entry = log[this.#search(log, seq)];
    if (!(entry instanceof Span)) throw new FormatError('işlem bir karaktere değil silmeye bakıyor');
    return entry;
  }

  /** Parçayı ikiye böler, sağdaki parçayı döndürür. `offset` 0 ise parça olduğu gibi kalır. */
  #split(span: Span, offset: number): Span {
    if (offset === 0) return span;
    const { agent, seq, rightAgent, rightSeq, deleted } = span;
    const text = span.text.slice(offset);
    const length = span.length - offset;
    const rest = new Span(agent, seq + offset, text, agent, seq + offset - 1, rightAgent, rightSeq, deleted, length);
    span.text = span.text.slice(0, offset);
    span.length = offset;
    this.#sequence.resize(span, -rest.length, -rest.visible);
    this.#sequence.insertAfter(span, rest);
    const log = this.#logs[agent];
    log.splice(this.#search(log, seq) + 1, 0, rest);
    return rest;
  }

  #splitWhole(span: Span, offset: number): Span {
    if (splitsPair(span.text, offset)) throw new RangeError('konum bir karakterin ortasında');
    return offset < span.length ? this.#split(span, offset) : span;
  }

  // Eşitleme

  vector(): Vector {
    const vector: Vector = new Map();
    this.#names.forEach((name, i) => {
      if (this.#next[i] > 0) vector.set(name, this.#next[i]);
    });
    return vector;
  }

  /** `since` durumundaki bir kopyanın bilmediği işlemler, yoksa `null`. */
  encode(since: Vector = new Map()): Uint8Array<ArrayBuffer> | null {
    const sections: Op[][] = [];
    this.#names.forEach((name, agent) => {
      const from = since.get(name) ?? 0;
      if (from < this.#next[agent]) sections.push(this.#opsSince(agent, from));
    });
    return sections.length > 0 ? encodeOps(sections) : null;
  }

  #opsSince(agent: number, from: number): Op[] {
    const log = this.#logs[agent];
    const ops: Op[] = [];
    let run: Span[] = [];
    const flush = () => {
      if (run.length === 0) return;
      const [head] = run;
      const skip = Math.max(0, from - head.seq);
      const text = run.map((span) => span.text).join('');
      ops.push({
        kind: 'insert',
        agent: this.#names[agent],
        seq: head.seq + skip,
        text: text.slice(skip),
        gone: head.gone ? run.at(-1)!.end - head.seq - skip : undefined,
        left: skip > 0 ? { agent: this.#names[agent], seq: head.seq + skip - 1 } : this.#id(head.leftAgent, head.leftSeq),
        right: this.#id(head.rightAgent, head.rightSeq),
      });
      run = [];
    };
    for (let i = this.#search(log, from); i < log.length; i++) {
      const entry = log[i];
      if (entry instanceof Span) {
        // Sonradan araya yazıldığı için bölünmüş parçalar tek ekleme olarak gider.
        const last = run.at(-1);
        if (last && (last.gone !== entry.gone || !last.continuesWith(entry))) flush();
        run.push(entry);
        continue;
      }
      flush();
      const skip = Math.max(0, from - entry.seq);
      ops.push({
        kind: 'delete',
        agent: this.#names[agent],
        seq: entry.seq + skip,
        length: entry.length - skip,
        target: { agent: this.#names[entry.targetAgent], seq: entry.targetSeq + skip * entry.step },
        step: entry.step,
      });
    }
    flush();
    return ops;
  }

  #id(agent: number, seq: number): Id | null {
    return agent === NONE ? null : { agent: this.#names[agent], seq };
  }

  /** Bağlı olduğu işlemler gelmediği için bekleyen işlem sayısı. */
  get pending(): number {
    let count = 0;
    for (const queue of this.#queues.values()) count += queue.ops.length - queue.head;
    return count;
  }

  /**
   * Bekleyen işlemleri belgeden çıkarır. `needs`, yazar başına hangi sıra numarası gelince yeniden
   * denenmeye değeceğini söyler.
   */
  takePending(): { update: Uint8Array; needs: Vector } | null {
    if (this.#queues.size === 0) return null;
    const sections: Op[][] = [];
    const needs: Vector = new Map();
    const need = ({ agent, seq }: Id) => needs.set(agent, Math.min(seq, needs.get(agent) ?? seq));
    const next = (name: number) => this.#next[this.#indexes.get(name) ?? -1] ?? 0;
    for (const { ops, head } of this.#queues.values()) {
      const first = ops[head];
      if (first.seq > next(first.agent)) need({ agent: first.agent, seq: first.seq - 1 });
      for (const id of dependencies(first)) if (id.seq >= next(id.agent)) need(id);
      for (let i = head; i < ops.length; i++) sections.push([ops[i]]);
    }
    this.#queues.clear();
    this.#blocked.clear();
    return { update: encodeOps(sections), needs };
  }

  /** `encode` gibi, ama her biri yaklaşık `limit` baytı aşmayan ve sırayla uygulanabilen parçalar hâlinde. */
  *encodeChunks(since: Vector, limit: number): Generator<Uint8Array<ArrayBuffer>> {
    const have = new Map(since);
    const queues: Queue[] = [];
    this.#names.forEach((name, agent) => {
      const from = since.get(name) ?? 0;
      if (from < this.#next[agent]) queues.push({ ops: this.#opsSince(agent, from).flatMap((op) => cut(op, limit >> 2)), head: 0 });
    });
    let sections: Op[][] = [];
    let size = 0;
    const add = (op: Op) => {
      const last = sections.at(-1);
      if (last && last[0].agent === op.agent) last.push(op);
      else sections.push([op]);
      have.set(op.agent, op.seq + sizeOf(op));
      size += 24 + (op.kind === 'insert' ? op.text.length * 2 : 0);
    };
    for (let moved = true; moved; ) {
      moved = false;
      for (const queue of queues) {
        while (queue.head < queue.ops.length) {
          const op = queue.ops[queue.head];
          if (!dependencies(op).every((id) => (have.get(id.agent) ?? 0) > id.seq)) break;
          queue.head++;
          moved = true;
          add(op);
          if (size < limit) continue;
          yield encodeOps(sections);
          [sections, size] = [[], 0];
        }
      }
    }
    // Buraya kalan olmamalı; kalırsa karşı taraf bekletip tamamlar.
    for (const { ops, head } of queues) for (let i = head; i < ops.length; i++) add(ops[i]);
    if (sections.length > 0) yield encodeOps(sections);
  }

  /** `[from, to)` aralığındaki karakterlerden hâlâ görünenlerin sayısı. */
  visibleIn(name: number, from: number, to: number): number {
    const agent = this.#indexes.get(name);
    if (agent === undefined) return 0;
    const log = this.#logs[agent];
    const end = Math.min(to, this.#next[agent]);
    let total = 0;
    for (let seq = from; seq < end; ) {
      const entry = log[this.#search(log, seq)];
      const stop = Math.min(entry.seq + entry.length, end);
      if (entry instanceof Span && !entry.deleted) total += stop - seq;
      seq = stop;
    }
    return total;
  }

  /** Bu kopyanın saklanmış hâlini, kendi yazdıklarıyla birlikte, aynı kimlikli boş belgeye yükler. */
  restore(update: Uint8Array): void {
    this.apply(update, true);
  }

  /**
   * Başka bir kopyadan gelen güncellemeyi işler. Sıra önemli değildir, aynı güncelleme iki kez gelebilir;
   * eksiği olan işlemler eksik tamamlanana kadar bekletilir.
   *
   * Bozuk veride `FormatError` fırlatır. O ana kadar işlenmiş geçerli işlemler belgede kalır.
   */
  apply(update: Uint8Array, own = false): void {
    const work = new Set<number>();
    for (const op of decodeOps(update)) {
      const agent = this.#index(op.agent);
      if (op.seq + sizeOf(op) <= this.#next[agent]) continue;
      if (agent === OWN && !own) throw new FormatError('bu kopyanın yazmadığı bir işlem onun adıyla geldi');
      this.#enqueue(agent, op);
      work.add(agent);
    }
    this.transact('remote', () => {
      for (const agent of work) {
        work.delete(agent);
        if (!this.#drain(agent)) continue;
        // Bu yazarı bekleyenler artık ilerleyebilir. Set'e eklenen, aynı döngüde sıraya girer.
        for (const waiting of this.#blocked.get(agent) ?? []) work.add(waiting);
        this.#blocked.delete(agent);
      }
    });
  }

  #index(name: number): number {
    let index = this.#indexes.get(name);
    if (index === undefined) {
      index = this.#names.push(name) - 1;
      this.#indexes.set(name, index);
      this.#logs.push([]);
      this.#next.push(0);
    }
    return index;
  }

  #enqueue(agent: number, op: Op): void {
    let queue = this.#queues.get(agent);
    if (!queue) this.#queues.set(agent, (queue = { ops: [], head: 0 }));
    const { ops, head } = queue;
    let at = ops.length;
    while (at > head && ops[at - 1].seq > op.seq) at--;
    const previous = at > head ? ops[at - 1] : undefined;
    if (previous && previous.seq === op.seq && sizeOf(previous) >= sizeOf(op)) return;
    ops.splice(at, 0, op);
  }

  /** Yazarın bekleyen işlemlerini sırayla uygular. En az biri uygulandıysa `true`. */
  #drain(agent: number): boolean {
    const queue = this.#queues.get(agent);
    if (!queue) return false;
    const start = this.#next[agent];
    try {
      while (queue.head < queue.ops.length) {
        const op = queue.ops[queue.head];
        const missing = this.#missing(agent, op);
        if (missing !== NONE) {
          let waiting = this.#blocked.get(missing);
          if (!waiting) this.#blocked.set(missing, (waiting = new Set()));
          waiting.add(agent);
          return this.#next[agent] > start;
        }
        queue.head++;
        if (op.seq + sizeOf(op) > this.#next[agent]) this.#execute(agent, trim(op, this.#next[agent] - op.seq));
      }
    } catch (error) {
      this.#queues.delete(agent);
      throw error;
    }
    this.#queues.delete(agent);
    return this.#next[agent] > start;
  }

  /** İşlemin beklediği yazar, eksiği yoksa `NONE`. */
  #missing(agent: number, op: Op): number {
    if (op.seq > this.#next[agent]) return agent;
    const needs =
      op.kind === 'insert' ? [op.left, op.right] : [op.step === 1 ? { ...op.target, seq: op.target.seq + op.length - 1 } : op.target];
    for (const id of needs) {
      if (!id) continue;
      const index = this.#index(id.agent);
      if (id.seq >= this.#next[index]) {
        // Kendinden sonrakine bakan işlem hiçbir zaman tamamlanamaz.
        if (index === agent) throw new FormatError('işlem kendi geleceğine bakıyor');
        return index;
      }
    }
    return NONE;
  }

  #execute(agent: number, op: Op): void {
    if (op.kind === 'insert') {
      this.#integrate(agent, op);
      return;
    }
    const target = this.#index(op.target.agent);
    const from = op.step === 1 ? op.target.seq : op.target.seq - op.length + 1;
    const to = from + op.length;
    // Önce hepsinin karakter olduğu denetlenir, sonra silinir.
    for (let seq = from; seq < to; seq = this.#span(target, seq).end);
    for (let seq = from; seq < to; ) {
      let span = this.#span(target, seq);
      const end = Math.min(span.end, to);
      if (!span.deleted) {
        span = this.#split(span, seq - span.seq);
        if (span.end > to) this.#split(span, to - span.seq);
        const at = this.#sequence.visibleBefore(span);
        this.#open!.edits.push({ at, remove: span.length, insert: '' });
        this.#bury(span);
      }
      seq = end;
    }
    this.#logDeletion(agent, target, op.target.seq, op.length, op.step);
  }

  #integrate(agent: number, op: InsertOp): void {
    const leftAgent = op.left ? this.#index(op.left.agent) : NONE;
    const rightAgent = op.right ? this.#index(op.right.agent) : NONE;
    let left: Span | null = null;
    let right: Span | null = null;
    if (op.left) {
      left = this.#span(leftAgent, op.left.seq);
      if (op.left.seq + 1 < left.end) this.#split(left, op.left.seq + 1 - left.seq);
    }
    if (op.right) {
      right = this.#span(rightAgent, op.right.seq);
      right = this.#split(right, op.right.seq - right.seq);
    }
    const place = this.#findPlace(agent, left, right);
    const at = place ? this.#sequence.visibleBefore(place) + place.visible : 0;
    const leftSeq = op.left ? op.left.seq : NONE;
    const rightSeq = op.right ? op.right.seq : NONE;
    const gone = op.gone !== undefined;
    this.#store(place, new Span(agent, op.seq, op.text, leftAgent, leftSeq, rightAgent, rightSeq, gone, sizeOf(op)));
    if (gone) return;
    this.#open!.edits.push({ at, remove: 0, insert: op.text });
  }

  /**
   * Eklemenin hangi parçadan sonra duracağını bulur. Sol ve sağ komşu bitişikse soru yoktur; aralarında
   * başka eklemeler varsa bunlar aynı anda yazılmıştır ve her kopyanın aynı sırayı seçmesi gerekir.
   */
  #findPlace(agent: number, left: Span | null, right: Span | null): Span | null {
    const sequence = this.#sequence;
    let other = left ? sequence.next(left) : sequence.first();
    if (other === right) return left;

    const position = (span: Span | null, none: number) => (span ? sequence.position(span) : none);
    const leftAt = left ? position(left, 0) + left.length - 1 : -1;
    const rightAt = position(right, Infinity);
    if (rightAt <= leftAt) throw new FormatError('sağ komşu solun önünde');
    const originAt = (originAgent: number, seq: number, none: number) => {
      if (originAgent === NONE) return none;
      const span = this.#span(originAgent, seq);
      return sequence.position(span) + seq - span.seq;
    };

    let place = left;
    let previous = left;
    let scanning = false;
    while (other && other !== right) {
      const otherLeft = originAt(other.leftAgent, other.leftSeq, -1);
      if (otherLeft < leftAt) break;
      if (otherLeft === leftAt) {
        const otherRight = originAt(other.rightAgent, other.rightSeq, Infinity);
        if (otherRight === rightAt && this.#names[agent] < this.#names[other.agent]) break;
        scanning = otherRight < rightAt;
      }
      previous = other;
      other = sequence.next(other);
      if (!scanning) place = previous;
    }
    return place;
  }

  // Yer imleri

  anchor(index: number): Anchor {
    this.#checkRange(index, 0);
    if (index === 0) return null;
    const [span, offset] = this.#sequence.at(index - 1);
    return { agent: this.#names[span.agent], seq: span.seq + offset };
  }

  /** İmin şimdiki konumu. Baktığı karakter bu kopyaya henüz gelmediyse `null`. */
  locate(anchor: Anchor): number | null {
    if (!anchor) return 0;
    const agent = this.#indexes.get(anchor.agent);
    if (agent === undefined || !Number.isSafeInteger(anchor.seq) || anchor.seq < 0 || anchor.seq >= this.#next[agent]) return null;
    // İmleç bilgisi başkasından gelir, silme işlemini gösteren kimlik de olabilir.
    const span = this.#logs[agent][this.#search(this.#logs[agent], anchor.seq)];
    if (!(span instanceof Span)) return null;
    return this.#sequence.visibleBefore(span) + (span.deleted ? 0 : anchor.seq - span.seq + 1);
  }

  // Geri alma için, kimlikle çalışan işlemler

  /** Verilen karakterlerden hâlâ görünenleri siler. */
  deleteIds(agent: number, seq: number, length: number): void {
    const index = this.#indexes.get(agent)!;
    for (const end = seq + length; seq < end; ) {
      let span = this.#span(index, seq);
      const stop = Math.min(span.end, end);
      if (!span.deleted) {
        span = this.#split(span, seq - span.seq);
        if (span.end > end) this.#split(span, end - span.seq);
        this.#remove(span, this.#sequence.visibleBefore(span));
      }
      seq = stop;
    }
  }

  /** Silinmiş karakterlerin metnini eski yerlerine yeniden yazar, metni atılmışları geçer. Yeni karakterlerin sırasını döndürür. */
  rewriteIds(agent: number, seq: number, length: number): { from: number; to: number; length: number }[] {
    const index = this.#indexes.get(agent)!;
    const moved: { from: number; to: number; length: number }[] = [];
    for (const end = seq + length; seq < end; ) {
      const span = this.#span(index, seq);
      const stop = Math.min(span.end, end);
      if (span.gone) {
        seq = stop;
        continue;
      }
      const text = span.text.slice(seq - span.seq, stop - span.seq);
      if (stop < span.end) this.#split(span, stop - span.seq);
      const at = this.#sequence.visibleBefore(span) + span.visible;
      moved.push({ from: seq, to: this.#next[OWN], length: text.length });
      this.#place(span, at, text);
      seq = stop;
    }
    return moved;
  }

  /** İç yapı, silinenler dahil belge sırasında. */
  *spans(): Generator<{ agent: number; seq: number; text: string; length: number; deleted: boolean }> {
    for (const { agent, seq, text, length, deleted } of this.#sequence) yield { agent: this.#names[agent], seq, text, length, deleted };
  }

  /** Testler için: iç yapı tutarlı mı? */
  check(): void {
    this.#sequence.check();
    const seen = new Set(this.#sequence);
    this.#logs.forEach((log, agent) => {
      let next = 0;
      for (const entry of log) {
        if (entry.seq !== next) throw new Error('yazar kaydında boşluk var');
        if (entry instanceof Span && !seen.delete(entry)) throw new Error('kayıttaki parça sırada yok');
        next = entry.end;
      }
      if (next !== this.#next[agent]) throw new Error('sayaç kayıtla tutmuyor');
    });
    if (seen.size > 0) throw new Error('sıradaki parça kayıtta yok');
  }
}

function sizeOf(op: Op): number {
  return op.kind === 'insert' ? (op.gone ?? op.text.length) : op.length;
}

/** İşlemin zaten bilinen ilk `count` birimini atar. */
function trim(op: Op, count: number): Op {
  if (count === 0) return op;
  const seq = op.seq + count;
  if (op.kind === 'insert') {
    const gone = op.gone && op.gone - count;
    return { ...op, seq, text: op.text.slice(count), gone, left: { agent: op.agent, seq: seq - 1 } };
  }
  const target = { agent: op.target.agent, seq: op.target.seq + count * op.step };
  return { ...op, seq, length: op.length - count, target };
}
