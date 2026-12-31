import { openAccount } from './account.ts';
import { adopt, EXE, openJoin, resume } from './exe.ts';
import { broken, warnBroken } from './storage.ts';
import { applyPage } from './i18n.ts';
import { openLab } from './lab.ts';

applyPage();
const main = document.getElementById('main')!;
let close = () => {};
let turn = 0;
/** Dosyadan açılan metin, yeni belge açılınca içine yazılır. */
let incoming = '';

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
  let room = /^#\/([a-z0-9]{8,40})$/.exec(location.hash)?.[1];
  if (EXE && room) {
    room = await adopt(room);
    if (mine !== turn) return;
    history.replaceState(null, '', `#/${room}`);
  }
  if (EXE && broken()) warnBroken();
  document.body.classList.toggle('document', room !== undefined);
  if (!room) {
    close = openLab(main);
    return;
  }
  main.replaceChildren();
  const { openPage } = await import('./page.ts');
  const text = incoming;
  incoming = '';
  const opened = await openPage(main, room, { copy: create, entered: () => location.reload() }, text);
  // Açılırken başka sayfaya geçilmiş olabilir.
  if (mine === turn) close = opened;
  else opened();
}

function create(text = ''): void {
  incoming = text;
  location.hash = `#/${randomRoom()}`;
}

const file = document.getElementById('file') as HTMLInputElement;
document.getElementById('new')!.addEventListener('click', () => create());
document.getElementById('open')!.addEventListener('click', () => file.click());
file.addEventListener('change', async () => {
  const text = await file.files?.[0]?.text();
  file.value = '';
  if (text !== undefined) create(text.replace(/\r\n?/g, '\n'));
});
if (EXE) {
  const join = document.getElementById('join')!;
  join.hidden = false;
  join.addEventListener('click', () => openJoin((room) => {
    // Aynı belgedeyken de yeni bağlantıyla açılsın.
    history.replaceState(null, '', `#/${room}`);
    void route();
  }));
  resume();
}
document.addEventListener('dragover', (event) => {
  if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
});
document.addEventListener('drop', async (event) => {
  const dropped = event.dataTransfer?.files[0];
  if (!dropped || event.defaultPrevented) return;
  event.preventDefault();
  create((await dropped.text()).replace(/\r\n?/g, '\n'));
});
addEventListener('hashchange', () => {
  scrollTo(0, 0);
  void route();
});
// Yetkiler çereze bağlı, hesap değişince açık bağlantı yeni çerezle kurulmalı.
void openAccount(document.getElementById('account')!, () => location.reload()).then(route);
