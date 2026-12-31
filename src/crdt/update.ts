import { FormatError, Reader, Writer } from './bytes.ts';

/** Her yazardan kaç işlem görüldüğü. Eksikleri bulmaya yeter, çünkü yazarların işlemleri sıralıdır. */
export type Vector = Map<number, number>;

export interface Id {
  readonly agent: number;
  readonly seq: number;
}

export interface InsertOp {
  readonly kind: 'insert';
  readonly agent: number;
  readonly seq: number;
  readonly text: string;
  /** Silinmiş ve metni atılmış karakter sayısı. Varsa `text` boştur. */
  readonly gone?: number;
  readonly left: Id | null;
  readonly right: Id | null;
}

export interface DeleteOp {
  readonly kind: 'delete';
  readonly agent: number;
  readonly seq: number;
  readonly length: number;
  readonly target: Id;
  readonly step: 1 | -1;
}

export type Op = InsertOp | DeleteOp;

/** İkinci sürüm metni atılmış eklemeleri tanır. İçinde yoksa birinci sürüm yazılır. */
const VERSIONS = [1, 2];
const DELETE = 1;
const BACKWARD = 2;
const HAS_LEFT = 2;
const HAS_RIGHT = 4;
const GONE = 8;
/** Konumlar yazarların toplamıdır, toplam da 2^53'ün altında kalmalı. */
const SEQ_LIMIT = 2 ** 44;
/** Bir iletideki yazar sayısı. Fazlası belleği ve `Map` sınırını zorlar. */
const AGENT_LIMIT = 1_000_000;

function count(reader: Reader): number {
  const value = reader.number();
  if (value > AGENT_LIMIT) throw new FormatError('çok fazla yazar');
  return value;
}

/**
 * Güncelleme: sürüm, yazar tablosu, sonra yazar başına art arda işlemler. İşlemlerin sıra numarası
 * yazılmaz, bölüm başındaki numaradan sayılır.
 */
export function encodeOps(sections: Op[][]): Uint8Array<ArrayBuffer> {
  const agents = new Map<number, number>();
  const body = new Writer();
  let version = VERSIONS[0];
  const agent = (name: number) => {
    let index = agents.get(name);
    if (index === undefined) agents.set(name, (index = agents.size));
    body.number(index);
  };
  const id = (value: Id) => {
    agent(value.agent);
    body.number(value.seq);
  };
  for (const ops of sections) {
    agent(ops[0].agent);
    body.number(ops[0].seq);
    body.number(ops.length);
    for (const op of ops) {
      if (op.kind === 'delete') {
        body.number(DELETE | (op.step === -1 ? BACKWARD : 0));
        id(op.target);
        body.number(op.length);
      } else {
        body.number((op.left ? HAS_LEFT : 0) | (op.right ? HAS_RIGHT : 0) | (op.gone ? GONE : 0));
        if (op.left) id(op.left);
        if (op.right) id(op.right);
        if (op.gone) {
          body.number(op.gone);
          version = VERSIONS[1];
        } else {
          body.text(op.text);
        }
      }
    }
  }
  const head = new Writer();
  head.number(version);
  head.number(agents.size);
  for (const name of agents.keys()) head.number(name);
  head.bytes(body.finish());
  return head.finish();
}

export function decodeOps(bytes: Uint8Array): Op[] {
  const reader = new Reader(bytes);
  if (!VERSIONS.includes(reader.number())) throw new FormatError('bilinmeyen sürüm');
  const agents: number[] = [];
  for (let left = count(reader); left > 0; left--) agents.push(reader.number());
  if (new Set(agents).size !== agents.length) throw new FormatError('yazar tablosunda tekrar var');

  const agent = () => {
    const name = agents[reader.number()];
    if (name === undefined) throw new FormatError('tabloda olmayan yazar');
    return name;
  };
  const id = (): Id => ({ agent: agent(), seq: reader.number() });
  const ops: Op[] = [];
  while (!reader.done) {
    const author = agent();
    let seq = reader.number();
    for (let left = reader.number(); left > 0; left--) {
      const head = reader.number();
      let length: number;
      if (head & DELETE) {
        const step = head & BACKWARD ? -1 : 1;
        const target = id();
        length = reader.number();
        const last = target.seq + (length - 1) * step;
        if (length === 0 || last < 0 || !Number.isSafeInteger(last)) throw new FormatError('silme aralığı geçersiz');
        ops.push({ kind: 'delete', agent: author, seq, length, target, step });
      } else {
        const left = head & HAS_LEFT ? id() : null;
        const right = head & HAS_RIGHT ? id() : null;
        const gone = head & GONE ? reader.number() : undefined;
        const text = gone === undefined ? reader.text() : '';
        length = gone ?? text.length;
        if (length === 0) throw new FormatError('boş ekleme');
        ops.push({ kind: 'insert', agent: author, seq, text, gone, left, right });
      }
      seq += length;
      if (seq > SEQ_LIMIT) throw new FormatError('sıra numarası çok büyük');
    }
  }
  return ops;
}

export function encodeVector(vector: Vector): Uint8Array<ArrayBuffer> {
  const writer = new Writer();
  writer.number(vector.size);
  for (const [agent, next] of vector) {
    writer.number(agent);
    writer.number(next);
  }
  return writer.finish();
}

export function decodeVector(bytes: Uint8Array): Vector {
  const reader = new Reader(bytes);
  const vector: Vector = new Map();
  for (let left = count(reader); left > 0; left--) vector.set(reader.number(), reader.number());
  if (!reader.done) throw new FormatError('fazladan veri');
  return vector;
}

/** `vector` içindeki her işlem `other` tarafında da var mı? */
export function covers(other: Vector, vector: Vector): boolean {
  for (const [agent, next] of vector) if ((other.get(agent) ?? 0) < next) return false;
  return true;
}
