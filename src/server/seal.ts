/**
 * Diskteki belge metni, başlık ve adlar AES-256-GCM ile durur. Anahtar `BERABER_DB_KEY` ortam değişkeninden
 * ya da veri klasöründeki, yalnızca sahibinin okuduğu `anahtar` dosyasından gelir.
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes, hkdfSync } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const IV = 12;
const TAG = 16;

export class Seal {
  readonly #data: Buffer;
  readonly #names: Buffer;

  constructor(secret: string) {
    const derive = (use: string) => Buffer.from(hkdfSync('sha256', secret, 'beraber', use, 32));
    this.#data = derive('veri');
    this.#names = derive('ad');
  }

  /** `context` şifreli değerin yerini bağlar: başka satıra ya da sütuna taşınan değer açılmaz. */
  close(plain: Uint8Array | string, context: string): Buffer {
    const iv = randomBytes(IV);
    const cipher = createCipheriv('aes-256-gcm', this.#data, iv).setAAD(Buffer.from(context));
    return Buffer.concat([iv, cipher.update(typeof plain === 'string' ? Buffer.from(plain) : plain), cipher.final(), cipher.getAuthTag()]);
  }

  open(sealed: Uint8Array, context: string): Buffer {
    const decipher = createDecipheriv('aes-256-gcm', this.#data, sealed.subarray(0, IV), { authTagLength: TAG });
    decipher.setAAD(Buffer.from(context)).setAuthTag(sealed.subarray(-TAG));
    return Buffer.concat([decipher.update(sealed.subarray(IV, -TAG)), decipher.final()]);
  }

  /** Metin sütunları için; boş metin boş kalır. */
  text(plain: string, context: string): string {
    return plain && this.close(plain, context).toString('base64');
  }

  read(sealed: string, context: string): string {
    return sealed && this.open(Buffer.from(sealed, 'base64'), context).toString();
  }

  /** Aranabilsin diye her seferinde aynı çıkan, geri çevrilemeyen karşılık. */
  lookup(value: string): string {
    return createHmac('sha256', this.#names).update(value).digest('base64url');
  }
}

const keyFile = (folder: string) => join(folder, 'anahtar');

export function readSecret(folder: string): string | null {
  const given = process.env.BERABER_DB_KEY;
  if (given) return given;
  try {
    return readFileSync(keyFile(folder), 'utf8').trim() || null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export function createSecret(folder: string): string {
  try {
    writeFileSync(keyFile(folder), randomBytes(32).toString('base64'), { flag: 'wx', mode: 0o600, flush: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  return readSecret(folder)!;
}
