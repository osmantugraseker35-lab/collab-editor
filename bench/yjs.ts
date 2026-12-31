/**
 * Aynı düzenlemeleri bu belgeye ve Yjs'e yaptırır. Düzenlemeler gerçek yazmaya benzer: çoğunlukla art arda
 * harf, arada geri tuşu, imleci başka yere taşıma ve parça silme.
 *
 *     npm run bench
 */
import * as Y from 'yjs';
import { Doc } from '../src/crdt/doc.ts';
import { Random } from '../test/random.ts';

const EDITS = 200_000;
const ROUNDS = 7;

interface Edit {
  readonly at: number;
  readonly remove: number;
  readonly insert: string;
}

function typing(count: number): Edit[] {
  const random = new Random(42);
  const letters = 'aaaeeeiıkklllmnnrrsştuüyz     .,\n';
  const edits: Edit[] = [];
  let length = 0;
  let cursor = 0;
  while (edits.length < count) {
    const choice = random.next();
    if (choice < 0.01) {
      cursor = random.below(length + 1);
    } else if (choice < 0.012 && cursor + 20 < length) {
      edits.push({ at: cursor, remove: 20, insert: '' });
      length -= 20;
    } else if (choice < 0.1 && cursor > 0) {
      edits.push({ at: --cursor, remove: 1, insert: '' });
      length--;
    } else {
      edits.push({ at: cursor++, remove: 0, insert: letters[random.below(letters.length)] });
      length++;
    }
  }
  return edits;
}

function median(work: () => void): number {
  const times = Array.from({ length: ROUNDS }, () => {
    const start = performance.now();
    work();
    return performance.now() - start;
  });
  return times.sort((a, b) => a - b)[ROUNDS >> 1];
}

const edits = typing(EDITS);

function typeOurs(each?: (doc: Doc) => void): Doc {
  const doc = new Doc();
  for (const { at, remove, insert } of edits) {
    if (remove) doc.delete(at, remove);
    else doc.insert(at, insert);
    each?.(doc);
  }
  return doc;
}

function typeYjs(each?: (update: Uint8Array) => void): Y.Doc {
  const doc = new Y.Doc();
  const text = doc.getText();
  if (each) doc.on('update', each);
  for (const { at, remove, insert } of edits) {
    if (remove) text.delete(at, remove);
    else text.insert(at, insert);
  }
  return doc;
}

const ours = typeOurs();
const yjs = typeYjs();
if (ours.toString() !== yjs.getText().toString()) throw new Error('metinler farklı');
const oursBytes = ours.encode()!;
const yjsBytes = Y.encodeStateAsUpdate(yjs);

/** Her harfin ayrı bir güncelleme olarak gelmesi. */
const oursUpdates: Uint8Array[] = [];
let sent = new Map<number, number>();
typeOurs((doc) => {
  oursUpdates.push(doc.encode(sent)!);
  sent = doc.vector();
});
const yjsUpdates: Uint8Array[] = [];
typeYjs((update) => yjsUpdates.push(update));

const rows: [string, string, string][] = [
  ['yazma', `${median(() => typeOurs()).toFixed(0)} ms`, `${median(() => typeYjs()).toFixed(0)} ms`],
  [
    'harf harf alma',
    `${median(() => {
      const doc = new Doc();
      for (const update of oursUpdates) doc.apply(update);
    }).toFixed(0)} ms`,
    `${median(() => {
      const doc = new Y.Doc();
      for (const update of yjsUpdates) Y.applyUpdate(doc, update);
    }).toFixed(0)} ms`,
  ],
  [
    'kayıttan açma',
    `${median(() => new Doc().apply(oursBytes)).toFixed(1)} ms`,
    `${median(() => {
      const doc = new Y.Doc();
      Y.applyUpdate(doc, yjsBytes);
      doc.getText().toString();
    }).toFixed(1)} ms`,
  ],
  ['kayıt boyu', `${(oursBytes.length / 1024).toFixed(0)} KB`, `${(yjsBytes.length / 1024).toFixed(0)} KB`],
];
console.log(`${EDITS} düzenleme, sonuç ${ours.length} karakter, ${[...ours.spans()].length} parça`);
for (const [name, a, b] of [['', 'beraber', 'yjs'], ...rows]) console.log(name.padEnd(16), a.padStart(10), b.padStart(10));
