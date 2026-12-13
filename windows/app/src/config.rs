//! This PC's connection: the drive's address, its key (encrypted for this Windows user with DPAPI),
//! and the last change seen. %LOCALAPPDATA%\CompanyDrive\config.json
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use windows::Win32::{
    Foundation::{HLOCAL, LocalFree},
    Security::Cryptography::{CRYPT_INTEGER_BLOB, CryptProtectData, CryptUnprotectData},
};

#[derive(Default, Serialize, Deserialize)]
pub struct Config {
    pub api_base: String,
    #[serde(default)]
    token_dpapi: String, // hex of the DPAPI-protected key
    #[serde(default)]
    pub latest_change: i64,
    /// The drive's name, for uninstalling (its Start menu shortcut is named after it).
    #[serde(default)]
    pub drive_name: Option<String>,
}

pub fn dir() -> Result<PathBuf, String> {
    let base = std::env::var("LOCALAPPDATA").map_err(|_| "no LOCALAPPDATA")?;
    let dir = PathBuf::from(base).join("CompanyDrive");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

impl Config {
    pub fn load() -> Result<Self, String> {
        let text = std::fs::read_to_string(dir()?.join("config.json")).map_err(|_| "this PC isn't connected yet")?;
        serde_json::from_str(&text).map_err(|e| e.to_string())
    }

    pub fn save(&self) -> Result<(), String> {
        let text = serde_json::to_string_pretty(self).map_err(|e| e.to_string())?;
        std::fs::write(dir()?.join("config.json"), text).map_err(|e| e.to_string())
    }

    pub fn forget() -> Result<(), String> {
        let _ = std::fs::remove_file(dir()?.join("config.json"));
        Ok(())
    }

    pub fn token(&self) -> Result<String, String> {
        let bytes = hex_decode(&self.token_dpapi).ok_or("no key")?;
        String::from_utf8(dpapi(&bytes, false)?).map_err(|e| e.to_string())
    }

    pub fn set_token(&mut self, token: &str) -> Result<(), String> {
        self.token_dpapi = hex_encode(&dpapi(token.as_bytes(), true)?);
        Ok(())
    }
}

fn dpapi(data: &[u8], protect: bool) -> Result<Vec<u8>, String> {
    let input = CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 };
    let mut output = CRYPT_INTEGER_BLOB::default();
    unsafe {
        if protect {
            CryptProtectData(&input, None, None, None, None, 0, &mut output)
        } else {
            CryptUnprotectData(&input, None, None, None, None, 0, &mut output)
        }
        .map_err(|e| format!("couldn't {} the key: {e}", if protect { "protect" } else { "read" }))?;
        let out = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        let _ = LocalFree(Some(HLOCAL(output.pbData as _)));
        Ok(out)
    }
}

fn hex_encode(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn hex_decode(s: &str) -> Option<Vec<u8>> {
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(s.get(i..i + 2)?, 16).ok()).collect()
}
