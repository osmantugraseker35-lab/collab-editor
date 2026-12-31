import type { Span } from './span.ts';

const MAX = 32;

export class Leaf {
  parent: Branch | null = null;
  spans: Span[] = [];
  next: Leaf | null = null;
  width = 0;
  visible = 0;
}

class Branch {
  parent: Branch | null = null;
  children: Node[] = [];
  width = 0;
  visible = 0;
}

type Node = Leaf | Branch;

/**
 * Parçaları belge sırasında tutan B ağacı. Her düğüm altındaki karakter sayısını hem silinenlerle
 * (`width`) hem onlarsız (`visible`) bilir; konumdan parçaya ve parçadan konuma logaritmik gidilir.
 */
export class Sequence {
  #root: Node;
  readonly #first: Leaf;

  constructor() {
    this.#first = new Leaf();
    this.#root = this.#first;
  }

  get visible(): number {
    return this.#root.visible;
  }

  first(): Span | null {
    return this.#first.spans[0] ?? null;
  }

  next(span: Span): Span | null {
    const { spans, next } = span.leaf;
    return spans[spans.indexOf(span) + 1] ?? next?.spans[0] ?? null;
  }

  *[Symbol.iterator](): Generator<Span> {
    for (let leaf: Leaf | null = this.#first; leaf; leaf = leaf.next) yield* leaf.spans;
  }

  /** Görünen `index` numaralı karakterin parçası ve parça içindeki yeri. */
  at(index: number): [Span, number] {
    let node = this.#root;
    while (node instanceof Branch) {
      let i = 0;
      while (index >= node.children[i].visible) index -= node.children[i++].visible;
      node = node.children[i];
    }
    let i = 0;
    while (index >= node.spans[i].visible) index -= node.spans[i++].visible;
    return [node.spans[i], index];
  }

  /** Silinenler dahil, parçadan önceki karakter sayısı. */
  position(span: Span): number {
    return this.#before(span, 'width');
  }

  visibleBefore(span: Span): number {
    return this.#before(span, 'visible');
  }

  #before(span: Span, count: 'width' | 'visible'): number {
    let total = 0;
    for (const other of span.leaf.spans) {
      if (other === span) break;
      total += count === 'width' ? other.length : other.visible;
    }
    let child: Node = span.leaf;
    for (let node = child.parent; node; node = node.parent) {
      for (const other of node.children) {
        if (other === child) break;
        total += other[count];
      }
      child = node;
    }
    return total;
  }

  /** Parçanın boyu ya da görünürlüğü değişince sayaçları yukarı doğru günceller. */
  resize(span: Span, width: number, visible: number): void {
    for (let node: Node | null = span.leaf; node; node = node.parent) {
      node.width += width;
      node.visible += visible;
    }
  }

  insertAfter(place: Span | null, span: Span): void {
    const leaf = place ? place.leaf : this.#first;
    leaf.spans.splice(place ? leaf.spans.indexOf(place) + 1 : 0, 0, span);
    span.leaf = leaf;
    this.resize(span, span.length, span.visible);
    if (leaf.spans.length > MAX) this.#splitLeaf(leaf);
  }

  /** `next`, `span` ile aynı yapraktaysa ona katılır. Yapraklar böylece hiç boşalmaz. */
  join(span: Span, next: Span): boolean {
    if (span.leaf !== next.leaf) return false;
    const { spans } = span.leaf;
    spans.splice(spans.indexOf(next), 1);
    span.text += next.text;
    span.length += next.length;
    return true;
  }

  previousInLeaf(span: Span): Span | null {
    return span.leaf.spans[span.leaf.spans.indexOf(span) - 1] ?? null;
  }

  #splitLeaf(leaf: Leaf): void {
    const right = new Leaf();
    right.spans = leaf.spans.splice(MAX >> 1);
    for (const span of right.spans) {
      span.leaf = right;
      right.width += span.length;
      right.visible += span.visible;
    }
    right.next = leaf.next;
    leaf.next = right;
    this.#attach(leaf, right);
  }

  #splitBranch(branch: Branch): void {
    const right = new Branch();
    right.children = branch.children.splice(MAX >> 1);
    for (const child of right.children) {
      child.parent = right;
      right.width += child.width;
      right.visible += child.visible;
    }
    this.#attach(branch, right);
  }

  #attach(left: Node, right: Node): void {
    let { parent } = left;
    if (!parent) {
      parent = new Branch();
      parent.children = [left];
      parent.width = left.width;
      parent.visible = left.visible;
      left.parent = parent;
      this.#root = parent;
    }
    left.width -= right.width;
    left.visible -= right.visible;
    right.parent = parent;
    parent.children.splice(parent.children.indexOf(left) + 1, 0, right);
    if (parent.children.length > MAX) this.#splitBranch(parent);
  }

  /** Testler için: sayaçlar ve bağlar tutarlı mı? */
  check(): void {
    const leaves: Leaf[] = [];
    const walk = (node: Node): [number, number] => {
      let width = 0;
      let visible = 0;
      if (node instanceof Leaf) {
        leaves.push(node);
        for (const span of node.spans) {
          if (span.leaf !== node) throw new Error('parça başka yaprağı gösteriyor');
          if (span.length === 0) throw new Error('boş parça');
          if (span.gone ? !span.deleted : span.text.length !== span.length) throw new Error('parçanın metni boyuyla tutmuyor');
          width += span.length;
          visible += span.visible;
        }
      } else {
        for (const child of node.children) {
          if (child.parent !== node) throw new Error('düğümün üstü yanlış');
          const [w, v] = walk(child);
          width += w;
          visible += v;
        }
      }
      if (width !== node.width || visible !== node.visible) throw new Error('sayaç tutmuyor');
      return [width, visible];
    };
    walk(this.#root);
    let leaf: Leaf | null = this.#first;
    for (const expected of leaves) {
      if (leaf !== expected) throw new Error('yaprak zinciri kopuk');
      leaf = leaf.next;
    }
    if (leaf) throw new Error('yaprak zinciri uzun');
  }
}
