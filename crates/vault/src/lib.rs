use anyhow::{Context, Result, anyhow, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use ring::{
    aead,
    rand::{SecureRandom, SystemRandom},
};
use std::collections::BTreeMap;
use zeroize::Zeroizing;

const DEV_KEY: &[u8; 32] = b"dev-only-secret-store-key-012345";
type Key = Zeroizing<Vec<u8>>;

pub enum OpenError {
    MissingKey(i32),
    InvalidEnvelope,
}

pub struct Keyring {
    keys: BTreeMap<i32, Key>,
}

impl Keyring {
    pub fn parse(
        spec: &str,
        development: bool,
        lookup: impl Fn(&str) -> Option<String>,
    ) -> Result<Self> {
        let mut keys = BTreeMap::new();
        let spec = spec.trim();
        ensure!(
            !spec.is_empty(),
            "SECRET_STORE_MASTER_KEY_REF is not set: nothing to rotate to."
        );
        for entry in spec.split(',').map(str::trim) {
            let (version, reference) = match entry.split_once('=') {
                Some((n, r)) => {
                    ensure!(
                        (1..=6).contains(&n.len())
                            && !n.starts_with('0')
                            && n.bytes().all(|b| b.is_ascii_digit()),
                        "invalid key version in SECRET_STORE_MASTER_KEY_REF"
                    );
                    (n.parse::<i32>()?, r)
                }
                None => {
                    ensure!(!spec.contains(','), "every key of a list needs a version");
                    (1, entry)
                }
            };
            let name = reference
                .strip_prefix("env:")
                .context("expected an env reference")?;
            ensure!(
                (3..=64).contains(&name.len())
                    && name.as_bytes()[0].is_ascii_uppercase()
                    && name
                        .bytes()
                        .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_'),
                "invalid master key environment variable name"
            );
            ensure!(
                !keys.contains_key(&version),
                "master key version {version} is listed twice"
            );
            let encoded = Zeroizing::new(
                lookup(name)
                    .with_context(|| format!("{reference} (version {version}) is not set"))?,
            );
            let key = Zeroizing::new(
                STANDARD
                    .decode(encoded.trim())
                    .map_err(|_| anyhow!("invalid base64 in {reference}"))?,
            );
            ensure!(
                key.len() == 32,
                "{reference} must be 32 random bytes in base64"
            );
            ensure!(
                development || key.as_slice() != DEV_KEY,
                "{reference} is the published DEV-ONLY key"
            );
            keys.insert(version, key);
        }
        Ok(Self { keys })
    }

    pub fn current(&self) -> i32 {
        *self
            .keys
            .last_key_value()
            .expect("a parsed keyring contains a key")
            .0
    }

    pub fn check_rotation_keys(&self) -> Result<()> {
        let previous = self.current() - 1;
        ensure!(
            previous == 0 || self.keys.contains_key(&previous),
            "SECRET_STORE_MASTER_KEY_REF must also list the previous key (version {previous})."
        );
        Ok(())
    }

    fn key(&self, version: i32) -> Result<&[u8]> {
        Ok(self
            .keys
            .get(&version)
            .context("missing master key version")?
            .as_slice())
    }

    pub fn seal(&self, row: &Binding<'_>, plaintext: &[u8]) -> Result<Envelope> {
        seal(row, self.current(), self.key(self.current())?, plaintext)
    }

    /// Open an existing envelope using its recorded master key version. Never expose a master key.
    pub fn open_text(
        &self,
        row: &Binding<'_>,
        version: i32,
        wrapped: &[u8],
        value: &[u8],
    ) -> Result<Zeroizing<String>, OpenError> {
        let key = self
            .keys
            .get(&version)
            .ok_or(OpenError::MissingKey(version))?;
        let bytes =
            open(row, version, key, wrapped, value).map_err(|_| OpenError::InvalidEnvelope)?;
        let text = std::str::from_utf8(&bytes).map_err(|_| OpenError::InvalidEnvelope)?;
        Ok(Zeroizing::new(
            text.strip_prefix('\u{feff}').unwrap_or(text).to_owned(),
        ))
    }

    pub fn rewrap(&self, row: &Binding<'_>, from: i32, blob: &[u8]) -> Result<Vec<u8>> {
        rewrap(
            row,
            from,
            self.key(from)?,
            self.current(),
            self.key(self.current())?,
            blob,
        )
    }
}

fn cipher(key: &[u8]) -> Result<aead::LessSafeKey> {
    Ok(aead::LessSafeKey::new(
        aead::UnboundKey::new(&aead::AES_256_GCM, key)
            .map_err(|_| anyhow!("invalid encryption key"))?,
    ))
}

fn random<const N: usize>() -> Result<Zeroizing<[u8; N]>> {
    let mut bytes = Zeroizing::new([0; N]);
    SystemRandom::new()
        .fill(&mut *bytes)
        .map_err(|_| anyhow!("random number generator unavailable"))?;
    Ok(bytes)
}

// The on-disk layout predates the Rust migration: nonce || tag || ciphertext.
fn encrypt(key: &[u8], aad: String, plaintext: &[u8]) -> Result<Vec<u8>> {
    let nonce = random::<12>()?;
    let mut block = Zeroizing::new(plaintext.to_vec());
    let tag = cipher(key)?
        .seal_in_place_separate_tag(
            aead::Nonce::assume_unique_for_key(*nonce),
            aead::Aad::from(aad),
            &mut block,
        )
        .map_err(|_| anyhow!("could not encrypt the secret"))?;
    let mut blob = Vec::with_capacity(28 + block.len());
    blob.extend_from_slice(&*nonce);
    blob.extend_from_slice(tag.as_ref());
    blob.extend_from_slice(&block);
    Ok(blob)
}

fn decrypt(key: &[u8], aad: String, blob: &[u8]) -> Result<Key> {
    ensure!(blob.len() >= 28, "truncated ciphertext");
    let nonce = aead::Nonce::try_assume_unique_for_key(&blob[..12])
        .map_err(|_| anyhow!("invalid nonce"))?;
    let mut block = Zeroizing::new(Vec::with_capacity(blob.len() - 12));
    block.extend_from_slice(&blob[28..]);
    block.extend_from_slice(&blob[12..28]);
    let len = cipher(key)?
        .open_in_place(nonce, aead::Aad::from(aad), &mut block)
        .map_err(|_| anyhow!("the secret could not be decrypted (it was altered or moved)"))?
        .len();
    block.truncate(len);
    Ok(block)
}

pub struct Envelope {
    pub value: Vec<u8>,
    pub data_key: Vec<u8>,
}

pub fn seal(row: &Binding<'_>, version: i32, master: &[u8], plaintext: &[u8]) -> Result<Envelope> {
    let data_key = random::<32>()?;
    Ok(Envelope {
        value: encrypt(&*data_key, row.value_aad(), plaintext)?,
        data_key: encrypt(master, row.aad(version), &*data_key)?,
    })
}

fn unwrap_key(row: &Binding<'_>, version: i32, master: &[u8], blob: &[u8]) -> Result<Key> {
    ensure!(blob.len() == 60, "invalid wrapped data key");
    decrypt(master, row.aad(version), blob)
}

pub fn open(
    row: &Binding<'_>,
    version: i32,
    master: &[u8],
    wrapped_key: &[u8],
    value: &[u8],
) -> Result<Zeroizing<Vec<u8>>> {
    let key = unwrap_key(row, version, master, wrapped_key)?;
    decrypt(&key, row.value_aad(), value)
}

pub fn rewrap(
    row: &Binding<'_>,
    from: i32,
    old_key: &[u8],
    to: i32,
    new_key: &[u8],
    blob: &[u8],
) -> Result<Vec<u8>> {
    let data_key = unwrap_key(row, from, old_key, blob)?;
    encrypt(new_key, row.aad(to), &data_key)
}

pub struct Binding<'a> {
    pub tenant: &'a str,
    pub company: &'a str,
    pub name: &'a str,
    pub version: i32,
}

impl Binding<'_> {
    fn value_aad(&self) -> String {
        format!(
            "aicos-vault-v1\nvalue\n{}\n{}\n{}\n{}",
            self.tenant, self.company, self.name, self.version
        )
    }

    fn aad(&self, key_version: i32) -> String {
        format!(
            "aicos-vault-v1\ndata-key\n{}\n{}\n{}\n{}\n{}",
            self.tenant, self.company, self.name, self.version, key_version
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn keys() -> Keyring {
        Keyring::parse("1=env:OLD,2=env:NEW", false, |name| {
            Some(STANDARD.encode([if name == "OLD" { 1 } else { 2 }; 32]))
        })
        .unwrap()
    }

    #[test]
    fn rotates_a_node_crypto_fixture_and_authenticates_its_location() {
        // Synthetic AES-256-GCM fixture from the original Node encoder.
        let original = STANDARD
            .decode(
                "AwMDAwMDAwMDAwMDimAITBMOuo5w/iknq95l8NJLPrDVrh1Dh9bMTeYzDoKSGYtnreXomIY6l2yAYKxZ",
            )
            .unwrap();
        let ring = keys();
        let mut row = Binding {
            tenant: "tenant",
            company: "company",
            name: "TEST_NAME",
            version: 3,
        };
        let value = STANDARD
            .decode("BwcHBwcHBwcHBwcHhIHskjnGNRSpO0BKCSb38F2amcon8QVckC0Cwf6V2FUaZPHg")
            .unwrap();
        assert_eq!(
            &*open(&row, 1, ring.key(1).unwrap(), &original, &value).unwrap(),
            "before migration ✓".as_bytes()
        );
        let rotated = ring.rewrap(&row, 1, &original).unwrap();
        assert_ne!(rotated, original);
        let mut ciphertext = rotated[28..].to_vec();
        ciphertext.extend_from_slice(&rotated[12..28]);
        let nonce = aead::Nonce::try_assume_unique_for_key(&rotated[..12]).unwrap();
        assert_eq!(
            cipher(ring.key(2).unwrap())
                .unwrap()
                .open_in_place(nonce, aead::Aad::from(row.aad(2)), &mut ciphertext)
                .unwrap(),
            &[42; 32]
        );
        row.version += 1;
        assert!(ring.rewrap(&row, 1, &original).is_err());
        assert!(ring.rewrap(&row, 1, &original[..20]).is_err());
    }

    #[test]
    fn rejects_ambiguous_and_incomplete_rotation_configuration() {
        for spec in [
            "",
            "1=env:ONE,1=env:TWO",
            "env:ONE,env:TWO",
            "01=env:ONE",
            "env:bad",
        ] {
            assert!(Keyring::parse(spec, true, |_| Some(STANDARD.encode([1; 32]))).is_err());
        }
        let ring = Keyring::parse("3=env:ONE", false, |_| Some(STANDARD.encode([1; 32]))).unwrap();
        assert!(ring.check_rotation_keys().is_err());
        assert!(Keyring::parse("env:ONE", false, |_| Some(STANDARD.encode(DEV_KEY))).is_err());
        assert!(Keyring::parse("env:ONE", true, |_| Some(STANDARD.encode(DEV_KEY))).is_ok());
    }
}
