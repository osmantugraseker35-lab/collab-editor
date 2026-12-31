/** Belgenin adı ilk satırıdır. */
export function titleOf(text: string): string {
  return text.trimStart().split('\n', 1)[0].slice(0, 80);
}
