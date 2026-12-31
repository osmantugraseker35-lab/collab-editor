import { expect, test } from 'vitest';
import { added, countWords, type Version } from '../src/web/versions.ts';

const version = (text: string, kept = false): Version => ({ time: 0, text, kept });

test('aynı metin ikinci sürüm açmaz, elle kaydedildiği kalır', () => {
  const once = added([], version('bir', true));
  expect(added(once, version('bir'))).toEqual([version('bir', true)]);
});

test('yer dolunca önce kendiliğinden saklananlar silinir', () => {
  let list: Version[] = [];
  for (let i = 0; i < 6; i++) list = added(list, version(`${i}`, i === 1), 3);
  expect(list.map(({ text }) => text)).toEqual(['5', '4', '1']);
});

test('sözcük sayısı', () => {
  expect(countWords("Ankara'ya 3.5 saatte e-posta\n\n- gitti.")).toBe(5);
  expect(countWords(' … ')).toBe(0);
});
