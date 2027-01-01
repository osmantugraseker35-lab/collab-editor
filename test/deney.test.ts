/** Dil değişince sayfa yeniden yüklenir, deney kutuları bu arada saklanır. */
import { expect, test } from 'vitest';
import { Doc } from '../src/crdt/doc.ts';
import { keepLab, SEED_AGENT, takeLab } from '../src/web/labstate.ts';

const entries = new Map<string, string>();
Object.assign(globalThis, {
  sessionStorage: {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
    removeItem: (key: string) => entries.delete(key),
  },
});

const seeded = () => {
  const seed = new Doc(SEED_AGENT);
  seed.insert(0, 'örnek');
  return [2, 1].map((agent) => {
    const doc = new Doc(agent);
    doc.apply(seed.encode()!);
    return doc;
  });
};
const rest = { connected: [true, false], latency: 900, owner: 1 };

test('yazılanlar, kopuk kutu ve ayarlar dil değişiminden sonra durur', () => {
  const [hub, desk] = seeded();
  desk.insert(0, 'yalnız bende 😀 ');
  keepLab([hub, desk], rest);
  const state = takeLab()!;
  const texts = state.docs!.map((update) => {
    const doc = new Doc();
    doc.apply(update);
    return doc.toString();
  });
  expect(texts).toEqual(['örnek', 'yalnız bende 😀 örnek']);
  expect({ ...state, docs: null }).toEqual({ ...rest, docs: null });
  expect(takeLab()).toBeNull();
});

test('hiç yazılmadıysa metin saklanmaz, bağlantı durumu saklanır', () => {
  keepLab(seeded(), rest);
  expect(takeLab()).toEqual({ ...rest, docs: null });
});

test('bozuk kayıt yok sayılır', () => {
  entries.set('beraber-deney', '{');
  expect(takeLab()).toBeNull();
});

test('kutu kendi kimliğiyle geri yüklenir ve yazmayı sürdürür', () => {
  const [hub, desk] = seeded();
  desk.insert(0, 'ben ');
  keepLab([hub, desk], rest);
  const again = new Doc(desk.agent);
  again.restore(takeLab()!.docs![1]);
  again.insert(0, 'yine ');
  expect(again.toString()).toBe('yine ben örnek');
  const other = new Doc(0);
  other.apply(again.encode()!);
  expect(other.toString()).toBe('yine ben örnek');
});
