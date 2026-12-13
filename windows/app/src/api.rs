//! The drive's API (api/ in this repo), with this PC's device key.
use serde::Deserialize;
use std::io::Read;

#[derive(Deserialize, Clone)]
pub struct Folder {
    pub path: String,
    pub name: String,
}

#[derive(Deserialize, Clone)]
pub struct File {
    pub path: String,
    pub name: String,
    pub size: u64,
    pub modified: String,
    pub etag: String,
}

#[derive(Deserialize)]
struct Listing {
    folders: Vec<Folder>,
    files: Vec<File>,
    cursor: Option<String>,
}

#[derive(Deserialize, Debug, Clone)]
pub struct Change {
    pub id: i64,
    pub etag: Option<String>,
    pub path: String,
    pub action: String, // save, delete, restore, move, folder
    pub size: Option<u64>,
    pub from_path: Option<String>,
    pub at: String,
}

#[derive(Deserialize)]
struct Changes {
    changes: Vec<Change>,
    latest: i64,
}

#[derive(Deserialize)]
pub struct Setup {
    pub token: String,
    pub email: String,
}

#[derive(Deserialize)]
pub struct Branding {
    pub name: String,
    pub version: Option<String>,
}

#[derive(Deserialize)]
pub struct Usage {
    pub summary: String,
}

#[derive(Deserialize)]
struct SigninCode {
    code: String,
}

#[derive(Deserialize)]
struct Link {
    url: String,
}

#[derive(Deserialize)]
struct UploadLink {
    url: String,
    #[serde(rename = "uploadId")]
    upload_id: String,
}

#[derive(Deserialize)]
struct ChangeEnvelope {
    change: Change,
}

#[derive(Deserialize)]
struct Committed {
    change: Change,
    conflict: bool,
}

pub struct Api {
    base: String,
    token: String,
    agent: ureq::Agent,
}

fn agent() -> ureq::Agent {
    // Windows' own TLS (SChannel): nothing extra in the exe, and the system's certificates
    ureq::Agent::config_builder()
        .tls_config(ureq::tls::TlsConfig::builder().provider(ureq::tls::TlsProvider::NativeTls).root_certs(ureq::tls::RootCerts::PlatformVerifier).build())
        .timeout_global(Some(std::time::Duration::from_secs(60)))
        .http_status_as_error(false)
        .build()
        .into()
}

fn check(status: u16, what: &str) -> Result<(), String> {
    match status {
        200 => Ok(()),
        401 => Err("the drive didn't accept this PC's key (removed in Your Macs?)".into()),
        404 => Err(format!("{what}: not found")),
        s => Err(format!("{what}: HTTP {s}")),
    }
}

// A connection the network drops once (seen on the first HTTPS call in the VM) is tried again.
fn retry<T>(mut call: impl FnMut() -> Result<T, ureq::Error>) -> Result<T, ureq::Error> {
    match call() {
        Err(ureq::Error::Io(_)) | Err(ureq::Error::Timeout(_)) => {
            std::thread::sleep(std::time::Duration::from_millis(500));
            call()
        }
        other => other,
    }
}

pub fn normalize_base(address: &str) -> Result<String, String> {
    let a = address.trim().trim_end_matches('/');
    let a = if a.starts_with("https://") { a.to_string() } else { format!("https://{a}") };
    if a.len() <= "https://".len() { return Err("that drive address doesn't look right".into()) }
    Ok(a)
}

pub fn redeem(base: &str, code: &str, device: &str) -> Result<Setup, String> {
    let agent = agent();
    let mut r = retry(|| agent.post(&format!("{base}/api/v1/setup/redeem")).send_json(serde_json::json!({ "code": code, "name": device })))
        .map_err(|e| format!("couldn't reach the drive: {e}"))?;
    if r.status() == 404 { return Err("that setup code is wrong, used or expired".into()) }
    check(r.status().as_u16(), "connect")?;
    r.body_mut().read_json().map_err(|e| e.to_string())
}

impl Api {
    pub fn new(base: &str, token: &str) -> Self {
        Self { base: base.to_string(), token: token.to_string(), agent: agent() }
    }

    fn get<T: serde::de::DeserializeOwned>(&self, path_and_query: &str) -> Result<T, String> {
        let mut r = retry(|| self.agent
            .get(&format!("{}/{path_and_query}", self.base))
            .header("Authorization", &format!("Bearer {}", self.token))
            .call())
            .map_err(|e| format!("couldn't reach the drive: {e}"))?;
        check(r.status().as_u16(), path_and_query)?;
        r.body_mut().read_json().map_err(|e| e.to_string())
    }

    fn post<T: serde::de::DeserializeOwned>(&self, path: &str, body: serde_json::Value) -> Result<T, String> {
        let mut r = retry(|| self.agent
            .post(&format!("{}/{path}", self.base))
            .header("Authorization", &format!("Bearer {}", self.token))
            .send_json(body.clone()))
            .map_err(|e| format!("couldn't reach the drive: {e}"))?;
        check(r.status().as_u16(), path)?;
        r.body_mut().read_json().map_err(|e| e.to_string())
    }

    pub fn branding(&self) -> Result<Branding, String> {
        self.get("api/v1/branding")
    }

    pub fn usage(&self) -> Result<Usage, String> {
        self.get("api/v1/usage")
    }

    /// A one-time code (60 s) the drive's web page trades for a browser key: "Open the web app" signed in.
    pub fn web_signin_code(&self) -> Result<String, String> {
        Ok(self.post::<SigninCode>("api/v1/web-signin", serde_json::json!({}))?.code)
    }

    /// A plain download (no sign-in needed), to a file.
    pub fn download_url(&self, url: &str, to: &std::path::Path) -> Result<(), String> {
        let mut r = retry(|| self.agent.get(url).call()).map_err(|e| format!("download: {e}"))?;
        check(r.status().as_u16(), "download")?;
        let mut file = std::fs::File::create(to).map_err(|e| e.to_string())?;
        std::io::copy(&mut r.body_mut().as_reader(), &mut file).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn base(&self) -> &str {
        &self.base
    }

    /// One folder ("" = the top, else "Sales/"), all pages.
    pub fn list(&self, prefix: &str) -> Result<(Vec<Folder>, Vec<File>), String> {
        let (mut folders, mut files, mut cursor) = (vec![], vec![], None::<String>);
        loop {
            let mut q = format!("api/v1/files?prefix={}", enc(prefix));
            if let Some(c) = &cursor { q += &format!("&cursor={}", enc(c)); }
            let page: Listing = self.get(&q)?;
            folders.extend(page.folders);
            files.extend(page.files);
            cursor = page.cursor;
            if cursor.is_none() { break }
        }
        Ok((folders, files))
    }

    /// Saves a file: a staging upload straight to storage, then "commit". `base_etag` is the version this PC
    /// had: if someone else saved since, the drive keeps both and says conflict.
    pub fn save(&self, path: &str, file: &std::path::Path, base_etag: Option<&str>) -> Result<(Change, bool), String> {
        let link: UploadLink = self.post("api/v1/upload-url", serde_json::json!({ "path": path }))?;
        let bytes = std::fs::read(file).map_err(|e| format!("reading {}: {e}", file.display()))?;
        let r = retry(|| self.agent.put(&link.url).send(&bytes[..])).map_err(|e| format!("upload: {e}"))?;
        check(r.status().as_u16(), "upload")?;
        let mut body = serde_json::json!({ "path": path, "uploadId": link.upload_id });
        if let Some(etag) = base_etag.filter(|e| !e.is_empty()) { body["baseEtag"] = etag.into(); }
        let c: Committed = self.post("api/v1/commit", body)?;
        Ok((c.change, c.conflict))
    }

    pub fn create_folder(&self, path: &str) -> Result<Change, String> {
        Ok(self.post::<ChangeEnvelope>("api/v1/folder", serde_json::json!({ "path": path }))?.change)
    }

    pub fn move_item(&self, from: &str, to: &str) -> Result<Change, String> {
        Ok(self.post::<ChangeEnvelope>("api/v1/move", serde_json::json!({ "from": from, "to": to }))?.change)
    }

    pub fn delete(&self, path: &str) -> Result<Change, String> {
        Ok(self.post::<ChangeEnvelope>("api/v1/delete", serde_json::json!({ "path": path }))?.change)
    }

    pub fn delete_folder(&self, path: &str) -> Result<Change, String> {
        Ok(self.post::<ChangeEnvelope>("api/v1/delete-folder", serde_json::json!({ "path": path }))?.change)
    }

    pub fn changes(&self, after: i64) -> Result<(Vec<Change>, i64), String> {
        let c: Changes = self.get(&format!("api/v1/changes?after={after}&limit=500"))?;
        Ok((c.changes, c.latest))
    }

    /// Streams a file through its signed link, calling `chunk(offset, bytes)` in order.
    pub fn download(&self, path: &str, mut chunk: impl FnMut(u64, &[u8]) -> Result<(), String>) -> Result<u64, String> {
        let link: Link = self.post("api/v1/download-url", serde_json::json!({ "path": path }))?;
        let mut r = retry(|| self.agent.get(&link.url).call()).map_err(|e| format!("download: {e}"))?;
        check(r.status().as_u16(), "download")?;
        let mut reader = r.body_mut().as_reader();
        // CfExecute transfers must be 4 KiB aligned except the last one: whole 1 MiB blocks
        let mut buf = vec![0u8; 1 << 20];
        let mut offset = 0u64;
        loop {
            let mut filled = 0;
            while filled < buf.len() {
                let n = reader.read(&mut buf[filled..]).map_err(|e| format!("download: {e}"))?;
                if n == 0 { break }
                filled += n;
            }
            if filled == 0 { break }
            chunk(offset, &buf[..filled])?;
            offset += filled as u64;
            if filled < buf.len() { break }
        }
        Ok(offset)
    }
}

fn enc(s: &str) -> String {
    s.bytes().map(|b| match b {
        b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
        _ => format!("%{b:02X}"),
    }).collect()
}
