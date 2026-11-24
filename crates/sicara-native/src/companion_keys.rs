//! Local ZIP-32 setup. Only a fingerprint leaves this process, never viewing material.
use anyhow::{Result, anyhow, ensure};
use orchard::keys::{FullViewingKey, SpendingKey};
use serde::Deserialize;
use std::io::Read;

fn fingerprint(seed: &[u8]) -> Result<String> {
    ensure!(seed.len() == 64, "expected fresh 64-byte seed");
    // Testnet coin type, account zero. This is an ordinary client key, not a loan lock.
    let account = 0u32.try_into().map_err(|_| anyhow!("invalid account"))?;
    let key = SpendingKey::from_zip32_seed(seed, 1, account)?;
    let viewing = FullViewingKey::from(&key);
    let digest = blake2b_simd::Params::new()
        .hash_length(32)
        .personal(b"SicaraClientKey1")
        .hash(&viewing.to_bytes());
    Ok(hex::encode(digest.as_bytes()))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    seed: String,
}

pub(crate) fn command() -> Result<()> {
    let mut input = Vec::new();
    std::io::stdin().take(513).read_to_end(&mut input)?;
    ensure!(input.len() <= 512, "oversized local key request");
    let request: Request = serde_json::from_slice(&input)?;
    let mut seed = hex::decode(request.seed)?;
    let result = fingerprint(&seed);
    seed.fill(0);
    input.fill(0);
    println!(
        "{}",
        serde_json::json!({"version":1,"network":"zcash-testnet","walletFingerprint":result?,"thresholdReady":false})
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn zip32_recovery_preserves_identity_and_separates_users() {
        let a = super::fingerprint(&[11; 64]).unwrap();
        assert_eq!(a, super::fingerprint(&[11; 64]).unwrap());
        assert_ne!(a, super::fingerprint(&[12; 64]).unwrap());
        assert!(super::fingerprint(&[11; 32]).is_err());
    }

    #[cfg(feature = "live-runner")]
    #[test]
    fn lender_receiver_restores_from_the_root_and_stays_per_loan() {
        let (a, b) = ("a".repeat(64), "b".repeat(64));
        let key = |seed, context: &str| {
            super::lender_receiver(seed, context)
                .unwrap()
                .to_bytes()
                .to_vec()
        };
        assert_eq!(key(&[1; 64], &a), key(&[1; 64], &a));
        assert_ne!(key(&[1; 64], &a), key(&[2; 64], &a));
        assert_ne!(key(&[1; 64], &a), key(&[1; 64], &b));
        assert!(super::lender_receiver(&[1; 32], &a).is_err());
    }
}

/// The lender's escrow-claim receiver. Same root and context restore the same wallet.
#[cfg(feature = "live-runner")]
pub(crate) fn lender_receiver(seed: &[u8], context: &str) -> Result<SpendingKey> {
    ensure!(
        seed.len() == 64 && context.len() == 64 && context.bytes().all(|b| b.is_ascii_hexdigit()),
        "invalid lender root context"
    );
    for counter in 0..100u32 {
        let digest = blake2b_simd::Params::new()
            .hash_length(32)
            .personal(b"SicaraLenderRecv")
            .to_state()
            .update(seed)
            .update(context.as_bytes())
            .update(&counter.to_le_bytes())
            .finalize();
        let bytes: [u8; 32] = digest
            .as_bytes()
            .try_into()
            .map_err(|_| anyhow!("invalid lender digest"))?;
        if let Some(key) = Option::<SpendingKey>::from(SpendingKey::from_bytes(bytes)) {
            return Ok(key);
        }
    }
    Err(anyhow!("lender receiver derivation failed"))
}

#[cfg(feature = "live-runner")]
pub(crate) fn lender_secret(seed: &[u8], context: &str) -> Result<secp256k1::SecretKey> {
    ensure!(
        seed.len() == 64 && context.len() == 64 && context.bytes().all(|b| b.is_ascii_hexdigit()),
        "invalid lender root context"
    );
    for counter in 0..100u32 {
        let digest = blake2b_simd::Params::new()
            .hash_length(32)
            .personal(b"SicaraLenderV1__")
            .to_state()
            .update(seed)
            .update(context.as_bytes())
            .update(&counter.to_le_bytes())
            .finalize();
        let bytes: [u8; 32] = digest
            .as_bytes()
            .try_into()
            .map_err(|_| anyhow!("lender key size"))?;
        if let Ok(key) = secp256k1::SecretKey::from_secret_bytes(bytes) {
            return Ok(key);
        }
    }
    Err(anyhow!("lender derivation rejected"))
}
#[cfg(feature = "live-runner")]
pub(crate) fn lender_command() -> Result<()> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Input {
        seed: String,
        context: String,
    }
    let mut bytes = Vec::new();
    std::io::stdin().take(1025).read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= 1024, "oversized lender input");
    let r: Input = serde_json::from_slice(&bytes)?;
    let mut seed = hex::decode(r.seed)?;
    let secret = lender_secret(&seed, &r.context)?;
    seed.fill(0);
    bytes.fill(0);
    let public = secp256k1::PublicKey::from_secret_key(&secret);
    use zcash_keys::encoding::AddressCodec;
    let address = zcash_transparent::address::TransparentAddress::from_pubkey(&public)
        .encode(&zcash_protocol::consensus::TEST_NETWORK);
    println!(
        "{}",
        serde_json::json!({"network":"zcash-testnet","publicKey":hex::encode(public.serialize()),"address":address,"broadcastEnabled":false})
    );
    Ok(())
}

#[cfg(all(test, feature = "live-runner"))]
mod lender_tests {
    #[test]
    fn timelock_key_is_recoverable_but_separate_per_root_and_loan() {
        let context = "ab".repeat(32);
        let key = super::lender_secret(&[17; 64], &context).unwrap();
        assert_eq!(key, super::lender_secret(&[17; 64], &context).unwrap());
        assert_ne!(key, super::lender_secret(&[18; 64], &context).unwrap());
        assert_ne!(
            key,
            super::lender_secret(&[17; 64], &"ac".repeat(32)).unwrap()
        );
        assert!(super::lender_secret(&[17; 32], &context).is_err());
        assert!(super::lender_secret(&[17; 64], &"x".repeat(64)).is_err());
    }
}
