/** Bozuk ya da kötü niyetli veri. Belge bu hatadan etkilenmeden çalışmaya devam eder. */
export class FormatError extends Error {
  override name = 'FormatError';
}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export class Writer {
  #buffer = new Uint8Array(64);
  #length = 0;

  #reserve(count: number): void {
    if (this.#length + count <= this.#buffer.length) return;
    const grown = new Uint8Array(Math.max(this.#buffer.length * 2, this.#length + count));
    grown.set(this.#buffer.subarray(0, this.#length));
    this.#buffer = grown;
  }

  /** Değişken uzunlukta tamsayı. 2^53'e kadar gittiği için bit kaydırma yerine bölme kullanır. */
  number(value: number): void {
    this.#reserve(8);
    while (value > 127) {
      this.#buffer[this.#length++] = (value % 128) | 128;
      value = Math.floor(value / 128);
    }
    this.#buffer[this.#length++] = value;
  }

  bytes(value: Uint8Array): void {
    this.#reserve(value.length);
    this.#buffer.set(value, this.#length);
    this.#length += value.length;
  }

  text(value: string): void {
    const bytes = encoder.encode(value);
    this.number(bytes.length);
    this.bytes(bytes);
  }

  finish(): Uint8Array<ArrayBuffer> {
    return this.#buffer.slice(0, this.#length);
  }
}

export class Reader {
  readonly #bytes: Uint8Array;
  #at = 0;

  constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
  }

  get done(): boolean {
    return this.#at === this.#bytes.length;
  }

  number(): number {
    let value = 0;
    let scale = 1;
    for (let i = 0; i < 8; i++) {
      const byte = this.#bytes[this.#at++];
      if (byte === undefined) throw new FormatError('veri yarıda kesiliyor');
      value += (byte & 127) * scale;
      if (byte < 128 && value <= Number.MAX_SAFE_INTEGER) return value;
      scale *= 128;
    }
    throw new FormatError('sayı çok büyük');
  }

  bytes(count: number): Uint8Array {
    if (count > this.#bytes.length - this.#at) throw new FormatError('veri yarıda kesiliyor');
    return this.#bytes.subarray(this.#at, (this.#at += count));
  }

  rest(): Uint8Array {
    return this.bytes(this.#bytes.length - this.#at);
  }

  text(): string {
    const bytes = this.bytes(this.number());
    try {
      return decoder.decode(bytes);
    } catch {
      throw new FormatError('metin UTF-8 değil');
    }
  }
}
