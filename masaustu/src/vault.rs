//! Kayıtlar. Her anahtar ayrı dosyada, Windows'un DPAPI'siyle şifreli: yalnızca bu kullanıcı açabilir,
//! oynanmış dosya çözülmez.
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use windows_sys::Win32::Foundation::LocalFree;
use windows_sys::Win32::Security::Cryptography::{CRYPT_INTEGER_BLOB, CryptProtectData, CryptUnprotectData};

pub struct Vault {
    folder: PathBuf,
    records: Mutex<Records>,
}

#[derive(Default)]
struct Records {
    /// Bu açılışta okunmuş ya da yazılmış olanlar, her yazmada yeniden çözülmez.
    known: HashSet<String>,
    /// Dosyasına ulaşılamayanlar. İçeriği görülmediği için üstüne yazılmaz.
    unread: HashSet<String>,
    /// Son yazması diske inmeyenler.
    failed: HashSet<String>,
    set_aside: bool,
}

impl Vault {
    pub fn open(folder: PathBuf) -> io::Result<Vault> {
        fs::create_dir_all(&folder)?;
        Ok(Vault { folder, records: Mutex::default() })
    }

    /// Anahtar dosya adı olmadan önce onaltılığa çevrilir, sayfadan gelen ad klasörden çıkamaz.
    fn path(&self, key: &str) -> PathBuf {
        self.folder.join(key.bytes().map(|byte| format!("{byte:02x}")).collect::<String>())
    }

    /// Çözülemeyen dosya kenara alınır ve kayıt yokmuş gibi davranılır. Kenara alınamazsa hata döner,
    /// böylece üstüne de yazılmaz.
    fn load(&self, key: &str, records: &mut Records) -> io::Result<Option<String>> {
        let path = self.path(key);
        let sealed = match fs::read(&path) {
            Ok(sealed) => sealed,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error),
        };
        if let Some(value) = protect(&sealed, false).ok().and_then(|data| String::from_utf8(data).ok()) {
            records.known.insert(key.to_owned());
            records.unread.remove(key);
            return Ok(Some(value));
        }
        let now = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |time| time.as_nanos());
        fs::rename(&path, path.with_extension(format!("bozuk-{now}")))?;
        records.known.remove(key);
        records.set_aside = true;
        Ok(None)
    }

    pub fn put(&self, key: &str, value: Option<&str>) -> io::Result<()> {
        let mut records = self.records.lock().unwrap();
        let result = self.write(key, value, &mut records);
        if result.is_ok() {
            records.failed.remove(key);
        } else {
            records.failed.insert(key.to_owned());
        }
        result
    }

    /// Anahtarın son yazması diske indi mi?
    pub fn saved(&self, key: &str) -> bool {
        !self.records.lock().unwrap().failed.contains(key)
    }

    fn write(&self, key: &str, value: Option<&str>, records: &mut Records) -> io::Result<()> {
        if records.unread.contains(key) {
            return Err(io::Error::other("record could not be read, not overwritten"));
        }
        if !records.known.contains(key) {
            self.load(key, records)?;
        }
        let path = self.path(key);
        let Some(value) = value else {
            return match fs::remove_file(path) {
                Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
                _ => Ok(()),
            };
        };
        let temporary = path.with_extension("yeni");
        let sealed = protect(value.as_bytes(), true)?;
        let mut file = fs::File::create(&temporary)?;
        io::Write::write_all(&mut file, &sealed)?;
        file.sync_all()?;
        fs::rename(temporary, path)?;
        records.known.insert(key.to_owned());
        Ok(())
    }

    pub fn get(&self, key: &str) -> Option<String> {
        self.load(key, &mut self.records.lock().unwrap()).ok().flatten()
    }

    /// Sayfaya verilecek kayıtlar; `_` ile başlayanlar kabuğundur. Kenara alınan olduysa `_bozuk` eklenir.
    pub fn all(&self) -> BTreeMap<String, String> {
        let mut records = self.records.lock().unwrap();
        let mut entries = BTreeMap::new();
        for file in fs::read_dir(&self.folder).into_iter().flatten().flatten() {
            let Some(key) = file.file_name().to_str().and_then(unhex).filter(|key| !key.starts_with('_')) else { continue };
            match self.load(&key, &mut records) {
                Ok(Some(value)) => drop(entries.insert(key, value)),
                Ok(None) => {}
                Err(_) => drop(records.unread.insert(key)),
            }
        }
        if records.set_aside {
            entries.insert("_bozuk".to_owned(), "1".to_owned());
        }
        entries
    }
}

fn unhex(name: &str) -> Option<String> {
    if name.len() % 2 != 0 || !name.is_ascii() {
        return None;
    }
    let bytes = (0..name.len()).step_by(2).map(|at| u8::from_str_radix(&name[at..at + 2], 16).ok());
    String::from_utf8(bytes.collect::<Option<Vec<u8>>>()?).ok()
}

fn protect(data: &[u8], seal: bool) -> io::Result<Vec<u8>> {
    let input = CRYPT_INTEGER_BLOB { cbData: u32::try_from(data.len()).map_err(io::Error::other)?, pbData: data.as_ptr().cast_mut() };
    let mut output = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
    unsafe {
        let done = if seal {
            CryptProtectData(&input, std::ptr::null(), std::ptr::null(), std::ptr::null(), std::ptr::null(), 0, &mut output)
        } else {
            CryptUnprotectData(&input, std::ptr::null_mut(), std::ptr::null(), std::ptr::null(), std::ptr::null(), 0, &mut output)
        };
        if done == 0 {
            return Err(io::Error::last_os_error());
        }
        let result = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        LocalFree(output.pbData.cast());
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use std::os::windows::fs::OpenOptionsExt;

    use super::*;

    #[test]
    fn disk_holds_no_plain_text_and_tampering_fails() {
        let folder = std::env::temp_dir().join(format!("beraber-kayit-{}", std::process::id()));
        let vault = Vault::open(folder.clone()).unwrap();
        vault.put("a", Some("gizli metin")).unwrap();
        vault.put("_b", Some("kabuk")).unwrap();
        assert_eq!(vault.get("a").as_deref(), Some("gizli metin"));
        assert_eq!(vault.all().keys().collect::<Vec<_>>(), ["a"]);
        let path = vault.path("a");
        let mut bytes = fs::read(&path).unwrap();
        assert!(!bytes.windows(5).any(|part| part == b"gizli"));
        *bytes.last_mut().unwrap() ^= 1;
        fs::write(&path, bytes).unwrap();
        assert_eq!(vault.get("a"), None);
        fs::remove_dir_all(folder).unwrap();
    }

    fn aside(folder: &std::path::Path) -> Vec<Vec<u8>> {
        let files = fs::read_dir(folder).unwrap().flatten();
        files.filter(|file| file.file_name().to_string_lossy().contains(".bozuk-")).map(|file| fs::read(file.path()).unwrap()).collect()
    }

    #[test]
    fn record_locked_at_start_is_writable_after_it_is_read() {
        let folder = std::env::temp_dir().join(format!("beraber-kilitli-{}", std::process::id()));
        Vault::open(folder.clone()).unwrap().put("a", Some("eski")).unwrap();
        let vault = Vault::open(folder.clone()).unwrap();
        let lock = fs::OpenOptions::new().read(true).share_mode(0).open(vault.path("a")).unwrap();
        assert!(vault.all().is_empty());
        assert!(vault.put("a", Some("yeni")).is_err());
        drop(lock);
        assert_eq!(vault.get("a").as_deref(), Some("eski"));
        vault.put("a", Some("yeni")).unwrap();
        assert_eq!(vault.get("a").as_deref(), Some("yeni"));
        fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn unreadable_record_is_set_aside_and_never_overwritten() {
        for (name, touch) in [("oku", 0), ("yaz", 1), ("hepsi", 2)] {
            let folder = std::env::temp_dir().join(format!("beraber-bozuk-{name}-{}", std::process::id()));
            let vault = Vault::open(folder.clone()).unwrap();
            fs::write(vault.path("a"), b"cozulemeyen").unwrap();
            match touch {
                0 => assert_eq!(vault.get("a"), None),
                1 => vault.put("a", Some("yeni")).unwrap(),
                _ => assert!(vault.all().contains_key("_bozuk")),
            }
            assert_eq!(aside(&folder), [b"cozulemeyen".to_vec()]);
            assert!(vault.all().contains_key("_bozuk"));
            fs::remove_dir_all(folder).unwrap();
        }
    }
}
