use flate2::read::ZlibDecoder;
use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};

const KEY: [u8; 32] = [
    0x59, 0x4d, 0x2d, 0x52, 0x75, 0x73, 0x74, 0x2d,
    0x41, 0x70, 0x70, 0x2d, 0x42, 0x75, 0x6e, 0x64,
    0x6c, 0x65, 0x2d, 0x4b, 0x65, 0x79, 0x2d, 0x32,
    0x30, 0x32, 0x36, 0x21, 0x40, 0x23, 0x24, 0x25,
];

#[inline]
fn chacha_quarter(s: &mut [u32; 16], a: usize, b: usize, c: usize, d: usize) {
    s[a] = s[a].wrapping_add(s[b]);
    s[d] = (s[d] ^ s[a]).rotate_left(16);
    s[c] = s[c].wrapping_add(s[d]);
    s[b] = (s[b] ^ s[c]).rotate_left(12);
    s[a] = s[a].wrapping_add(s[b]);
    s[d] = (s[d] ^ s[a]).rotate_left(8);
    s[c] = s[c].wrapping_add(s[d]);
    s[b] = (s[b] ^ s[c]).rotate_left(7);
}

fn chacha20_xor(data: &mut [u8], key: &[u8; 32], nonce: &[u8; 12]) {
    let mut state = [0u32; 16];
    state[0] = 0x6170_7865;
    state[1] = 0x3320_646e;
    state[2] = 0x7962_2d32;
    state[3] = 0x6b20_6574;
    for i in 0..8 {
        state[4 + i] = u32::from_le_bytes([
            key[i * 4],
            key[i * 4 + 1],
            key[i * 4 + 2],
            key[i * 4 + 3],
        ]);
    }
    state[13] = u32::from_le_bytes([nonce[0], nonce[1], nonce[2], nonce[3]]);
    state[14] = u32::from_le_bytes([nonce[4], nonce[5], nonce[6], nonce[7]]);
    state[15] = u32::from_le_bytes([nonce[8], nonce[9], nonce[10], nonce[11]]);

    let mut counter = 0u32;
    let mut block = [0u8; 64];
    for chunk in data.chunks_mut(64) {
        state[12] = counter;
        let mut work = state;
        for _ in 0..10 {
            chacha_quarter(&mut work, 0, 4, 8, 12);
            chacha_quarter(&mut work, 1, 5, 9, 13);
            chacha_quarter(&mut work, 2, 6, 10, 14);
            chacha_quarter(&mut work, 3, 7, 11, 15);
            chacha_quarter(&mut work, 0, 5, 10, 15);
            chacha_quarter(&mut work, 1, 6, 11, 12);
            chacha_quarter(&mut work, 2, 7, 8, 13);
            chacha_quarter(&mut work, 3, 4, 9, 14);
        }
        for i in 0..16 {
            let v = work[i].wrapping_add(state[i]).to_le_bytes();
            block[i * 4..i * 4 + 4].copy_from_slice(&v);
        }
        for (i, b) in chunk.iter_mut().enumerate() {
            *b ^= block[i];
        }
        counter = counter.wrapping_add(1);
    }
}

pub enum AppBundle {
    Encrypted(HashMap<String, Vec<u8>>),
    Directory(PathBuf),
}

impl AppBundle {
    pub fn load(dat_path: Option<PathBuf>, dir_path: PathBuf) -> Self {
        if let Some(p) = dat_path {
            if let Some(map) = Self::try_load_dat(&p) {
                return AppBundle::Encrypted(map);
            }
        }
        AppBundle::Directory(dir_path)
    }

    fn try_load_dat(path: &Path) -> Option<HashMap<String, Vec<u8>>> {
        let raw = fs::read(path).ok()?;
        if raw.len() < 20 || &raw[0..8] != b"YMENC1\0\0" {
            return None;
        }
        let mut nonce = [0u8; 12];
        nonce.copy_from_slice(&raw[8..20]);
        let mut encrypted = raw[20..].to_vec();
        chacha20_xor(&mut encrypted, &KEY, &nonce);

        let mut decoder = ZlibDecoder::new(&encrypted[..]);
        let mut decompressed = Vec::new();
        decoder.read_to_end(&mut decompressed).ok()?;

        if decompressed.len() < 4 {
            return None;
        }
        let count = u32::from_le_bytes(decompressed[0..4].try_into().ok()?) as usize;
        let mut pos = 4usize;
        let mut map = HashMap::with_capacity(count);

        for _ in 0..count {
            if pos + 6 > decompressed.len() {
                return None;
            }
            let path_len = u16::from_le_bytes(decompressed[pos..pos + 2].try_into().ok()?) as usize;
            let data_len = u32::from_le_bytes(decompressed[pos + 2..pos + 6].try_into().ok()?) as usize;
            pos += 6;
            if pos + path_len + data_len > decompressed.len() {
                return None;
            }
            let rel = String::from_utf8(decompressed[pos..pos + path_len].to_vec()).ok()?;
            pos += path_len;
            let data = decompressed[pos..pos + data_len].to_vec();
            pos += data_len;
            map.insert(rel, data);
        }

        Some(map)
    }

    pub fn get(&self, raw_path: &str) -> Option<(String, Vec<u8>)> {
        let trimmed = raw_path.split('?').next().unwrap_or("/");
        let rel_str = trimmed.trim_start_matches('/');
        let mut clean_parts = Vec::new();
        for comp in Path::new(rel_str).components() {
            if let Component::Normal(c) = comp {
                clean_parts.push(c.to_string_lossy().to_string());
            }
        }
        let clean_rel = clean_parts.join("/");

        match self {
            AppBundle::Encrypted(map) => {
                let candidates = if clean_rel.is_empty() {
                    vec!["index.html".to_string()]
                } else {
                    vec![
                        clean_rel.clone(),
                        format!("{}.html", clean_rel),
                        format!("{}/index.html", clean_rel),
                        "index.html".to_string(),
                    ]
                };
                for key in candidates {
                    if let Some(bytes) = map.get(&key) {
                        let mime = mime_guess::from_path(&key)
                            .first_or_octet_stream()
                            .to_string();
                        return Some((mime, bytes.clone()));
                    }
                }
                None
            }
            AppBundle::Directory(app_dir) => {
                let candidates = if clean_rel.is_empty() {
                    vec![app_dir.join("index.html")]
                } else {
                    let direct = app_dir.join(&clean_rel);
                    vec![
                        direct.clone(),
                        app_dir.join(format!("{}.html", clean_rel)),
                        direct.join("index.html"),
                        app_dir.join("index.html"),
                    ]
                };
                for p in candidates {
                    if p.is_file() {
                        if let Ok(bytes) = fs::read(&p) {
                            let mime = mime_guess::from_path(&p)
                                .first_or_octet_stream()
                                .to_string();
                            return Some((mime, bytes));
                        }
                    }
                }
                None
            }
        }
    }
}
