import type { Leaf } from './sequence.ts';

/** Belge başı ve sonu için kullanılan yerel yazar dizini. */
export const NONE = -1;

/**
 * Bir yazarın art arda yazdığı karakterler.
 *
 * Her karakterin kimliği (yazar, sıra) ikilisidir. İlk karakter yazılırken solunda ve sağında
 * ne olduğu saklanır; sonrakilerin solu bir önceki karakter, sağı ilkininkiyle aynıdır.
 * Silinen karakterin yeri kalır, çünkü başkası ona bakarak yazmış olabilir. Metni atılabilir, o zaman
 * `text` boştur ve geriye yalnızca `length` kalır.
 */
export class Span {
  readonly agent: number;
  readonly seq: number;
  text: string;
  length: number;
  readonly leftAgent: number;
  readonly leftSeq: number;
  readonly rightAgent: number;
  readonly rightSeq: number;
  deleted: boolean;
  leaf!: Leaf;

  constructor(
    agent: number,
    seq: number,
    text: string,
    leftAgent: number,
    leftSeq: number,
    rightAgent: number,
    rightSeq: number,
    deleted: boolean,
    length = text.length,
  ) {
    this.agent = agent;
    this.seq = seq;
    this.text = text;
    this.length = length;
    this.leftAgent = leftAgent;
    this.leftSeq = leftSeq;
    this.rightAgent = rightAgent;
    this.rightSeq = rightSeq;
    this.deleted = deleted;
  }

  get end(): number {
    return this.seq + this.length;
  }

  get visible(): number {
    return this.deleted ? 0 : this.length;
  }

  /** Silinmiş ve metni atılmış. */
  get gone(): boolean {
    return this.text === '';
  }

  /** `next`, bu parçanın devamı olarak yazılmışsa ikisi tek parça sayılabilir. */
  continuesWith(next: Span): boolean {
    return (
      next.agent === this.agent &&
      next.seq === this.end &&
      next.leftAgent === this.agent &&
      next.leftSeq === this.end - 1 &&
      next.rightAgent === this.rightAgent &&
      next.rightSeq === this.rightSeq
    );
  }
}

/**
 * Bir yazarın art arda sildiği karakterler. `k` numaralı silme `targetSeq + k * step` karakterini siler,
 * geri tuşuyla silerken `step` eksi birdir.
 */
export class Deletion {
  readonly seq: number;
  length: number;
  readonly targetAgent: number;
  readonly targetSeq: number;
  step: 1 | -1;

  constructor(seq: number, length: number, targetAgent: number, targetSeq: number, step: 1 | -1) {
    this.seq = seq;
    this.length = length;
    this.targetAgent = targetAgent;
    this.targetSeq = targetSeq;
    this.step = step;
  }

  get end(): number {
    return this.seq + this.length;
  }

  /** Hemen ardından gelen silmeyi bu kayda ekler, uymuyorsa `false` döner. */
  absorb(targetAgent: number, targetSeq: number, length: number, step: 1 | -1): boolean {
    if (targetAgent !== this.targetAgent) return false;
    const forward = (this.step === 1 || this.length === 1) && (step === 1 || length === 1);
    const backward = (this.step === -1 || this.length === 1) && (step === -1 || length === 1);
    if (forward && targetSeq === this.targetSeq + this.length) this.step = 1;
    else if (backward && targetSeq === this.targetSeq - this.length) this.step = -1;
    else return false;
    this.length += length;
    return true;
  }
}

export type Entry = Span | Deletion;
