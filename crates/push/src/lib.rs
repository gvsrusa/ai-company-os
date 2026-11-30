//! Web Push aes128gcm records (RFC 8291) and VAPID origin-bound tokens (RFC 8292).
pub mod delivery;

use anyhow::{Result, anyhow, ensure};
use aws_lc_rs::{
    aead, agreement, hkdf,
    rand::{SecureRandom, SystemRandom},
    signature::{ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::Serialize;
use zeroize::Zeroizing;

// Accept existing Node base64url configuration, including padded standard base64.
fn decode(value: &str) -> Zeroizing<Vec<u8>> {
    use base64::{
        alphabet,
        engine::{GeneralPurpose, GeneralPurposeConfig},
    };
    const ENGINE: GeneralPurpose = GeneralPurpose::new(
        &alphabet::URL_SAFE,
        GeneralPurposeConfig::new().with_decode_allow_trailing_bits(true),
    );
    let mut digits = Zeroizing::new(
        value
            .bytes()
            .take_while(|c| *c != b'=')
            .filter_map(|c| match c {
                b'+' => Some(b'-'),
                b'/' => Some(b'_'),
                b'-' | b'_' => Some(c),
                c if c.is_ascii_alphanumeric() => Some(c),
                _ => None,
            })
            .collect::<Vec<_>>(),
    );
    if digits.len() % 4 == 1 {
        digits.pop();
    }
    let padding = (4 - digits.len() % 4) % 4;
    digits.extend(std::iter::repeat_n(b'=', padding));
    Zeroizing::new(
        ENGINE
            .decode(&*digits)
            .expect("normalized base64url digits"),
    )
}

fn scalar(raw: &[u8]) -> Result<Zeroizing<[u8; 32]>> {
    ensure!(raw.len() <= 32, "invalid P-256 private key");
    let mut key = Zeroizing::new([0; 32]);
    key[32 - raw.len()..].copy_from_slice(raw);
    Ok(key)
}

pub struct Vapid {
    pub public_key: String,
    pub subject: String,
    key: EcdsaKeyPair,
}

impl Vapid {
    pub fn load(public: &str, private: &str, subject: &str) -> Result<Option<Self>> {
        if public.is_empty() && private.is_empty() && subject.is_empty() {
            return Ok(None);
        }
        ensure!(
            !public.is_empty() && !private.is_empty() && !subject.is_empty(),
            "VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT are set together"
        );
        let mail = subject
            .strip_prefix("mailto:")
            .and_then(|s| s.split_once('@'))
            .is_some_and(|(user, host)| {
                !user.is_empty() && !host.is_empty() && !host.contains('@')
            });
        let https = subject
            .strip_prefix("https://")
            .is_some_and(|s| !s.is_empty());
        ensure!(
            (mail || https)
                && !subject
                    .chars()
                    .any(|c| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'),
            "VAPID_SUBJECT must be a mailto: or https: URL"
        );
        let point = decode(public);
        let private = decode(private);
        ensure!(
            point.len() == 65 && point[0] == 4 && private.len() <= 32,
            "VAPID keys must be a base64url P-256 key pair (65-byte public, 32-byte private)"
        );
        let key = EcdsaKeyPair::from_private_key_and_public_key(
            &ECDSA_P256_SHA256_FIXED_SIGNING,
            scalar(&private)?.as_slice(),
            &point,
        )
        .map_err(|_| anyhow!("VAPID_PUBLIC_KEY does not belong to VAPID_PRIVATE_KEY"))?;
        Ok(Some(Self {
            public_key: URL_SAFE_NO_PAD.encode(&*point),
            subject: subject.to_owned(),
            key,
        }))
    }

    pub fn authorization(&self, endpoint: &str, now_ms: i64) -> Result<String> {
        #[derive(Serialize)]
        struct Claims<'a> {
            aud: String,
            exp: i64,
            sub: &'a str,
        }
        let aud = url::Url::parse(endpoint)?.origin().ascii_serialization();
        let claims = Claims {
            aud,
            exp: now_ms.div_euclid(1000) + 12 * 3600,
            sub: &self.subject,
        };
        let header = URL_SAFE_NO_PAD.encode(br#"{"typ":"JWT","alg":"ES256"}"#);
        let input = format!(
            "{header}.{}",
            URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims)?)
        );
        let signature = self
            .key
            .sign(&SystemRandom::new(), input.as_bytes())
            .map_err(|_| anyhow!("VAPID signing failed"))?;
        Ok(format!(
            "vapid t={input}.{}, k={}",
            URL_SAFE_NO_PAD.encode(signature.as_ref()),
            self.public_key
        ))
    }
}

struct OutputLength(usize);
impl hkdf::KeyType for OutputLength {
    fn len(&self) -> usize {
        self.0
    }
}

fn derive<const N: usize>(prk: &hkdf::Prk, info: &[&[u8]]) -> Result<Zeroizing<[u8; N]>> {
    let mut out = Zeroizing::new([0; N]);
    prk.expand(info, OutputLength(N))
        .and_then(|okm| okm.fill(out.as_mut_slice()))
        .map_err(|_| anyhow!("Web Push key derivation failed"))?;
    Ok(out)
}

pub fn encrypt(
    plaintext: &[u8],
    p256dh: &str,
    auth: &str,
    salt: Option<&[u8]>,
    sender: Option<&[u8]>,
) -> Result<Vec<u8>> {
    let ua = decode(p256dh);
    let auth = decode(auth);
    ensure!(
        ua.len() == 65 && ua[0] == 4 && auth.len() == 16,
        "invalid subscription keys"
    );
    let sender = match sender {
        Some(key) => {
            agreement::PrivateKey::from_private_key(&agreement::ECDH_P256, scalar(key)?.as_slice())
                .map_err(|_| anyhow!("invalid sender private key"))?
        }
        None => agreement::PrivateKey::generate(&agreement::ECDH_P256)
            .map_err(|_| anyhow!("generating sender key failed"))?,
    };
    let public = sender
        .compute_public_key()
        .map_err(|_| anyhow!("computing sender public key failed"))?;
    let peer = agreement::UnparsedPublicKey::new(&agreement::ECDH_P256, &ua[..]);
    let ikm = agreement::agree(
        &sender,
        peer,
        anyhow!("invalid subscription keys"),
        |shared| {
            let prk = hkdf::Salt::new(hkdf::HKDF_SHA256, &auth).extract(shared);
            derive::<32>(&prk, &[b"WebPush: info\0", &ua, public.as_ref()])
        },
    )?;
    let mut random_salt = [0; 16];
    let salt = match salt {
        Some(s) => {
            ensure!(s.len() == 16, "invalid Web Push salt");
            s
        }
        None => {
            SystemRandom::new()
                .fill(&mut random_salt)
                .map_err(|_| anyhow!("generating Web Push salt failed"))?;
            &random_salt
        }
    };
    let prk = hkdf::Salt::new(hkdf::HKDF_SHA256, salt).extract(&*ikm);
    let cek = derive::<16>(&prk, &[b"Content-Encoding: aes128gcm\0"])?;
    let nonce = derive::<12>(&prk, &[b"Content-Encoding: nonce\0"])?;
    let key = aead::UnboundKey::new(&aead::AES_128_GCM, &*cek)
        .map_err(|_| anyhow!("invalid encryption key"))?;
    let mut record = plaintext.to_vec();
    record.push(2);
    aead::LessSafeKey::new(key)
        .seal_in_place_append_tag(
            aead::Nonce::assume_unique_for_key(*nonce),
            aead::Aad::empty(),
            &mut record,
        )
        .map_err(|_| anyhow!("encrypting Web Push record failed"))?;
    let mut message = Vec::with_capacity(86 + record.len());
    message.extend_from_slice(salt);
    message.extend_from_slice(&4096u32.to_be_bytes());
    message.push(65);
    message.extend_from_slice(public.as_ref());
    message.extend_from_slice(&record);
    Ok(message)
}

pub fn endpoint_digest(endpoint: &str) -> String {
    let digest = aws_lc_rs::digest::digest(&aws_lc_rs::digest::SHA256, endpoint.as_bytes());
    URL_SAFE_NO_PAD.encode(digest.as_ref())
}
