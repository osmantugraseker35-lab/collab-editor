# beraber

[![Test ve yayın](https://github.com/osmantugraseker35-lab/collab-editor/actions/workflows/ci.yml/badge.svg)](https://github.com/osmantugraseker35-lab/collab-editor/actions/workflows/ci.yml)

Birkaç kişinin aynı metni aynı anda yazabildiği düzenleyici. Bağlantı kopunca yazmaya devam edilir; geri gelince herkesin yazdığı birleşir ve bütün kopyalar aynı metne varır.

Birleştirmeyi yapan CRDT hazır kütüphane değil, bu depoda sıfırdan yazıldı.

**[Tarayıcıda dene](https://osmantugraseker35-lab.github.io/collab-editor/)**. Üç kişilik deneyde bağlantıları tek tek kesip sonucu izleyebilirsin.

![Üç kopyalı ağ deneyi](docs/deney.jpg)

*[English summary below.](#english)*

## İndir (Windows)

**[collab-editor.exe](https://github.com/osmantugraseker35-lab/collab-editor/releases/latest/download/collab-editor.exe)**: indirip çift tıkla. Kurulum, hesap ve sunucu ayarı yok, internetsiz çalışır. Belgeler `%LOCALAPPDATA%\osmantugraseker35-lab\beraber` altında, Windows kullanıcına bağlı şifreyle (DPAPI) durur.

Birlikte yazmak için belgede "Paylaş"a bas, katılanın yazacağını ya da yalnız okuyacağını seç ve çıkan kodu karşı tarafa ver. O da kendi collab-editor.exe'sinde "Katıl"a yapıştırır.

- Yalnızca aynı ağdaki (aynı modem ya da Wi-Fi) bilgisayarlar katılabilir. İnternet üzerinden çalışmaz.
- "Paylaş" denene kadar ağda port açılmaz. Açılınca Windows güvenlik duvarı sorabilir, bağlı olduğun ağ için izin vermek gerekir.
- Trafik TLS ile şifrelidir. Katılan, yalnızca parmak izi kodun içindeki sertifikayı kabul eder. Kodu bilen girer, kime verdiğine dikkat et.
- "Paylaşmayı durdur" herkesi keser, eski kod bir daha çalışmaz. Programı kapatıp açınca paylaşım sürer; bilgisayarın ağ adresi değiştiyse yeni kod gerekir.
- Paylaşan kapalıyken katılan yazmayı sürdürür, yeniden bağlanınca yazılanlar birleşir. Paylaşılan belge yalnızca paylaşanın programı açıkken eşitlenir.

Exe imzasız olduğu için Windows ilk açılışta "bilgisayarınızı korudu" uyarısı gösterebilir ("Ek bilgi" > "Yine de çalıştır"). WebView2 gerekir, Windows 11'de hazır gelir. Açılışta güncelleme için GitHub'a bir kez bakar.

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

## 1.0'dan geçiş

`veri` klasöründeki `.log` dosyaları ilk açılışta veritabanına taşınır ve silinir. Bu belgeler sahipsiz gelir, bağlantıyı bilen yazar. Geçmeden önce klasörün bir kopyasını al.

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

## English

A collaborative plain-text editor that keeps working offline, built on a text CRDT written from scratch in TypeScript (YATA ordering equivalent to FugueMax, run-length spans in a counted B-tree, version-vector sync, per-user undo). It ships with a small WebSocket server with accounts and per-document permissions, SQLite storage that acknowledges edits only after `fsync`, multiple processes sharing one folder (`--surec N`), and purging of deleted text within a minute. There is also a [live demo](https://osmantugraseker35-lab.github.io/collab-editor/) where you can cut each replica's connection and watch them converge.

**Windows app:** [collab-editor.exe](https://github.com/osmantugraseker35-lab/collab-editor/releases/latest/download/collab-editor.exe) works offline and keeps documents encrypted with DPAPI. "Paylaş" (share) gives a read-only or read-write invitation code that another collab-editor.exe on the same local network can join over TLS with a pinned certificate; it does not work over the internet. Stopping the share disconnects everyone and invalidates the code. The exe is unsigned. The server encrypts text, titles and names at rest with AES-256-GCM.

Convergence is fuzz-tested against a naive character-by-character reference with reordered, duplicated and lost updates. A separate test kills the server, with one and three processes, mid-write and checks that every acknowledged edit is on disk.

## Lisans

[MIT](LICENSE)
