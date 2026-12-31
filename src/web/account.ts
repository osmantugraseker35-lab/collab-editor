const uiEnglish = typeof document !== 'undefined' && document.documentElement.lang === 'en';
import { h } from './dom.ts';

/** Sunucusuz yayında hesap yoktur, ilgili hiçbir şey gösterilmez. */
export const SERVERLESS = Boolean(import.meta.env.VITE_SUNUCUSUZ);

type Access = 'none' | 'read' | 'write';

interface Sharing {
  readonly state: 'new' | 'open' | 'deleted';
  readonly access: Access;
  readonly mine: boolean;
  readonly owner: string | null;
  readonly link: Access;
  readonly members: { name: string; access: Access }[];
}

export interface Listed {
  readonly room: string;
  readonly title: string;
  readonly owner: string;
  readonly access: Access;
}

let me: { readonly name: string | null; readonly register: boolean } = { name: null, register: false };

/** Giriş yapılmışsa hesabın adı. */
export const accountName = () => me.name;

/** Sunucuyla konuşur, reddedilirse sebebini `Error` olarak fırlatır. */
async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(new URL(`api/${path}`, new URL('.', location.href)), { method, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    throw new Error((uiEnglish ? "Cannot reach the server." : 'Sunucuya ulaşılamıyor.'));
  }
  const answer = (await response.json().catch(() => ({ error: (uiEnglish ? "Unexpected server response." : 'Sunucu beklenmeyen bir cevap verdi.') }))) as T & { error?: string };
  if (!response.ok) throw new Error(answer.error);
  return answer;
}

/** Başlıktaki hesap düğmesini kurar. Giriş ya da çıkış yapılınca `changed` çağrılır. */
export async function openAccount(place: HTMLElement, changed: () => void): Promise<void> {
  if (SERVERLESS) return;
  const button = h('button', { type: 'button', onclick: () => (me.name ? manage(refresh) : login(refresh)) });
  const refresh = async () => {
    await load();
    changed();
  };
  const load = async () => {
    me = await call<typeof me>('GET', 'ben').catch(() => me);
    button.textContent = me.name ?? (uiEnglish ? "Sign in" : 'Giriş yap');
  };
  await load();
  place.replaceChildren(button);
}

/** Başlık, içerik ve alttaki düğmeleriyle bir pencere. İşlem hatası pencerenin içinde yazar. */
function openDialog(title: string, submitted: () => Promise<void>, content: HTMLElement[], buttons: HTMLElement[]): HTMLDialogElement {
  const problem = h('p', { class: 'problem', role: 'alert' });
  const form = h('form', { onsubmit: (event) => {
    event.preventDefault();
    problem.textContent = '';
    form.inert = true;
    submitted()
      .catch((error: Error) => (problem.textContent = error.message))
      .finally(() => (form.inert = false));
  } }, h('h2', {}, title), ...content, problem, h('div', { class: 'actions' }, ...buttons, h('button', { type: 'button', onclick: () => dialog.close() }, (uiEnglish ? "Close" : 'Kapat'))));
  const dialog = h('dialog', { onclose: () => dialog.remove() }, form);
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

const nameInput = () => h('input', { name: 'username', autocomplete: 'username', maxlength: 32, required: true });
const passwordInput = (kind: 'current-password' | 'new-password') =>
  h('input', { type: 'password', name: kind, autocomplete: kind, minlength: kind === 'new-password' ? 8 : null, maxlength: 200, required: true });

export function login(done: () => void): void {
  const [name, password] = [nameInput(), passwordInput('current-password')];
  const dialog = openDialog((uiEnglish ? "Sign in" : 'Giriş yap'), async () => {
    await call('POST', 'giris', { name: name.value, password: password.value });
    dialog.close();
    done();
  }, [h('label', {}, (uiEnglish ? "Name" : 'Ad'), name), h('label', {}, (uiEnglish ? "Password" : 'Parola'), password)], [
    h('button', { class: 'primary' }, (uiEnglish ? "Sign in" : 'Giriş yap')),
    ...(me.register ? [h('button', { type: 'button', onclick: () => {
      dialog.close();
      register(done);
    } }, (uiEnglish ? "Create account" : 'Hesap aç'))] : []),
  ]);
}

function register(done: () => void): void {
  const [name, password] = [nameInput(), passwordInput('new-password')];
  const dialog = openDialog((uiEnglish ? "Create account" : 'Hesap aç'), async () => {
    await call('POST', 'kayit', { name: name.value, password: password.value });
    dialog.close();
    done();
  }, [
    h('p', {}, (uiEnglish ? "Only you can access documents you create with your account until you give others permission to read or edit them." : 'Hesapla açtığın belgeye senden başkası giremez, kimin okuyup kimin yazacağını sen seçersin.')),
    h('label', {}, (uiEnglish ? "Name" : 'Ad'), name, h('small', {}, (uiEnglish ? "Other writers will see this name." : 'Birlikte yazdıkların bu adı görür.'))),
    h('label', {}, (uiEnglish ? "Password" : 'Parola'), password, h('small', {}, (uiEnglish ? "At least 8 characters." : 'En az 8 karakter.'))),
  ], [h('button', { class: 'primary' }, (uiEnglish ? "Create account" : 'Hesap aç'))]);
}

function manage(done: () => void): void {
  const [current, next] = [passwordInput('current-password'), passwordInput('new-password')];
  const dialog = openDialog(me.name!, async () => {
    await call('POST', 'parola', { current: current.value, next: next.value });
    dialog.close();
  }, [
    h('label', {}, (uiEnglish ? "Current password" : 'Şimdiki parola'), current),
    h('label', {}, (uiEnglish ? "New password" : 'Yeni parola'), next, h('small', {}, (uiEnglish ? "Use at least 8 characters. You will be signed out on other devices." : 'En az 8 karakter. Öteki cihazlardaki oturumların kapanır.'))),
  ], [
    h('button', { class: 'primary' }, (uiEnglish ? "Change password" : 'Parolayı değiştir')),
    h('button', { type: 'button', onclick: async () => {
      await call('POST', 'cikis').catch(() => {});
      dialog.close();
      done();
    } }, (uiEnglish ? "Sign out" : 'Çıkış yap')),
  ]);
}

export function accountDocuments(): Promise<Listed[]> {
  return me.name ? call<Listed[]>('GET', 'belgeler').catch(() => []) : Promise.resolve([]);
}

const LINK: [Access, string][] = [['none', (uiEnglish ? "Only people I add" : 'yalnızca eklediklerim')], ['read', (uiEnglish ? "Anyone with the link can view" : 'bağlantıyı bilen okur')], ['write', (uiEnglish ? "Anyone with the link can edit" : 'bağlantıyı bilen yazar')]];
const MEMBER: [Access, string][] = [['read', (uiEnglish ? "Can view" : 'okur')], ['write', (uiEnglish ? "Can edit" : 'yazar')]];

function choice(options: [Access, string][], value: Access, label: string): HTMLSelectElement {
  return h('select', { 'aria-label': label }, ...options.map(([key, text]) => h('option', { value: key, selected: key === value }, text)));
}

/** Bağlantıyı ve belgenin sahibiyse kimin girebileceğini gösterir. `copy` metni yeni bir belgeye taşır. */
export async function openSharing(room: string, copy: () => void): Promise<void> {
  const sharing = await call<Sharing>('GET', `belge/${room}`).catch(() => null);
  const address = h('input', { value: location.href, readonly: true, 'aria-label': (uiEnglish ? "Document link" : 'Belgenin bağlantısı'), onfocus: () => address.select() });
  const copied = h('button', { type: 'button', onclick: async () => {
    const done = await navigator.clipboard.writeText(location.href).then(() => true, () => false);
    copied.textContent = done ? (uiEnglish ? "Copied" : 'Kopyalandı') : (uiEnglish ? "Could not copy" : 'Kopyalanamadı');
    if (!done) address.select();
  } }, (uiEnglish ? "Copy" : 'Kopyala'));
  const link = h('div', { class: 'row' }, address, copied);

  if (!sharing?.mine) {
    const content: HTMLElement[] = [link];
    const buttons: HTMLElement[] = [];
    if (sharing?.state === 'new') content.push(h('p', {}, (uiEnglish ? "Start typing to choose who can access this document." : 'Belge boş. Bir şey yazınca kimin girebileceğini buradan seçersin.')));
    else if (sharing?.owner) content.push(h('p', {}, (uiEnglish ? `The document owner, ${sharing.owner}, controls access.` : `Kimin girebileceğini belgenin sahibi ${sharing.owner} seçer.`)));
    else if (sharing) {
      content.push(h('p', {}, (uiEnglish ? "Anyone with the link can edit this document because it was created without an account." : 'Bu belge hesapsız açılmış, bağlantıyı bilen herkes yazabilir.')));
      if (me.name) buttons.push(h('button', { type: 'button', onclick: () => {
        dialog.close();
        copy();
      } }, (uiEnglish ? "Copy to my account" : 'Hesabıma kopyala')));
    } else content.push(h('p', {}, (uiEnglish ? "Cannot show permissions while the server is unavailable." : 'Sunucuya ulaşılamadığı için izinler gösterilemiyor.')));
    const dialog = openDialog((uiEnglish ? "Share" : 'Paylaş'), async () => {}, content, buttons);
    return;
  }

  const members = h('ul', { class: 'members' });
  const add = (name: string, access: Access) => {
    const item: HTMLLIElement = h('li', { 'data-name': name }, h('span', {}, name), choice(MEMBER, access, (uiEnglish ? `Permissions for ${name}` : `${name} ne yapabilir`)),
      h('button', { type: 'button', 'aria-label': (uiEnglish ? `Remove ${name}` : `${name}: çıkar`), onclick: () => item.remove() }, (uiEnglish ? "Remove" : 'Çıkar')));
    members.append(item);
  };
  for (const { name, access } of sharing.members) add(name, access);
  const everyone = choice(LINK, sharing.link, (uiEnglish ? "Who has access" : 'Kimler girebilir'));
  const newcomer = h('input', { maxlength: 32, autocomplete: 'off' });
  const role = choice(MEMBER, 'write', (uiEnglish ? "Permissions" : 'Ne yapabilir'));
  const push = () => {
    const name = newcomer.value.trim();
    if (!name) return;
    add(name, role.value as Access);
    newcomer.value = '';
  };
  newcomer.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    push();
  });
  const remove = h('button', { type: 'button', class: 'danger', onclick: async () => {
    if (remove.textContent === (uiEnglish ? "Delete document" : 'Belgeyi sil')) {
      remove.textContent = (uiEnglish ? "Delete permanently" : 'Sil, geri alınamaz');
      return;
    }
    await call('DELETE', `belge/${room}`).catch((error: Error) => alert(error.message));
    dialog.close();
  } }, (uiEnglish ? "Delete document" : 'Belgeyi sil'));
  const dialog = openDialog((uiEnglish ? "Share" : 'Paylaş'), async () => {
    push();
    const list = [...members.children].map((item) => ({ name: (item as HTMLElement).dataset.name, access: item.querySelector('select')!.value }));
    await call('PUT', `belge/${room}`, { link: everyone.value, members: list });
    dialog.close();
  }, [
    link,
    h('label', {}, (uiEnglish ? "Who has access" : 'Kimler girebilir'), everyone),
    h('label', { for: 'newcomer' }, (uiEnglish ? "Add person" : 'Kişi ekle')),
    h('div', { class: 'row' }, newcomer, role, h('button', { type: 'button', onclick: push }, (uiEnglish ? "Add" : 'Ekle'))),
    members,
  ], [h('button', { class: 'primary' }, (uiEnglish ? "Save" : 'Kaydet')), remove]);
  newcomer.id = 'newcomer';
}
