import { describe, expect, test } from 'vitest';
import { Doc, type Change } from '../src/crdt/doc.ts';
import { History } from '../src/crdt/history.ts';
import type { Vector } from '../src/crdt/update.ts';
import { Random } from './random.ts';
import { Reference } from './reference.ts';

const WORDS = ['a', 'b', 'çay', ' ', '\n', 'merhaba', '👋', 'x👨‍👩‍👧y', 'uzunca bir cümle '];

class Peer {
  readonly doc: Doc;
  readonly history: History;
  readonly reference = new Reference();
  readonly inbox: Uint8Array[] = [];
  /** Dinleyiciye gelen değişikliklerle ayrıca yürütülen metin. */
  shadow = '';
  #sent: Vector = new Map();

  constructor(agent: number) {
    this.doc = new Doc(agent);
    this.history = new History(this.doc, 0);
    this.doc.subscribe(({ edits }: Change) => {
      for (const { at, remove, insert } of edits) {
        this.shadow = this.shadow.slice(0, at) + insert + this.shadow.slice(at + remove);
      }
    });
  }

  /** Son gönderimden beri burada yapılanlar. */
  flush(): Uint8Array | null {
    const update = this.doc.encode(this.#sent);
    this.#sent = this.doc.vector();
    if (update) this.reference.apply(update);
    return update;
  }

  receive(update: Uint8Array): void {
    this.doc.apply(update);
    this.reference.apply(update);
    // Başkasından öğrenilenler yeniden yollanmaz.
    const own = this.#sent.get(this.doc.agent) ?? 0;
    this.#sent = this.doc.vector();
    this.#sent.set(this.doc.agent, own);
  }

  /** Karakter ortasına denk gelmeyen rastgele konum. */
  position(random: Random): number {
    const text = this.doc.toString();
    const index = random.below(text.length + 1);
    return index > 0 && text.codePointAt(index - 1)! > 0xffff ? index - 1 : index;
  }

  edit(random: Random, hot: number): void {
    const { doc } = this;
    const choice = random.next();
    // Kimi kopya silineni tutar, kimi hemen atar, kimi arada fikir değiştirir.
    if (random.chance(0.1)) doc.forget = !doc.forget;
    if (choice < 0.08) {
      this.history.undo();
    } else if (choice < 0.12) {
      this.history.redo();
    } else if (choice < 0.35 && doc.length > 0) {
      const [from, to] = [this.position(random), this.position(random)].sort((a, b) => a - b);
      const short = Math.min(to, from + 6);
      const end = short > 0 && doc.toString().codePointAt(short - 1)! > 0xffff ? short + 1 : short;
      doc.delete(from, end - from);
    } else {
      // Yarısı aynı bölgeye yazar ki çakışma bol olsun.
      let at = random.chance(0.5) ? Math.min(hot, doc.length) : this.position(random);
      if (at > 0 && doc.toString().codePointAt(at - 1)! > 0xffff) at--;
      if (random.chance(0.4)) {
        // Tersten yazma: her harf bir öncekinin soluna.
        for (const char of 'tersten') doc.insert(at, char);
      } else {
        const word = random.pick(WORDS);
        doc.insert(at, word);
        doc.insert(at + word.length, random.pick(WORDS));
      }
    }
  }
}

function run(seed: number, steps: number): void {
  const random = new Random(seed);
  const names = [70, 10, 50, 30, 90].slice(0, 2 + random.below(4));
  const peers = names.map((name) => new Peer(name));
  const hot = random.below(8);
  for (let step = 0; step < steps; step++) {
    const peer = random.pick(peers);
    if (random.chance(0.6)) {
      peer.edit(random, hot);
      const update = peer.flush();
      if (!update) continue;
      for (const other of peers) {
        if (other === peer || random.chance(0.1)) continue;
        other.inbox.push(update);
        if (random.chance(0.1)) other.inbox.push(update);
      }
    } else if (peer.inbox.length > 0) {
      const [update] = peer.inbox.splice(random.below(peer.inbox.length), 1);
      peer.receive(update);
    }
    expect(peer.shadow).toBe(peer.doc.toString());
  }
  // Kaybolan güncellemeler durum karşılaştırmasıyla tamamlanır.
  for (let round = 0; round < 2; round++) {
    for (const from of peers) {
      for (const to of peers) {
        const missing = from.doc.encode(to.doc.vector());
        if (from !== to && missing) to.receive(missing);
      }
    }
  }
  const text = peers[0].doc.toString();
  for (const { doc, reference, shadow } of peers) {
    doc.check();
    expect(doc.pending).toBe(0);
    expect(doc.toString()).toBe(text);
    expect(shadow).toBe(text);
    expect(reference.toString()).toBe(text);
    expect(doc.vector()).toEqual(new Map([...doc.vector()].map(([agent]) => [agent, peers[0].doc.vector().get(agent)])));
  }
  // Baştan kurulan kopya da aynı yere varmalı, silineni atsa bile.
  const fresh = new Doc();
  fresh.forget = seed % 2 === 0;
  const everything = peers[0].doc.encode();
  if (everything) fresh.apply(everything);
  fresh.check();
  expect(fresh.toString()).toBe(text);
}

describe('rastgele düzenlemelerden sonra bütün kopyalar aynı metne varır', () => {
  const total = Number(process.env.TOHUM ?? 400);
  const from = Number(process.env.TOHUM_BASI ?? 0);
  const groups = 8;
  for (let group = 0; group < groups; group++) {
    test(`grup ${group + 1}`, () => {
      for (let seed = from + group; seed < from + total; seed += groups) {
        try {
          run(seed, 30 + (seed % 5) * 40);
        } catch (error) {
          throw new Error(`tohum ${seed}`, { cause: error });
        }
      }
    });
  }
});
