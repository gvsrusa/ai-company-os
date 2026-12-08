//! WeCom callback cryptography (Cowork 21b, ADR-0248): the provider's documented message
//! encryption for corporate application callbacks.
//!
//! - `msg_signature` is the hex SHA-1 of the token, timestamp, nonce and ciphertext, sorted and
//!   concatenated (see [`super::signature`]).
//! - The AES key is the 43-character `EncodingAESKey` decoded as base64 (with one `=` appended):
//!   32 bytes. The IV is its first 16 bytes. The cipher is AES-256-CBC with PKCS#7 padding to a
//!   **32-byte** block, so the padding is removed here rather than by OpenSSL.
//! - The plaintext is 16 random bytes, the message length (4 bytes, big-endian), the message and
//!   the receiver ID: the corporation the callback was encrypted for.
//!
//! Decryption is authenticated only by the signature checked before it and by the receiver ID
//! checked after it; a ciphertext that fails either is refused, never partially read.
use base64::Engine;
use base64::engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig};

/// WeCom's keys and ciphertexts are standard base64; keys may carry non-canonical trailing bits.
const B64: GeneralPurpose = GeneralPurpose::new(
    &base64::alphabet::STANDARD,
    GeneralPurposeConfig::new()
        .with_decode_allow_trailing_bits(true)
        .with_decode_padding_mode(DecodePaddingMode::Indifferent),
);

/// Largest ciphertext accepted (base64 characters); callbacks are small XML documents.
const MAX_CIPHERTEXT: usize = 64 * 1024;

/// The 32-byte AES key of an `EncodingAESKey`, or none when it is not one.
pub(super) fn aes_key(encoding_aes_key: &str) -> Option<zeroize::Zeroizing<Vec<u8>>> {
    if encoding_aes_key.len() != 43
        || !encoding_aes_key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/')
    {
        return None;
    }
    let key = B64.decode(format!("{encoding_aes_key}=")).ok()?;
    (key.len() == 32).then(|| zeroize::Zeroizing::new(key))
}

/// A decrypted callback: the message and the receiver (corporation) it was encrypted for.
#[derive(Debug, PartialEq)]
pub(super) struct Plain {
    pub message: String,
    pub receiver: String,
}

/// Decrypt one ciphertext with an `EncodingAESKey`. `None` for anything malformed.
pub(super) fn decrypt(encoding_aes_key: &str, ciphertext: &str) -> Option<Plain> {
    if ciphertext.is_empty() || ciphertext.len() > MAX_CIPHERTEXT {
        return None;
    }
    let key = aes_key(encoding_aes_key)?;
    let data = B64.decode(ciphertext).ok()?;
    if data.is_empty() || data.len() % 32 != 0 {
        return None;
    }
    let cipher = openssl::symm::Cipher::aes_256_cbc();
    let mut crypter =
        openssl::symm::Crypter::new(cipher, openssl::symm::Mode::Decrypt, &key, Some(&key[..16]))
            .ok()?;
    crypter.pad(false);
    let mut out = zeroize::Zeroizing::new(vec![0u8; data.len() + cipher.block_size()]);
    let mut n = crypter.update(&data, &mut out).ok()?;
    n += crypter.finalize(&mut out[n..]).ok()?;
    let out = &out[..n];
    // PKCS#7 to a 32-byte block: 1..=32 bytes, each equal to the count.
    let pad = usize::from(*out.last()?);
    if !(1..=32).contains(&pad)
        || pad > out.len()
        || out[out.len() - pad..]
            .iter()
            .any(|&b| usize::from(b) != pad)
    {
        return None;
    }
    let body = &out[..out.len() - pad];
    if body.len() < 20 {
        return None;
    }
    let len = u32::from_be_bytes(body[16..20].try_into().ok()?) as usize;
    let rest = &body[20..];
    if len > rest.len() {
        return None;
    }
    let message = std::str::from_utf8(&rest[..len]).ok()?.to_owned();
    let receiver = std::str::from_utf8(&rest[len..]).ok()?.to_owned();
    if receiver.is_empty() || receiver.len() > 256 || receiver.chars().any(char::is_control) {
        return None;
    }
    Some(Plain { message, receiver })
}

/// Encrypt as WeCom does (tests and the loopback suite's reference implementation).
#[cfg(test)]
pub(super) fn encrypt(
    encoding_aes_key: &str,
    message: &str,
    receiver: &str,
    random: [u8; 16],
) -> String {
    let key = aes_key(encoding_aes_key).expect("a valid EncodingAESKey");
    let mut plain = random.to_vec();
    plain.extend_from_slice(&(message.len() as u32).to_be_bytes());
    plain.extend_from_slice(message.as_bytes());
    plain.extend_from_slice(receiver.as_bytes());
    let pad = 32 - plain.len() % 32;
    plain.extend(std::iter::repeat_n(pad as u8, pad));
    let cipher = openssl::symm::Cipher::aes_256_cbc();
    let mut c =
        openssl::symm::Crypter::new(cipher, openssl::symm::Mode::Encrypt, &key, Some(&key[..16]))
            .unwrap();
    c.pad(false);
    let mut out = vec![0u8; plain.len() + cipher.block_size()];
    let mut n = c.update(&plain, &mut out).unwrap();
    n += c.finalize(&mut out[n..]).unwrap();
    B64.encode(&out[..n])
}

#[cfg(test)]
mod tests {
    use super::*;

    pub const KEY: &str = "jWmYm7qr5nMoAUwZRjGtBxmz3KA1tkAj3ykkR6q2B2C";

    #[test]
    fn round_trips_with_thirty_two_byte_padding() {
        for msg in ["", "a", &"x".repeat(12), &"y".repeat(31), "<xml>中文</xml>"] {
            let c = encrypt(KEY, msg, "wwcorp", [3u8; 16]);
            assert_eq!(
                decrypt(KEY, &c),
                Some(Plain {
                    message: msg.to_owned(),
                    receiver: "wwcorp".into()
                })
            );
        }
    }

    #[test]
    fn refuses_wrong_keys_and_malformed_ciphertexts() {
        let c = encrypt(KEY, "hello", "wwcorp", [1u8; 16]);
        let other = "AAAAm7qr5nMoAUwZRjGtBxmz3KA1tkAj3ykkR6q2B2C";
        assert_eq!(decrypt(other, &c), None);
        assert_eq!(decrypt(KEY, "not base64!"), None);
        assert_eq!(decrypt(KEY, &c[..c.len() - 8]), None);
        assert_eq!(decrypt("short", &c), None);
        assert!(aes_key(KEY).is_some());
        assert!(aes_key(&format!("{KEY}=")).is_none());
    }
}
