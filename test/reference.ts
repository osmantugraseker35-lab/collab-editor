import { decodeOps, type Id, type Op } from '../src/crdt/update.ts';

interface Item {
  agent: number;
  seq: number;
  char: string;
  left: Id | null;
  right: Id | null;
  deleted: boolean;
}

/**
 * Aynı birleştirme kuralının karakter karakter ve hiçbir hızlandırma olmadan yazılmış hâli.
 * Yavaş ama gözle denetlenebilir; asıl belge bununla karşılaştırılır.
 */
export class Reference {
  readonly items: Item[] = [];
  readonly #next = new Map<number, number>();
  #waiting: Op[] = [];

  apply(update: Uint8Array): void {
    this.#waiting.push(...decodeOps(update));
    for (let moved = true; moved; ) {
      moved = false;
      this.#waiting = this.#waiting.filter((op) => {
        const size = op.kind === 'insert' ? (op.gone ?? op.text.length) : op.length;
        for (let i = 0; i < size; i++) {
          if (op.seq + i !== (this.#next.get(op.agent) ?? 0)) continue;
          if (!this.#unit(op, i)) return true;
          this.#next.set(op.agent, op.seq + i + 1);
          moved = true;
        }
        return (this.#next.get(op.agent) ?? 0) < op.seq + size;
      });
    }
  }

  toString(): string {
    return this.items
      .filter((item) => !item.deleted)
      .map((item) => item.char)
      .join('');
  }

  #find(id: Id): number {
    return this.items.findIndex((item) => item.agent === id.agent && item.seq === id.seq);
  }

  #known(id: Id | null): boolean {
    return !id || (this.#next.get(id.agent) ?? 0) > id.seq;
  }

  #unit(op: Op, i: number): boolean {
    const { agent } = op;
    const seq = op.seq + i;
    if (op.kind === 'delete') {
      const target = { agent: op.target.agent, seq: op.target.seq + i * op.step };
      if (!this.#known(target)) return false;
      this.items[this.#find(target)].deleted = true;
      return true;
    }
    const left = i === 0 ? op.left : { agent, seq: seq - 1 };
    if (!this.#known(left) || !this.#known(op.right)) return false;
    this.#integrate({ agent, seq, char: op.text[i] ?? '', left, right: op.right, deleted: op.gone !== undefined });
    return true;
  }

  #integrate(item: Item): void {
    const { items } = this;
    const place = (id: Id | null, none: number) => (id ? this.#find(id) : none);
    const left = place(item.left, -1);
    const right = place(item.right, items.length);
    let at = left + 1;
    let scanning = false;
    for (let i = at; ; i++) {
      if (!scanning) at = i;
      if (i === items.length || i === right) break;
      const other = items[i];
      const otherLeft = place(other.left, -1);
      const otherRight = place(other.right, items.length);
      if (otherLeft < left) break;
      if (otherLeft > left) continue;
      if (otherRight === right && item.agent < other.agent) break;
      scanning = otherRight < right;
    }
    items.splice(at, 0, item);
  }
}
