import 'fake-indexeddb/auto';
import { expect, test } from 'vitest';
import { Doc } from '../src/crdt/doc.ts';

const entries = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
    removeItem: (key: string) => entries.delete(key),
  },
});
const { LocalCopy, broken } = await import('../src/web/storage.ts');

const done = <T>(request: IDBRequest<T>) => new Promise<T>((resolve) => (request.onsuccess = () => resolve(request.result)));

async function rows(room: string): Promise<{ update: Uint8Array }[]> {
  const database = await done(indexedDB.open('beraber', 1));
  const found = await done(database.transaction('updates').objectStore('updates').index('room').getAll(room));
  database.close();
  return found as { update: Uint8Array }[];
}

test('bozuk tarayıcı kaydı ayrı anahtara taşınır, yeni yazılar kaydedilir', async () => {
  const room = 'bozukkayit';
  const first = new Doc();
  (await LocalCopy.open(room, first)).close();
  const database = await done(indexedDB.open('beraber', 1));
  const write = database.transaction('updates', 'readwrite');
  write.objectStore('updates').add({ room, update: Uint8Array.from([9, 9, 9]) });
  await new Promise((resolve) => (write.oncomplete = resolve));
  database.close();

  const doc = new Doc();
  const copy = await LocalCopy.open(room, doc);
  doc.insert(0, 'yeni yazı');
  copy.close();
  expect(broken()).toBe(true);
  expect((await rows(`bozuk:${room}`)).map(({ update }) => [...update])).toEqual([[9, 9, 9]]);
  const again = new Doc();
  (await LocalCopy.open(room, again)).close();
  expect(again.toString()).toBe('yeni yazı');
});
