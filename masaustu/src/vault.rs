//! Kayıtlar. Her anahtar ayrı dosyada, Windows'un DPAPI'siyle şifreli: yalnızca bu kullanıcı açabilir,
//! oynanmış dosya çözülmez.
use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::PathBuf;

use windows_sys::Win32::Foundation::LocalFree;
use windows_sys::Win32::Security::Cryptography::{CRYPT_INTEGER_BLOB, CryptProtectData, CryptUnprotectData};

pub struct Vault(PathBuf);

impl Vault {
    pub fn open(folder: PathBuf) -> io::Result<Vault> {
        fs::create_dir_all(&folder)?;
        Ok(Vault(folder))
    }

    /// Anahtar dosya adı olmadan önce onaltılığa çevrilir, sayfadan gelen ad klasörden çıkamaz.
    fn path(&self, key: &str) -> PathBuf {
        self.0.join(key.bytes().map(|byte| format!("{byte:02x}")).collect::<String>())
    }

    pub fn put(&self, key: &str, value: Option<&str>) -> io::Result<()> {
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
        fs::rename(temporary, path)
    }

    pub fn get(&self, key: &str) -> Option<String> {
        read(&self.path(key))
    }

    /// Sayfaya verilenler. `_` ile başlayanlar kabuğun kendi kayıtlarıdır.
    pub fn all(&self) -> BTreeMap<String, String> {
        let mut entries = BTreeMap::new();
        for file in fs::read_dir(&self.0).into_iter().flatten().flatten() {
            let name = file.file_name();
            let Some(key) = name.to_str().and_then(unhex).filter(|key| !key.starts_with('_')) else { continue };
            if let Some(value) = read(&file.path()) {
                entries.insert(key, value);
            }
        }
        entries
    }
}

fn read(path: &std::path::Path) -> Option<String> {
    String::from_utf8(protect(&fs::read(path).ok()?, false).ok()?).ok()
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
}
