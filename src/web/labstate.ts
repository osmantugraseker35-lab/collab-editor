import type { Doc } from '../crdt/doc.ts';
import { fromBase64, toBase64 } from './exe.ts';

const KEY = 'beraber-deney';

/** Deneyin ortak metnini yazan kimlik; kutuların kimlikleri bundan küçüktür. */
export const SEED_AGENT = 3;

export interface LabState {
  /** Sıra: ortadaki kopya, sonra kutular. Hiç yazılmadıysa `null`, örnek metin yeni dilde gelir. */
  readonly docs: readonly Uint8Array[] | null;
  readonly connected: readonly boolean[];
  readonly latency: number;
  readonly owner: number;
}

export function keepLab(docs: readonly Doc[], rest: Omit<LabState, 'docs'>): void {
  const written = docs.some((doc) => [...doc.vector().keys()].some((agent) => agent !== SEED_AGENT));
  try {
    sessionStorage.setItem(KEY, JSON.stringify({ ...rest, docs: written ? docs.map((doc) => toBase64(doc.encode()!)) : null }));
  } catch {
    // Depolama kapalıysa deney baştan başlar.
  }
}

/** Saklananı bir kez verir ve siler. */
export function takeLab(): LabState | null {
  try {
    const saved = sessionStorage.getItem(KEY);
    if (saved === null) return null;
    sessionStorage.removeItem(KEY);
    const state = JSON.parse(saved) as Omit<LabState, 'docs'> & { docs: string[] | null };
    return { ...state, docs: state.docs && state.docs.map(fromBase64) };
  } catch {
    return null;
  }
}
