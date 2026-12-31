import { openLab } from './lab.ts';

const main = document.getElementById('main')!;
let close = () => {};
let turn = 0;

function randomRoom(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  // 252'den büyük baytlar atılır, yoksa ilk harfler biraz daha sık çıkardı.
  const bytes = [...crypto.getRandomValues(new Uint8Array(64))].filter((byte) => byte < 252);
  return bytes.slice(0, 20).map((byte) => alphabet[byte % 36]).join('');
}

async function route(): Promise<void> {
  const mine = ++turn;
  close();
  close = () => {};
  const room = /^#\/([a-z0-9]{8,40})$/.exec(location.hash)?.[1];
  document.body.classList.toggle('document', room !== undefined);
  if (!room) {
    close = openLab(main);
    return;
  }
  main.replaceChildren();
  const { openPage } = await import('./page.ts');
  const opened = await openPage(main, room);
  // Açılırken başka sayfaya geçilmiş olabilir.
  if (mine === turn) close = opened;
  else opened();
}

document.getElementById('new')!.addEventListener('click', () => {
  location.hash = `#/${randomRoom()}`;
});
addEventListener('hashchange', () => {
  scrollTo(0, 0);
  void route();
});
void route();
