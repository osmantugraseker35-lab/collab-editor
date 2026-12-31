import { readFile } from 'node:fs/promises';
import { crc32 } from 'node:zlib';

const HEADER = 8;

/**
 * 1.0 sürümünün belge günlüğünü okur. Kayıt: boy, CRC-32, veri.
 *
 * Bozuk yer atlanıp sonraki sağlam kayıt aranır. `lost` hiçbir kayda ait olmayan bayt sayısıdır.
 */
export async function readLog(path: string): Promise<{ updates: Uint8Array[]; lost: number }> {
  const data = await readFile(path);
  const updates: Uint8Array[] = [];
  let at = 0;
  let lost = 0;
  while (at + HEADER < data.length) {
    const end = at + HEADER + data.readUInt32LE(at);
    // Güncellemeler sürüm baytıyla başlar, bu da aramayı kısaltır.
    const version = data[at + HEADER];
    if (end <= data.length && (version === 1 || version === 2)) {
      const update = data.subarray(at + HEADER, end);
      if (crc32(update) === data.readUInt32LE(at + 4)) {
        updates.push(update);
        at = end;
        continue;
      }
    }
    at++;
    lost++;
  }
  return { updates, lost: lost + data.length - at };
}
