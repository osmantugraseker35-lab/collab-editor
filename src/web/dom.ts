type Child = Node | string | null | false;
type Props = Record<string, string | number | boolean | null | ((event: Event) => void)>;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (typeof value === 'function') element.addEventListener(name.slice(2), value);
    else if (typeof value === 'boolean') element.toggleAttribute(name, value);
    else if (value !== null) element.setAttribute(name, String(value));
  }
  element.append(...children.filter((child): child is Node | string => child !== null && child !== false));
  return element;
}

/** Yazar rengi. Aynı yazar her ekranda aynı renkte görünür. */
export function ink(agent: number): string {
  return `ink${agent % 6}`;
}

/** Kapatılana kadar sayfanın üstünde duran uyarı. Aynısı bir kez gösterilir. */
export function warn(text: string, close: string): void {
  const place = globalThis.document?.getElementById('main');
  if (!place || [...document.querySelectorAll('.warning span')].some((shown) => shown.textContent === text)) return;
  const box = h('p', { class: 'warning problem', role: 'alert' }, h('span', {}, text), ' ',
    h('button', { type: 'button', onclick: () => box.remove() }, close));
  place.before(box);
}
