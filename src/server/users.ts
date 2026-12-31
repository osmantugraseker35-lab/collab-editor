import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import { Accounts, keyOf, Refused, type User } from './accounts.ts';
import { Store } from './store.ts';

const HELP = `Kullanım: npm run kullanici -- <komut> [ad] [--veri klasör]

  liste         hesaplar ve belge sayıları
  ekle <ad>     hesap açar, geçici parolasını yazar
  parola <ad>   yeni geçici parola verir, oturumlarını kapatır
  sil <ad>      hesabı siler. Belgesi varsa --evet ister, belgeleri de silinir

Sunucu çalışırken de kullanılabilir.`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { veri: { type: 'string', default: process.env.VERI ?? 'veri' }, evet: { type: 'boolean', default: false } },
});
const [command, ...words] = positionals;
const name = words.join(' ');
const store = new Store(values.veri, keyOf);
const accounts = new Accounts(store, true);

function mustFind(): User {
  const user = accounts.find(name);
  if (!user) throw new Refused(404, `"${name}" adında bir hesap yok.`);
  return user;
}

async function run(): Promise<string> {
  const password = randomBytes(9).toString('base64url');
  if (command === 'liste') {
    return accounts.list().map((user) => `${user.name}\t${user.documents} belge`).join('\n') || 'Hesap yok.';
  }
  if (command === 'ekle' && name) {
    const user = await accounts.register(name, password);
    return `${user.name} eklendi. Geçici parolası: ${password}`;
  }
  if (command === 'parola' && name) {
    const user = mustFind();
    await accounts.setPassword(user.id, password);
    return `${user.name} için geçici parola: ${password}`;
  }
  if (command === 'sil' && name) {
    const user = mustFind();
    const { documents } = accounts.list().find((other) => other.name === user.name)!;
    if (documents > 0 && !values.evet) throw new Refused(409, `${user.name} hesabının ${documents} belgesi var, onlar da silinir. Eminsen --evet ekle.`);
    await accounts.remove(user);
    return `${user.name} silindi.`;
  }
  process.exitCode = 2;
  return HELP;
}

try {
  console.log(await run());
} catch (error) {
  if (!(error instanceof Refused)) throw error;
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await store.close();
}
