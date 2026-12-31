import { readFile, writeFile } from 'node:fs/promises';
import { crc32 } from 'node:zlib';

const HEADER = 8;

/**
 * 1.0 sürümünün belge günlüğünü okur. Kayıt: boy, CRC-32, veri.
 *
 * Yazılırken kesilmiş son kayıt atılır. Onun için kimseye "kaydedildi" denmemiştir, istemcide hâlâ durur.
 */
export async function readLog(path: string): Promise<Uint8Array[]> {
  const data = await readFile(path);
  const updates: Uint8Array[] = [];
  let at = 0;
  while (at + HEADER <= data.length) {
    const end = at + HEADER + data.readUInt32LE(at);
    if (end > data.length) break;
    const update = data.subarray(at + HEADER, end);
    if (crc32(update) !== data.readUInt32LE(at + 4)) break;
    updates.push(update);
    at = end;
  }
  if (at < data.length) {
    console.warn(`${path}: sondaki ${data.length - at} bayt okunamadı, .kesilen dosyasına ayrıldı`);
    await writeFile(`${path}.kesilen`, data.subarray(at));
  }
  return updates;
}
