# Collab Editor

A plain-text editor where several people write the same text at once, even when the connection drops.

**[Open in the browser](https://osmantugraseker35-lab.github.io/collab-editor/?lang=en)** · **[Download for Windows](https://github.com/osmantugraseker35-lab/collab-editor/releases/latest/download/collab-editor.exe)**

English · [Türkçe](#türkçe)

![Collab Editor](docs/screenshot-en.webp)

[![Tests and deploy](https://github.com/osmantugraseker35-lab/collab-editor/actions/workflows/ci.yml/badge.svg)](https://github.com/osmantugraseker35-lab/collab-editor/actions/workflows/ci.yml)

A plain-text editor where several people write the same text at once. You keep writing when the connection drops; when it returns, everyone's changes are merged and all copies reach the same text. In Turkish the app is called beraber.

The merging is done by a CRDT written from scratch in this repository, not by a library. In the three-person demo in the browser you can cut each connection and watch the result.

## Download (Windows)

**[collab-editor.exe](https://github.com/osmantugraseker35-lab/collab-editor/releases/latest/download/collab-editor.exe)**: download and double-click. No installer, account or server setup, and it works without internet. Documents are stored under `%LOCALAPPDATA%\osmantugraseker35-lab\beraber`, encrypted with a key tied to your Windows user (DPAPI).

To write together, press "Share" in a document, choose whether the other person may write or only read, and give them the code. They press "Join" in their own collab-editor.exe and paste it.

- Only computers on the same network (same router or Wi-Fi) can join. It does not work over the internet.
- No port is opened until you press "Share". Windows Firewall may then ask; allow it for the network you are on.
- Traffic is encrypted with TLS. The guest accepts only the certificate whose fingerprint is in the code. Anyone with the code can join, so mind whom you give it to.
- "Stop sharing" disconnects everyone and the old code stops working. Sharing survives a restart; if the computer's network address changed you need a new code.
- While the host is closed the guest can keep writing; the changes merge on reconnect. A shared document syncs only while the host's program is open.

The exe is unsigned, so Windows may warn on first start ("More info" > "Run anyway"). It needs WebView2, which Windows 11 includes. On start it checks GitHub once for an update.

If you use 2.2.0, download the new exe once by hand: that version does not know the new file name and cannot update itself. Your documents stay where they are.

The program and the page open in English; the "Türkçe" button next to the theme button switches, and the choice is remembered. Adding `?lang=tr` to the link also works.

## Running the server

Node 24 or newer.

```sh
npm ci
npm run build
npm start
```

This serves `http://127.0.0.1:8080`. "New document" makes a random address. "History" shows the earlier states gathered in that browser; going back to one is an edit you can undo.

| Option | Environment variable | Default | |
| --- | --- | --- | --- |
| `--port` | `PORT` | `8080` | |
| `--host` | `HOST` | `127.0.0.1` | |
| `--veri` | `VERI` | `veri` | folder for documents and accounts |
| `--surec` | `SUREC` | `1` | number of processes on the same port |
| `--sinir` | `SINIR` | none | size limit of one document in MB |
| `--ileti-siniri` | `ILETI_SINIRI` | 64 | largest single message in MB, at least 33; a bigger document syncs in several messages |
| `--ileti-suresi` | `ILETI_SURESI` | 60 | seconds to wait for the next piece of a message |
| `--bekleyen-siniri` | `BEKLEYEN_SINIRI` | 4 | MB held per connection for changes that arrived out of order |
| `--kayit` | `KAYIT` | `acik` | `kapali` disables sign-up from the page |
| `--misafir` | `MISAFIR` | `acik` | `kapali` disables new documents without an account |
| `--vekil` | `VEKIL=1` | off | trust `X-Forwarded-For` and `X-Forwarded-Proto` from a reverse proxy |

The live page has no server or accounts: the demo runs inside the page, and documents sync only between tabs of one browser.

## Accounts and permissions

A document made with an account is open only to its owner, who can add other accounts as readers or writers from the "Share" window, or let anyone with the link read or write. A document made without an account is open to anyone with the link. Permission changes apply to open connections at once.

Passwords are stored with scrypt, and repeated wrong sign-ins are refused for a while. There is no password reset on the page; the administrator does it:

```sh
npm run kullanici -- liste
npm run kullanici -- ekle <name>
npm run kullanici -- parola <name>
npm run kullanici -- sil <name>
```

`ekle` (add) and `parola` (reset) print a temporary password. `sil` (delete) asks for `--evet` if the account owns documents, and deletes them too. If the server uses another folder, give `--veri` to the command as well. They can be used while the server runs. These commands print Turkish.

## More than one process

`npm start -- --surec 4` runs four processes on one port and replaces one that dies. Servers started separately can share the same `--veri` folder too. The processes pass updates and cursors to each other through the SQLite files in that folder.

## Deleted text

The server does not keep deleted text, only its length. Text that was written and then deleted leaves the document record and the database files within a minute.

## Encryption on disk

Document text, titles, account and cursor names are written to SQLite encrypted with AES-256-GCM. The key comes from the `BERABER_DB_KEY` environment variable, or from the `anahtar` file in the data folder. If the key is lost the records cannot be opened, so back it up too. Since the key file sits next to the data, whoever takes the whole folder can read it; if you do not want that, use `BERABER_DB_KEY`. An old database is encrypted on first start.

## Size limit

There is no default limit on document size; in practice memory and disk decide. A large document is carried in pieces over the network and in the database. Measured in Firefox with 20 MB of text: the document opens in 1.3 to 1.8 seconds and a typed letter appears within 17 ms. Larger ones were not tried in a browser.

On a public server set `--sinir`, or someone with write permission can fill the server's memory. A document at the limit can be read and shortened; writing continues once it is shorter.

## Broken and excessive data

A bad or oversized message closes only the connection that sent it. Changes waiting for earlier ones are held per connection and dropped when it closes. A record that cannot be read is set aside, never overwritten, and the program says so. An invitation code opens its own copy; it cannot open one of your documents. While sharing, a connection has ten seconds to present its key and one address gets a limited number of connections.

## Moving from 1.0

The `.log` files in the `veri` folder are moved into the database on first start and deleted. If a file is damaged, what can be recovered is taken, the original log is kept encrypted as `.log.sifreli` and the server says so. These documents arrive without an owner, so anyone with the link can write. Copy the folder before you move.

## How it works

**Order.** Every character has an identity that never changes: author and sequence number. An inserted character carries who was on its left and right when it was written. Concurrent insertions at the same place are ordered by a YATA variant that gives the same result as [Fugue](https://arxiv.org/abs/2305.00583), so two people's sentences never interleave, even if typed backwards.

**Deletion.** A deleted character stays in place, only invisible. Someone who was offline may have written next to it.

**Storage.** Characters typed one after another stay in one piece. The pieces live in a B-tree that knows the visible and total character counts below it, so lookups by position and identity are logarithmic.

**Sync.** A copy says how many operations it has seen from each author and the other side sends what is missing. Updates can be lost, repeated or arrive in reverse order; an operation with something missing waits until it arrives.

**Undo.** It undoes only your own writing and does not touch anyone else's.

**Server.** Updates are written to SQLite (`node:sqlite`, WAL). "Saved" appears after the update reached the disk with `fsync`. A record that has grown or still holds deleted text is replaced by a summary of the document. Incoming data is not passed on as is: the operations that really entered the document are encoded again and sent, so broken data drops only its sender. The browser also keeps its own copy in IndexedDB.

Code map: [src/crdt](src/crdt) merging and format, [src/sync](src/sync) network-independent sync, [src/server](src/server) server, [src/web](src/web) interface. The text box is [CodeMirror 6](https://codemirror.net/).

## Tests

```sh
npm test
```

- **Convergence:** 2 to 5 copies write, delete and undo at random; updates arrive shuffled, repeated and incomplete. At the end all must hold the same text, and it must equal what a plain character-by-character version of the same rule gives ([test/reference.ts](test/reference.ts)). Each run tries 400 seeds; `TOHUM=10000` raises it.
- **Server:** the server, with one and three processes, is killed eight times while writing. Every operation reported as "saved" must be on disk. Accounts, permissions, deletion, the size limit and processes sharing a folder are tested here too.
- **Broken data:** 3,000 randomly corrupted updates are either rejected or leave the document consistent.

## Measurements

200,000 edits, a result of 156,065 characters. i5-11400F, Node 26, the same edits with [Yjs](https://github.com/yjs/yjs) 13.6.33:

| | beraber | Yjs |
| --- | ---: | ---: |
| Writing | 150 ms | 619 ms |
| Applying updates one by one | 299 ms | 680 ms |
| Opening from storage | 44 ms | 33 ms |
| Stored size | 472 KB | 778 KB |

The edits are not a real typing record; they were generated to resemble one. Yjs supports more than plain text (rich text, arrays, maps); the comparison is for plain text only. Run it again with `npm run bench`.

## Limits

- Plain text only.
- The processes must be on the same machine, and the data folder cannot be on a network drive. If the machine goes, everything goes; backups are up to you.
- It does not do TLS. To expose it to the internet, put a reverse proxy that provides TLS in front and pass `--vekil`.
- Deleted text can remain in backups, in other people's open browsers and in the history in the browser.
- Author colours are not signed; do not rely on who wrote what.

## License

[MIT](LICENSE)

---

# Türkçe

Bağlantı kopsa bile birkaç kişinin aynı metni birlikte yazabildiği düzenleyici.

**[Tarayıcıda aç](https://osmantugraseker35-lab.github.io/collab-editor/?lang=tr)** · **[Windows için indir](https://github.com/osmantugraseker35-lab/collab-editor/releases/latest/download/collab-editor.exe)**

[English](#collab-editor) · Türkçe

![Collab Editor, Türkçe arayüz](docs/screenshot-tr.webp)

Birkaç kişinin aynı metni aynı anda yazabildiği düzenleyici. Bağlantı kopunca yazmaya devam edilir; geri gelince herkesin yazdığı birleşir ve bütün kopyalar aynı metne varır.

Birleştirmeyi yapan CRDT hazır kütüphane değil, bu depoda sıfırdan yazıldı.

**[Tarayıcıda dene](https://osmantugraseker35-lab.github.io/collab-editor/?lang=tr)**. Üç kişilik deneyde bağlantıları tek tek kesip sonucu izleyebilirsin.

## İndir (Windows)

**[collab-editor.exe](https://github.com/osmantugraseker35-lab/collab-editor/releases/latest/download/collab-editor.exe)**: indirip çift tıkla. Kurulum, hesap ve sunucu ayarı yok, internetsiz çalışır. Belgeler `%LOCALAPPDATA%\osmantugraseker35-lab\beraber` altında, Windows kullanıcına bağlı şifreyle (DPAPI) durur.

Birlikte yazmak için belgede "Paylaş"a bas, katılanın yazacağını ya da yalnız okuyacağını seç ve çıkan kodu karşı tarafa ver. O da kendi collab-editor.exe'sinde "Katıl"a yapıştırır.

- Yalnızca aynı ağdaki (aynı modem ya da Wi-Fi) bilgisayarlar katılabilir. İnternet üzerinden çalışmaz.
- "Paylaş" denene kadar ağda port açılmaz. Açılınca Windows güvenlik duvarı sorabilir, bağlı olduğun ağ için izin vermek gerekir.
- Trafik TLS ile şifrelidir. Katılan, yalnızca parmak izi kodun içindeki sertifikayı kabul eder. Kodu bilen girer, kime verdiğine dikkat et.
- "Paylaşmayı durdur" herkesi keser, eski kod bir daha çalışmaz. Programı kapatıp açınca paylaşım sürer; bilgisayarın ağ adresi değiştiyse yeni kod gerekir.
- Paylaşan kapalıyken katılan yazmayı sürdürür, yeniden bağlanınca yazılanlar birleşir. Paylaşılan belge yalnızca paylaşanın programı açıkken eşitlenir.

Exe imzasız olduğu için Windows ilk açılışta "bilgisayarınızı korudu" uyarısı gösterebilir ("Ek bilgi" > "Yine de çalıştır"). WebView2 gerekir, Windows 11'de hazır gelir. Açılışta güncelleme için GitHub'a bir kez bakar.

2.2.0'ı kullanıyorsan yeni exe'yi bir kez elle indir: o sürüm yeni dosya adını tanımadığı için kendini güncelleyemez. Belgelerin yerinde kalır.

Program ve sayfa İngilizce açılır; tema düğmesinin yanındaki "Türkçe" düğmesiyle değişir, seçim hatırlanır. Bağlantıya `?lang=tr` eklemek de olur.

## Çalıştırma

Node 24 ya da üstü gerekir.

```sh
npm ci
npm run build
npm start
```

`http://127.0.0.1:8080` açılır. "Yeni belge" rastgele bir adres üretir. "Geçmiş" belgenin o tarayıcıda biriken eski hâllerini gösterir, eskisine dönmek de geri alınabilen bir düzenlemedir.

| Seçenek | Ortam değişkeni | Varsayılan | |
| --- | --- | --- | --- |
| `--port` | `PORT` | `8080` | |
| `--host` | `HOST` | `127.0.0.1` | |
| `--veri` | `VERI` | `veri` | belgelerin ve hesapların klasörü |
| `--surec` | `SUREC` | `1` | aynı portta çalışan süreç sayısı |
| `--sinir` | `SINIR` | yok | bir belgenin MB cinsinden sınırı |
| `--ileti-siniri` | `ILETI_SINIRI` | 64 | tek iletinin MB cinsinden sınırı, en az 33; büyük belge birden çok iletiyle eşitlenir |
| `--ileti-suresi` | `ILETI_SURESI` | 60 | iletinin sonraki parçası için beklenen saniye |
| `--bekleyen-siniri` | `BEKLEYEN_SINIRI` | 4 | sırasız gelen değişiklikler için bağlantı başına MB |
| `--kayit` | `KAYIT` | `acik` | `kapali` ise sayfadan hesap açılamaz |
| `--misafir` | `MISAFIR` | `acik` | `kapali` ise hesapsız yeni belge açılamaz |
| `--vekil` | `VEKIL=1` | kapalı | ters vekilin `X-Forwarded-For` ve `X-Forwarded-Proto` başlıklarına güvenir |

Yukarıdaki canlı sayfada sunucu ve hesap yok: üç kişilik deney sayfanın içinde çalışır, belgeler de yalnızca aynı tarayıcının sekmeleri arasında eşitlenir.

## Hesaplar ve yetkiler

Hesapla açılan belge yalnızca sahibine açıktır. Sahibi "Paylaş" penceresinden başka hesapları okur ya da yazar olarak ekler, istersen bağlantıyı bilen herkese okuma ya da yazma izni verir. Hesapsız açılan belge bağlantıyı bilen herkese açıktır. Yetki değişince açık bağlantılar da hemen buna uyar.

Parolalar scrypt ile saklanır, art arda yanlış girişler bir süre reddedilir. Sayfadan parola sıfırlama yok, yönetici komutla yapar:

```sh
npm run kullanici -- liste
npm run kullanici -- ekle <ad>
npm run kullanici -- parola <ad>
npm run kullanici -- sil <ad>
```

`ekle` ve `parola` geçici bir parola yazar. `sil`, hesabın belgesi varsa `--evet` ister ve belgeleri de siler. Sunucu başka klasör kullanıyorsa komuta da `--veri` ver. Sunucu çalışırken kullanılabilirler.

## Birden çok süreç

`npm start -- --surec 4` aynı portta dört süreç çalıştırır, ölenin yerine yenisini açar. Aynı `--veri` klasörünü ayrı ayrı başlatılan sunucular da paylaşabilir. Süreçler güncellemeleri ve imleçleri bu klasördeki SQLite dosyaları üzerinden birbirine iletir.

## Silinen metin

Sunucu silinen metni tutmaz, yalnızca uzunluğunu bilir. Yazılıp sonra silinen metin en geç bir dakikada belgenin kaydından ve veritabanı dosyalarından çıkar.

## Diskte şifreleme

Sunucu belge metnini, başlıkları, hesap ve imleç adlarını SQLite'a AES-256-GCM ile şifreli yazar. Anahtar `BERABER_DB_KEY` ortam değişkeninden, o yoksa veri klasöründeki `anahtar` dosyasından gelir. Anahtar kaybolursa kayıtlar açılamaz, yedeğe onu da al. Dosyadaki anahtar verinin yanında durduğu için klasörün tamamını ele geçiren okur; bunu istemiyorsan `BERABER_DB_KEY` kullan. Eski veritabanı ilk açılışta şifrelenir.

## Boyut sınırı

Belge boyutunun varsayılan sınırı yok, pratikte bellek ve disk belirler. Büyük belge ağda ve veritabanında parça parça taşınır. Firefox'ta 20 MB metinle ölçülen: belge 1,3 ile 1,8 saniyede açılır, yazılan harf 17 ms içinde ekrana gelir. Daha büyüğü tarayıcıda denenmedi.

Herkese açık sunucuda `--sinir` ver, yoksa yazma izni olan biri sunucunun belleğini doldurabilir. Sınıra gelen belge okunur ve kısaltılabilir; kısaldıktan sonra yazmaya devam edilir.

## Hatalı ve aşırı veri

Bozuk ya da sınırı aşan ileti yalnızca gönderenin bağlantısını kapatır. Öncesi eksik olduğu için bekleyen değişiklikler bağlantı başına tutulur, bağlantı kopunca atılır. Okunamayan kayıt kenara alınır, üzerine yazılmaz ve program bunu söyler. Davet kodu kendine ait bir kopya açar, senin belgelerinden birini açamaz. Paylaşım açıkken bağlantının anahtarını göstermek için on saniyesi vardır ve bir adresten sınırlı sayıda bağlantı alınır.

## 1.0'dan geçiş

`veri` klasöründeki `.log` dosyaları ilk açılışta veritabanına taşınır ve silinir. Bozuk bir yer varsa kurtarılabilenler alınır, günlüğün aslı şifreli olarak `.log.sifreli` adıyla kalır ve sunucu bunu yazar. Bu belgeler sahipsiz gelir, bağlantıyı bilen yazar. Geçmeden önce klasörün bir kopyasını al.

## Nasıl çalışıyor

**Sıra.** Her karakterin değişmeyen bir kimliği var: yazar ve sıra numarası. Eklenen karakter, yazıldığı anda solunda ve sağında kimin durduğunu taşır. Aynı yere aynı anda yazılanların sırasını YATA'nın [Fugue](https://arxiv.org/abs/2305.00583) ile aynı sonucu veren hâli belirler; iki kişinin cümlesi, sondan başa yazılmış olsa bile iç içe geçmez.

**Silme.** Silinen karakter yerinde kalır, yalnızca görünmez olur. Biri çevrimdışıyken onun yanına yazmış olabilir.

**Saklama.** Art arda yazılan karakterler tek parçada durur. Parçalar, altındaki görünen ve toplam karakter sayısını bilen bir B ağacındadır, konum ve kimlik aramaları logaritmiktir.

**Eşitleme.** Kopya, her yazardan kaç işlem gördüğünü söyler, karşı taraf eksikleri yollar. Güncellemeler kaybolabilir, tekrarlanabilir ya da ters sırada gelebilir; eksiği olan işlem, eksiği tamamlanana kadar bekler.

**Geri alma.** Yalnızca kendi yazdığını geri alır, başkasının yazdığına dokunmaz.

**Sunucu.** Güncellemeleri SQLite'a (`node:sqlite`, WAL) yazar. "Kaydedildi" yazısı güncelleme `fsync` ile diske indikten sonra çıkar. Büyüyen ya da içinde silinmiş metin kalan kaydın yerine belgenin özeti konur. Gelen veri olduğu gibi dağıtılmaz: belgeye gerçekten giren işlemler yeniden kodlanıp öyle gönderilir, bozuk veri yalnızca göndereni düşürür. Tarayıcı ayrıca kendi kopyasını IndexedDB'de tutar.

Kod haritası: [src/crdt](src/crdt) birleştirme ve biçim, [src/sync](src/sync) ağdan bağımsız eşitleme, [src/server](src/server) sunucu, [src/web](src/web) arayüz. Arayüzdeki metin kutusu [CodeMirror 6](https://codemirror.net/).

## Testler

```sh
npm test
```

- **Yakınsama:** 2 ile 5 arası kopya rastgele yazar, siler, geri alır; güncellemeler karışık sırada, tekrarlı ve eksik ulaşır. Sonunda hepsi aynı metinde olmalı, metin de aynı kuralın harf harf çalışan sade hâliyle ([test/reference.ts](test/reference.ts)) aynı çıkmalı. Her koşuda 400 tohum denenir, `TOHUM=10000` ile artırılır.
- **Sunucu:** Sunucu, bir ve üç süreçle, yazarken sekiz kez zorla öldürülür. "Kaydedildi" denmiş her işlem diskte bulunmalı. Hesaplar, yetkiler, silme, boyut sınırı ve aynı klasörü paylaşan süreçler de burada denenir.
- **Bozuk veri:** Rastgele bozulmuş 3.000 güncelleme ya reddedilir ya da belgeyi tutarlı bırakır.

## Ölçüm

200.000 düzenleme, 156.065 karakterlik sonuç. i5-11400F, Node 26, [Yjs](https://github.com/yjs/yjs) 13.6.33 ile aynı düzenlemeler:

| | beraber | Yjs |
| --- | ---: | ---: |
| Yazma | 150 ms | 619 ms |
| Güncellemeleri harf harf alma | 299 ms | 680 ms |
| Kayıttan açma | 44 ms | 33 ms |
| Kayıt boyu | 472 KB | 778 KB |

Düzenlemeler gerçek bir yazım kaydı değil, ona benzetilerek üretildi. Yjs düz metinden fazlasını destekler (biçimli metin, dizi, harita), karşılaştırma yalnızca düz metin içindir. `npm run bench` ile tekrarlanabilir.

## Sınırlar

- Yalnızca düz metin.
- Süreçler aynı makinede olmalı, veri klasörü ağ diskinde olamaz. Makine giderse hepsi gider, yedek almak sana kalır.
- TLS yapmaz. İnternete açacaksan önüne TLS'i sağlayan bir ters vekil koy ve `--vekil` ver.
- Silinen metin yedeklerde, başkalarının açık tarayıcılarında ve tarayıcıdaki geçmişte kalabilir.
- Yazar renkleri imzalı değildir, kimin yazdığı bilgisine güvenme.

## License / Lisans

[MIT](LICENSE)
