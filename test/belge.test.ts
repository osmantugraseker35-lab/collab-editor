import { describe, expect, test } from 'vitest';
import { FormatError } from '../src/crdt/bytes.ts';
import { Doc } from '../src/crdt/doc.ts';
import { History } from '../src/crdt/history.ts';
import { covers, decodeOps, decodeVector, encodeOps, encodeVector } from '../src/crdt/update.ts';
import { Random } from './random.ts';
import { titleFrom, titleOf } from '../src/sync/title.ts';

function sync(...docs: Doc[]): void {
  for (const from of docs) {
    for (const to of docs) {
      const missing = from.encode(to.vector());
      if (missing) to.apply(missing);
    }
  }
}

function pair(text = ''): [Doc, Doc] {
  const [a, b] = [new Doc(1), new Doc(2)];
  a.insert(0, text);
  sync(a, b);
  return [a, b];
}

describe('aynı anda yazılanlar', () => {
  test('aynı yere yazılan iki kelime iç içe geçmez', () => {
    const [a, b] = pair('[]');
    for (const [i, char] of [...'elma'].entries()) a.insert(1 + i, char);
    for (const [i, char] of [...'armut'].entries()) b.insert(1 + i, char);
    sync(a, b);
    expect(a.toString()).toBe(b.toString());
    expect(['[elmaarmut]', '[armutelma]']).toContain(a.toString());
  });

  test('sondan başa doğru yazılanlar da iç içe geçmez', () => {
    const [a, b] = pair('[]');
    for (const char of 'amle') a.insert(1, char);
    for (const char of 'tumra') b.insert(1, char);
    sync(a, b);
    expect(a.toString()).toBe(b.toString());
    expect(['[elmaarmut]', '[armutelma]']).toContain(a.toString());
  });

  test('silinen metnin içine yazılan kaybolmaz', () => {
    const [a, b] = pair('bir iki üç');
    a.delete(3, 4);
    b.insert(5, 'YENİ');
    sync(a, b);
    expect(a.toString()).toBe('birYENİ üç');
    expect(b.toString()).toBe(a.toString());
  });

  test('aynı harfi ikisi birden silebilir', () => {
    const [a, b] = pair('abc');
    a.delete(1, 1);
    b.delete(0, 2);
    sync(a, b);
    expect([a.toString(), b.toString()]).toEqual(['c', 'c']);
  });
});

test('sırası bozuk gelen güncellemeler eksik tamamlanınca işlenir', () => {
  const a = new Doc(1);
  const updates: Uint8Array[] = [];
  let sent = a.vector();
  for (const char of 'merhaba') {
    a.insert(a.length, char);
    updates.push(a.encode(sent)!);
    sent = a.vector();
  }
  const b = new Doc(2);
  for (const update of updates.toReversed().slice(0, -1)) b.apply(update);
  expect([b.toString(), b.pending]).toEqual(['', 6]);
  b.apply(updates[0]);
  expect([b.toString(), b.pending]).toEqual(['merhaba', 0]);
});

test('art arda yazılan ve silinen harfler tek işlem olarak saklanır', () => {
  const doc = new Doc(1);
  for (const char of 'uzun bir cümle') doc.insert(doc.length, char);
  for (let i = 0; i < 6; i++) doc.delete(doc.length - 1, 1);
  doc.delete(0, 1);
  doc.delete(0, 1);
  const ops = decodeOps(doc.encode()!);
  expect(ops.map((op) => op.kind)).toEqual(['insert', 'delete', 'delete']);
  expect([...doc.spans()].map(({ text, deleted }) => [text, deleted])).toEqual([
    ['uz', true],
    ['un bir', false],
    [' cümle', true],
  ]);
});

describe('silineni unutan belge', () => {
  const contains = (bytes: Uint8Array, text: string) => Buffer.from(bytes).includes(text);

  test('silinen metin güncellemede yer almaz, geri kalan yerinde durur', () => {
    const [a, server] = [new Doc(1), new Doc(2)];
    server.forget = true;
    a.insert(0, 'parolam gizli123, saklama');
    server.apply(a.encode()!);
    const before = server.vector();
    a.delete(8, 8);
    server.apply(a.encode(before)!);
    expect(server.forgotten).toBe(8);
    expect(contains(a.encode()!, 'gizli123')).toBe(true);
    expect(contains(server.encode()!, 'gizli')).toBe(false);

    const fresh = new Doc(3);
    fresh.apply(server.encode()!);
    fresh.insert(8, 'yok');
    sync(a, fresh, server);
    for (const doc of [a, fresh, server]) {
      doc.check();
      expect(doc.toString()).toBe('parolam yok, saklama');
    }
    expect([fresh.forgotten, server.encode()]).toEqual([0, expect.any(Uint8Array)]);
  });

  test('çok silinen belgenin kaydı küçük kalır', () => {
    const doc = new Doc(1);
    doc.forget = true;
    for (let i = 0; i < 200; i++) {
      doc.insert(0, 'bir paragraflık metin '.repeat(20));
      doc.delete(0, doc.length);
    }
    doc.insert(0, 'son');
    expect(doc.encode()!.length).toBeLessThan(4000);
    doc.check();
  });

  test('metni atılmış silme geri alınmaz, ötekiler alınır', () => {
    const doc = new Doc(1);
    const history = new History(doc, 0);
    doc.insert(0, 'abcdef');
    doc.forget = true;
    doc.delete(0, 3);
    doc.forget = false;
    doc.delete(0, 2);
    history.undo();
    expect(doc.toString()).toBe('def');
    history.undo();
    expect(doc.toString()).toBe('');
    doc.check();
  });
});

test('emoji ikiye bölünmez', () => {
  const doc = new Doc(1);
  doc.insert(0, 'a👋b');
  expect(() => doc.insert(2, 'x')).toThrow(RangeError);
  expect(() => doc.delete(2, 1)).toThrow(RangeError);
  expect(() => doc.delete(0, 2)).toThrow(RangeError);
  expect(doc.toString()).toBe('a👋b');
  doc.delete(1, 2);
  expect(doc.toString()).toBe('ab');
  doc.insert(1, '\ud83d');
  expect(doc.toString()).toBe('a\ufffdb');
  doc.check();
});

describe('geri alma', () => {
  test('yalnızca kendi yazdığını geri alır', () => {
    const [a, b] = pair();
    const history = new History(a, 0);
    a.insert(0, 'benim ');
    sync(a, b);
    b.insert(6, 'onun');
    sync(a, b);
    history.undo();
    expect(a.toString()).toBe('onun');
    history.redo();
    expect(a.toString()).toBe('benim onun');
    expect(history.redo()).toBe(false);
  });

  test('silineni geri getirdikten sonra yazmayı da geri alabilir', () => {
    const doc = new Doc(1);
    const history = new History(doc, 0);
    const states = [''];
    const step = (work: () => void) => {
      work();
      states.push(doc.toString());
    };
    step(() => doc.insert(0, 'abcdef'));
    step(() => doc.delete(1, 3));
    step(() => doc.insert(1, 'XY'));
    step(() => doc.delete(0, 3));
    for (let round = 0; round < 3; round++) {
      for (let i = states.length - 2; i >= 0; i--) {
        expect(history.undo()).toBe(true);
        expect(doc.toString()).toBe(states[i]);
      }
      expect(history.undo()).toBe(false);
      for (let i = 1; i < states.length; i++) {
        expect(history.redo()).toBe(true);
        expect(doc.toString()).toBe(states[i]);
      }
    }
    doc.check();
  });

  test('silinen yerin ortasına başkası yazdıysa metin onun iki yanına döner', () => {
    const [a, b] = pair('abcd');
    const history = new History(a, 0);
    a.delete(0, 4);
    b.insert(2, '--');
    sync(a, b);
    history.undo();
    sync(a, b);
    expect([a.toString(), b.toString()]).toEqual(['ab--cd', 'ab--cd']);
  });

  test('hızlı yazılanlar tek adımdır', () => {
    const doc = new Doc(1);
    const history = new History(doc, 10_000);
    for (const char of 'selam') doc.insert(doc.length, char);
    history.separate();
    doc.insert(5, '!');
    history.undo();
    expect(doc.toString()).toBe('selam');
    history.undo();
    expect(doc.toString()).toBe('');
  });
});

test('yer imi metinle birlikte kayar', () => {
  const [a, b] = pair('bir iki üç');
  const mark = b.anchor(7);
  a.insert(0, '>> ');
  a.delete(7, 3);
  expect(b.locate(mark)).toBe(7);
  sync(a, b);
  expect(b.toString().slice(0, b.locate(mark)!)).toBe('>> bir ');
  expect(b.locate({ agent: 1, seq: 999 })).toBeNull();
  expect(b.locate({ agent: 555, seq: 0 })).toBeNull();
  expect(b.locate(null)).toBe(0);
});

describe('biçim', () => {
  test('sayaç ve güncelleme yazılıp okununca aynı kalır', () => {
    const vector = new Map([
      [2 ** 48 - 1, 300],
      [0, 1],
    ]);
    expect(decodeVector(encodeVector(vector))).toEqual(vector);
    expect(covers(vector, new Map([[0, 1]]))).toBe(true);
    expect(covers(vector, new Map([[0, 2]]))).toBe(false);
  });

  const id = (agent: number, seq: number) => ({ agent, seq });
  const insert = { kind: 'insert', agent: 9, seq: 0, text: 'x', left: null, right: null } as const;
  test.each([
    ['silmeye bakan ekleme', { ...insert, left: id(1, 4) }],
    ['sağı solundan önce', { ...insert, left: id(1, 2), right: id(1, 0) }],
    ['kendine bakan ekleme', { ...insert, left: id(9, 0) }],
    ['silmeyi silme', { kind: 'delete', agent: 9, seq: 0, length: 2, target: id(1, 3), step: 1 }],
    ['başkasının adına', { ...insert, agent: 2 }],
  ] as const)('geçersiz işlem reddedilir: %s', (_, op) => {
    const [a, doc] = pair('abcd');
    a.delete(0, 1);
    sync(a, doc);
    expect(() => doc.apply(encodeOps([[op]]))).toThrow(FormatError);
    doc.check();
    a.insert(0, 'çalışıyor ');
    doc.insert(doc.length, '!');
    sync(a, doc);
    expect(doc.toString()).toBe('çalışıyor bcd!');
  });

  test('bozulmuş veri ya reddedilir ya da belgeyi tutarlı bırakır', () => {
    const random = new Random(1);
    const source = new Doc(1);
    for (let i = 0; i < 60; i++) {
      if (source.length > 5 && random.chance(0.3)) source.delete(random.below(source.length - 3), 2);
      else source.insert(random.below(source.length + 1), 'metin');
    }
    const update = source.encode()!;
    let rejected = 0;
    for (let round = 0; round < 3000; round++) {
      const broken = update.slice(0, random.chance(0.3) ? random.below(update.length) : undefined);
      for (let i = random.below(4); i >= 0 && broken.length > 0; i--) broken[random.below(broken.length)] = random.below(256);
      const doc = new Doc(2);
      doc.insert(0, 'yerel');
      try {
        doc.apply(broken);
      } catch (error) {
        if (!(error instanceof FormatError)) throw error;
        rejected++;
      }
      doc.check();
    }
    expect(rejected).toBeGreaterThan(1000);
  });
});

test('başlık parçalardan, bütün metinden çıkanla aynı bulunur', () => {
  for (const pieces of [[], ['  \n', '\n Liste', ' başı\nsüt'], ['a'.repeat(50), 'b'.repeat(50)], [' ', 'tek satır ']]) {
    expect(titleFrom(pieces)).toBe(titleOf(pieces.join('')));
  }
});
