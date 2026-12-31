#[cfg(any(target_os = "macos", target_os = "windows"))]
use std::sync::Mutex;
#[cfg(target_os = "macos")]
use std::{fs::File, io::Read};

use aes::Aes128;
use base64::{Engine, engine::general_purpose::STANDARD};
use cbc::{
    Decryptor, Encryptor,
    cipher::{BlockDecryptMut, BlockEncryptMut, KeyIvInit, block_padding::Pkcs7},
};
#[cfg(windows)]
use keyring::{Entry, Error as KeyringError};
#[cfg(any(target_os = "macos", target_os = "windows"))]
use pbkdf2::pbkdf2_hmac_array;
#[cfg(target_os = "macos")]
use security_framework::passwords::{get_generic_password, set_generic_password};
use serde_json::{Map, Value};
#[cfg(any(target_os = "macos", target_os = "windows"))]
use sha1::Sha1;

#[cfg(any(target_os = "macos", target_os = "windows"))]
use crate::client::lock;

type Key = [u8; 16];

#[cfg(target_os = "macos")]
const LOCKED: &str = "Unlock your Mac Keychain first.";
#[cfg(windows)]
const LOCKED: &str = "Windows Credential Manager is unavailable.";
#[cfg(target_os = "macos")]
const MISSING: i32 = -25300;
const VERSION: &[u8] = b"v10";
#[cfg(any(target_os = "macos", target_os = "windows"))]
const SALT: &[u8] = b"saltysalt";
#[cfg(any(target_os = "macos", target_os = "windows"))]
const ROUNDS: u32 = 1003;
const START: Key = [b' '; 16];

#[cfg(any(target_os = "macos", target_os = "windows"))]
pub struct Vault {
    name: String,
    key: Mutex<Option<Key>>,
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub struct Vault;

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn stretch(password: &[u8]) -> Key {
    pbkdf2_hmac_array::<Sha1, 16>(password, SALT, ROUNDS)
}

fn seal(key: &Key, text: &str) -> String {
    if text.is_empty() {
        return String::new();
    }
    let mut sealed = VERSION.to_vec();
    sealed.extend(
        Encryptor::<Aes128>::new(key.into(), &START.into())
            .encrypt_padded_vec_mut::<Pkcs7>(text.as_bytes()),
    );
    STANDARD.encode(sealed)
}

fn open(key: &Key, sealed: &str) -> Option<String> {
    let sealed = STANDARD.decode(sealed).ok()?;
    let plain = Decryptor::<Aes128>::new(key.into(), &START.into())
        .decrypt_padded_vec_mut::<Pkcs7>(sealed.strip_prefix(VERSION)?)
        .ok()?;
    String::from_utf8(plain).ok()
}

impl Vault {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    pub fn new(name: &str) -> Self {
        Self {
            name: name.into(),
            key: Mutex::new(None),
        }
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    pub fn new(_name: &str) -> Self {
        Self
    }

    #[cfg(target_os = "macos")]
    fn key(&self, create: bool) -> Result<Key, String> {
        let mut kept = lock(&self.key);
        if let Some(key) = *kept {
            return Ok(key);
        }
        let service = format!("{} Safe Storage", self.name);
        let account = format!("{} Key", self.name);
        let password = match get_generic_password(&service, &account) {
            Ok(password) => password,
            Err(error) if create && error.code() == MISSING => {
                let mut bytes = [0; 16];
                File::open("/dev/urandom")
                    .and_then(|mut random| random.read_exact(&mut bytes))
                    .map_err(|error| error.to_string())?;
                let password = STANDARD.encode(bytes).into_bytes();
                set_generic_password(&service, &account, &password).map_err(|_| LOCKED)?;
                password
            }
            Err(_) => return Err(LOCKED.into()),
        };
        Ok(*kept.insert(stretch(&password)))
    }

    #[cfg(windows)]
    fn key(&self, create: bool) -> Result<Key, String> {
        let mut kept = lock(&self.key);
        if let Some(key) = *kept {
            return Ok(key);
        }
        let service = format!("{} Safe Storage", self.name);
        let account = format!("{} Key", self.name);
        let entry = Entry::new(&service, &account).map_err(|_| LOCKED)?;
        let password = match entry.get_password() {
            Ok(password) => password.into_bytes(),
            Err(KeyringError::NoEntry) if create => {
                let mut bytes = [0; 16];
                getrandom::fill(&mut bytes).map_err(|error| error.to_string())?;
                let password = STANDARD.encode(bytes);
                entry.set_password(&password).map_err(|_| LOCKED)?;
                password.into_bytes()
            }
            Err(_) => return Err(LOCKED.into()),
        };
        Ok(*kept.insert(stretch(&password)))
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    fn key(&self, _create: bool) -> Result<Key, String> {
        Err("System credential vault is not wired on this platform yet.".into())
    }

    pub fn seal(&self, text: &str) -> Result<String, String> {
        Ok(seal(&self.key(true)?, text))
    }

    pub fn open(&self, sealed: &str) -> Option<String> {
        open(&self.key(false).ok()?, sealed)
    }

    pub fn open_all(&self, list: &[String]) -> Value {
        list.iter()
            .filter_map(|sealed| Some((sealed.clone(), self.open(sealed)?.into())))
            .collect::<Map<_, _>>()
            .into()
    }
}

#[cfg(test)]
mod tests {
    #[cfg(target_os = "macos")]
    use security_framework::passwords::delete_generic_password;
    #[cfg(target_os = "macos")]
    use serde_json::json;

    #[cfg(target_os = "macos")]
    use super::Vault;
    use super::{open, seal, stretch};

    const FROM_ELECTRON: [(&str, &str); 3] = [
        ("sk-or-test", "djEw1BIlHiYdtJFPvh99VUuSnA=="),
        (
            "sixteen bytes ok",
            "djEwKAieIWnniL9V7lsgduDuudQ2rnFun/VRrPVHkifuqTw=",
        ),
        (
            "Zażółć 🦭 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
            "djEwlK+OndSag8PBw59Yx9R2orajZ3eTwkZiC/7uora/RHhwBQh+QCW+EkLCSEMlDXjgbnMLdYkQx49F5YKMPVHpWw==",
        ),
    ];

    #[test]
    fn electron_and_rust_open_each_others_secrets() {
        let key = stretch(b"mock_password");
        for (plain, sealed) in FROM_ELECTRON {
            assert_eq!(open(&key, sealed).as_deref(), Some(plain));
            assert_eq!(seal(&key, plain), sealed);
        }
        assert_eq!(seal(&key, ""), "");
    }

    #[test]
    fn a_wrong_key_or_damaged_secret_opens_nothing() {
        let (_, sealed) = FROM_ELECTRON[0];
        assert_eq!(open(&stretch(b"another"), sealed), None);
        for broken in [
            "",
            "djEw",
            "not base64!",
            "djEw1BIlHiYdtJFPvh99VUuS",
            "AAAA",
        ] {
            assert_eq!(open(&stretch(b"mock_password"), broken), None);
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "writes a test item to the login Keychain"]
    fn a_key_made_once_is_found_again() -> Result<(), String> {
        let name = format!("Blackseal Test {}", std::process::id());
        let sealed = Vault::new(&name).seal("secret");
        let opened = sealed
            .as_ref()
            .map(|sealed| Vault::new(&name).open_all(&[sealed.clone(), "AAAA".into()]));
        delete_generic_password(&format!("{name} Safe Storage"), &format!("{name} Key"))
            .map_err(|error| error.to_string())?;
        assert_eq!(opened, Ok(json!({ sealed.clone()?: "secret" })));
        assert_eq!(Vault::new(&name).open(&sealed?), None);
        Ok(())
    }
}
