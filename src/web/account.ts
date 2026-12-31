import { h } from './dom.ts';
import { t, translate } from './i18n.ts';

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
    throw new Error(t('serverUnreachable'));
  }
  const answer = (await response.json().catch(() => ({ error: t('serverOdd') }))) as T & { error?: string };
  if (!response.ok) throw new Error(translate(answer.error ?? ''));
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
    button.textContent = me.name ?? t('signIn');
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
  } }, h('h2', {}, title), ...content, problem, h('div', { class: 'actions' }, ...buttons, h('button', { type: 'button', onclick: () => dialog.close() }, t('close'))));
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
  const dialog = openDialog(t('signIn'), async () => {
    await call('POST', 'giris', { name: name.value, password: password.value });
    dialog.close();
    done();
  }, [h('label', {}, t('name'), name), h('label', {}, t('password'), password)], [
    h('button', { class: 'primary' }, t('signIn')),
    ...(me.register ? [h('button', { type: 'button', onclick: () => {
      dialog.close();
      register(done);
    } }, t('createAccount'))] : []),
  ]);
}

function register(done: () => void): void {
  const [name, password] = [nameInput(), passwordInput('new-password')];
  const dialog = openDialog(t('createAccount'), async () => {
    await call('POST', 'kayit', { name: name.value, password: password.value });
    dialog.close();
    done();
  }, [
    h('p', {}, t('accountHint')),
    h('label', {}, t('name'), name, h('small', {}, t('nameSeen'))),
    h('label', {}, t('password'), password, h('small', {}, t('passwordRule'))),
  ], [h('button', { class: 'primary' }, t('createAccount'))]);
}

function manage(done: () => void): void {
  const [current, next] = [passwordInput('current-password'), passwordInput('new-password')];
  const dialog = openDialog(me.name!, async () => {
    await call('POST', 'parola', { current: current.value, next: next.value });
    dialog.close();
  }, [
    h('label', {}, t('currentPassword'), current),
    h('label', {}, t('newPassword'), next, h('small', {}, t('passwordNote'))),
  ], [
    h('button', { class: 'primary' }, t('changePassword')),
    h('button', { type: 'button', onclick: async () => {
      await call('POST', 'cikis').catch(() => {});
      dialog.close();
      done();
    } }, t('signOut')),
  ]);
}

export function accountDocuments(): Promise<Listed[]> {
  return me.name ? call<Listed[]>('GET', 'belgeler').catch(() => []) : Promise.resolve([]);
}

const LINK: [Access, string][] = [['none', t('onlyAdded')], ['read', t('linkReads')], ['write', t('linkWrites')]];
const MEMBER: [Access, string][] = [['read', t('reads')], ['write', t('writes')]];

function choice(options: [Access, string][], value: Access, label: string): HTMLSelectElement {
  return h('select', { 'aria-label': label }, ...options.map(([key, text]) => h('option', { value: key, selected: key === value }, text)));
}

/** Bağlantıyı ve belgenin sahibiyse kimin girebileceğini gösterir. `copy` metni yeni bir belgeye taşır. */
export async function openSharing(room: string, copy: () => void): Promise<void> {
  const sharing = await call<Sharing>('GET', `belge/${room}`).catch(() => null);
  const address = h('input', { value: location.href, readonly: true, 'aria-label': t('documentLink'), onfocus: () => address.select() });
  const copied = h('button', { type: 'button', onclick: async () => {
    const done = await navigator.clipboard.writeText(location.href).then(() => true, () => false);
    copied.textContent = done ? t('copied') : t('copyFailed');
    if (!done) address.select();
  } }, t('copy'));
  const link = h('div', { class: 'row' }, address, copied);

  if (!sharing?.mine) {
    const content: HTMLElement[] = [link];
    const buttons: HTMLElement[] = [];
    if (sharing?.state === 'new') content.push(h('p', {}, t('emptyShare')));
    else if (sharing?.owner) content.push(h('p', {}, t('ownerChooses', { name: sharing.owner })));
    else if (sharing) {
      content.push(h('p', {}, t('openToAll')));
      if (me.name) buttons.push(h('button', { type: 'button', onclick: () => {
        dialog.close();
        copy();
      } }, t('copyToAccount')));
    } else content.push(h('p', {}, t('permissionsUnknown')));
    const dialog = openDialog(t('share'), async () => {}, content, buttons);
    return;
  }

  const members = h('ul', { class: 'members' });
  const add = (name: string, access: Access) => {
    const item: HTMLLIElement = h('li', { 'data-name': name }, h('span', {}, name), choice(MEMBER, access, t('memberCan', { name })),
      h('button', { type: 'button', 'aria-label': t('removeMember', { name }), onclick: () => item.remove() }, t('remove')));
    members.append(item);
  };
  for (const { name, access } of sharing.members) add(name, access);
  const everyone = choice(LINK, sharing.link, t('whoEnters'));
  const newcomer = h('input', { maxlength: 32, autocomplete: 'off' });
  const role = choice(MEMBER, 'write', t('whatCan'));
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
    if (remove.textContent === t('deleteDocument')) {
      remove.textContent = t('deleteForGood');
      return;
    }
    await call('DELETE', `belge/${room}`).catch((error: Error) => alert(error.message));
    dialog.close();
  } }, t('deleteDocument'));
  const dialog = openDialog(t('share'), async () => {
    push();
    const list = [...members.children].map((item) => ({ name: (item as HTMLElement).dataset.name, access: item.querySelector('select')!.value }));
    await call('PUT', `belge/${room}`, { link: everyone.value, members: list });
    dialog.close();
  }, [
    link,
    h('label', {}, t('whoEnters'), everyone),
    h('label', { for: 'newcomer' }, t('addPerson')),
    h('div', { class: 'row' }, newcomer, role, h('button', { type: 'button', onclick: push }, t('add'))),
    members,
  ], [h('button', { class: 'primary' }, t('save')), remove]);
  newcomer.id = 'newcomer';
}
