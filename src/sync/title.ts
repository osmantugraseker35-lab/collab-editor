/** Belgenin adı ilk satırıdır. */
export function titleOf(text: string): string {
  return text.trimStart().split('\n', 1)[0].slice(0, 80);
}

/** `titleOf` ile aynı sonuç, metnin yalnızca gereken kadarını okur. */
export function titleFrom(pieces: Iterable<string>): string {
  let start = '';
  for (const piece of pieces) {
    start = (start + piece).trimStart();
    if (start.length >= 80 || start.includes('\n')) break;
  }
  return titleOf(start);
}
