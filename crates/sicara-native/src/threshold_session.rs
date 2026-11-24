//! Durable, role-local FROST rounds. Policy admission belongs to the caller and
//! MUST run before round one. This primitive has no RPC, wallet API or broadcast.
//! Restoring an older backup can defeat any local nonce journal; each signing
//! host must preserve its latest state and refuse uncertain recovery.
use anyhow::{Result, ensure};
use frost::{
    Identifier, SigningPackage,
    keys::{KeyPackage, PublicKeyPackage},
    round1::{SigningCommitments, SigningNonces},
    round2::SignatureShare,
};
use rand_core06::OsRng;
use reddsa_frost::frost::redpallas as frost;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::{
    collections::BTreeMap,
    fs::{self, File, OpenOptions},
    io::Write,
    path::Path,
};

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Binding {
    version: u8,
    group: String,
    signer: String,
    message: String,
    alpha: String,
    participants: Vec<String>,
}
impl Binding {
    pub(super) fn new(
        key: &KeyPackage,
        group: &PublicKeyPackage,
        message: &[u8; 32],
        alpha: &[u8; 32],
        participants: &[Identifier],
    ) -> Result<Self> {
        ensure!(
            key.verifying_key() == group.verifying_key(),
            "signer group mismatch"
        );
        ensure!(
            group.verifying_shares().get(key.identifier()) == Some(key.verifying_share()),
            "signer share mismatch"
        );
        let mut ids: Vec<_> = participants
            .iter()
            .map(|id| hex::encode(id.serialize()))
            .collect();
        ids.sort();
        ensure!(
            ids.len() >= 2 && ids.len() <= 3 && !ids.windows(2).any(|p| p[0] == p[1]),
            "invalid signer set"
        );
        ensure!(
            participants.contains(key.identifier())
                && participants
                    .iter()
                    .all(|id| group.verifying_shares().contains_key(id)),
            "unknown participant"
        );
        Ok(Self {
            version: 1,
            group: hex::encode(group.serialize()?),
            signer: hex::encode(key.identifier().serialize()),
            message: hex::encode(message),
            alpha: hex::encode(alpha),
            participants: ids,
        })
    }
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct NonceRecord {
    binding: Binding,
    nonce: String,
    commitment: String,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ShareRecord {
    binding: Binding,
    package_hash: String,
    share: String,
}

fn write_new(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut f = OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(path)?;
    f.write_all(bytes)?;
    f.sync_all()?;
    File::open(
        path.parent()
            .ok_or_else(|| anyhow::anyhow!("missing signing directory"))?,
    )?
    .sync_all()?;
    Ok(())
}
fn read_private(path: &Path) -> Result<Vec<u8>> {
    let meta = fs::symlink_metadata(path)?;
    ensure!(
        meta.is_file() && meta.permissions().mode() & 0o077 == 0 && meta.len() <= 32_768,
        "unsafe signing record"
    );
    Ok(fs::read(path)?)
}
fn directory(path: &Path) -> Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    let mut missing = Vec::new();
    let mut ancestor = path;
    while !ancestor.exists() {
        missing.push(ancestor.to_path_buf());
        ancestor = ancestor
            .parent()
            .ok_or_else(|| anyhow::anyhow!("invalid signing directory"))?;
    }
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(path)?;
    for created in missing.iter().rev() {
        File::open(
            created
                .parent()
                .ok_or_else(|| anyhow::anyhow!("missing parent"))?,
        )?
        .sync_all()?;
    }
    let meta = fs::symlink_metadata(path)?;
    ensure!(
        meta.is_dir() && meta.permissions().mode() & 0o077 == 0,
        "unsafe signing directory"
    );
    Ok(())
}

/// Reopening the same complete reservation returns its original commitment.
/// An incomplete reservation burns availability; it never creates fresh nonces.
pub(super) fn round_one(
    path: &Path,
    key: &KeyPackage,
    binding: &Binding,
) -> Result<SigningCommitments> {
    directory(path)?;
    let intent = path.join("intent.json");
    if intent.exists() {
        let pinned: Binding = serde_json::from_slice(&read_private(&intent)?)?;
        ensure!(pinned == *binding, "signing intent changed");
        let record: NonceRecord = serde_json::from_slice(&read_private(&path.join("nonce.json"))?)?;
        ensure!(record.binding == *binding, "nonce binding changed");
        return Ok(SigningCommitments::deserialize(&hex::decode(
            record.commitment,
        )?)?);
    }
    ensure!(
        hex::encode(key.identifier().serialize()) == binding.signer,
        "wrong signer"
    );
    write_new(&intent, &serde_json::to_vec(binding)?)?;
    let (nonce, commitment) = frost::round1::commit(key.signing_share(), &mut OsRng);
    let record = NonceRecord {
        binding: binding.clone(),
        nonce: hex::encode(nonce.serialize()?),
        commitment: hex::encode(commitment.serialize()?),
    };
    write_new(&path.join("nonce.json"), &serde_json::to_vec(&record)?)?;
    Ok(commitment)
}

/// Pin the ENTIRE signing package before generating a share. A completed exact
/// retry returns the stored share; a crash after consumption fails closed.
pub(super) fn round_two(
    path: &Path,
    key: &KeyPackage,
    binding: &Binding,
    package: &SigningPackage,
) -> Result<SignatureShare> {
    let pinned: Binding = serde_json::from_slice(&read_private(&path.join("intent.json"))?)?;
    ensure!(
        pinned == *binding && hex::encode(key.identifier().serialize()) == binding.signer,
        "signer binding changed"
    );
    ensure!(
        package.message() == &hex::decode(&binding.message)?,
        "message changed"
    );
    let mut participants: Vec<_> = package
        .signing_commitments()
        .keys()
        .map(|id| hex::encode(id.serialize()))
        .collect();
    participants.sort();
    ensure!(
        participants == binding.participants,
        "participant set changed"
    );
    let package_hash = hex::encode(Sha256::digest(package.serialize()?));
    let consumed = path.join("consumed.json");
    if consumed.exists() {
        let prior: String = serde_json::from_slice(&read_private(&consumed)?)?;
        ensure!(
            prior == package_hash,
            "nonce already consumed by another package"
        );
        let saved: ShareRecord = serde_json::from_slice(&read_private(&path.join("share.json"))?)?;
        ensure!(
            saved.binding == *binding && saved.package_hash == package_hash,
            "stored share changed"
        );
        return Ok(SignatureShare::deserialize(&hex::decode(saved.share)?)?);
    }
    let record: NonceRecord = serde_json::from_slice(&read_private(&path.join("nonce.json"))?)?;
    ensure!(record.binding == *binding, "nonce intent changed");
    let nonce = SigningNonces::deserialize(&hex::decode(&record.nonce)?)?;
    let commitment = SigningCommitments::deserialize(&hex::decode(&record.commitment)?)?;
    ensure!(
        package.signing_commitment(key.identifier()) == Some(commitment)
            && *nonce.commitments() == commitment,
        "own commitment changed"
    );
    let alpha = frost::rerandomized::Randomizer::deserialize(&hex::decode(&binding.alpha)?)?;
    write_new(&consumed, &serde_json::to_vec(&package_hash)?)?;
    #[expect(
        deprecated,
        reason = "Orchard action supplies the explicit randomizer, matching pinned ZF API"
    )]
    let share = frost_rerandomized::sign(package, &nonce, key, alpha)?;
    write_new(
        &path.join("share.json"),
        &serde_json::to_vec(&ShareRecord {
            binding: binding.clone(),
            package_hash,
            share: hex::encode(share.serialize()),
        })?,
    )?;
    Ok(share)
}

/// Local harness coordinator. Each role persists only its OWN nonces and share.
/// The caller already holds fixture keys: this is not a remote signer service.
pub(super) fn sign(
    path: &Path,
    keys: &[KeyPackage],
    group: &PublicKeyPackage,
    message: &[u8; 32],
    alpha: &[u8; 32],
) -> Result<[u8; 64]> {
    let ids: Vec<_> = keys.iter().map(|k| *k.identifier()).collect();
    let mut commitments = BTreeMap::new();
    for key in keys {
        let binding = Binding::new(key, group, message, alpha, &ids)?;
        commitments.insert(
            *key.identifier(),
            round_one(&path.join(&binding.signer), key, &binding)?,
        );
    }
    let package = SigningPackage::new(commitments, message);
    let mut shares = BTreeMap::new();
    for key in keys {
        let binding = Binding::new(key, group, message, alpha, &ids)?;
        shares.insert(
            *key.identifier(),
            round_two(&path.join(&binding.signer), key, &binding, &package)?,
        );
    }
    let randomizer = frost::rerandomized::Randomizer::deserialize(alpha)?;
    let parameters =
        frost::rerandomized::RandomizedParams::from_randomizer(group.verifying_key(), randomizer);
    frost::rerandomized::aggregate(&package, &shares, group, &parameters)?
        .serialize()?
        .try_into()
        .map_err(|_| anyhow::anyhow!("invalid aggregate signature"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ff::PrimeField;
    #[test]
    fn signing_rounds_survive_restart_and_reject_package_rebinding_and_partial_writes() -> Result<()>
    {
        let (keys, group) = crate::lock::dkg_three()?;
        let alpha = pasta_curves::pallas::Scalar::from(7u64).to_repr();
        let message = [0x42; 32];
        let ids = [*keys[0].identifier(), *keys[1].identifier()];
        let root = std::env::temp_dir().join(format!(
            "sicara-frost-{:016x}",
            rand_core06::RngCore::next_u64(&mut OsRng)
        ));
        let result = (|| -> Result<()> {
            let left = Binding::new(&keys[0], &group, &message, &alpha, &ids)?;
            let right = Binding::new(&keys[1], &group, &message, &alpha, &ids)?;
            let a = root.join("left");
            let b = root.join("right");
            let ca = round_one(&a, &keys[0], &left)?;
            let cb = round_one(&b, &keys[1], &right)?;
            ensure!(
                round_one(&a, &keys[0], &left)? == ca,
                "restart changed nonce commitment"
            );
            let package =
                SigningPackage::new(BTreeMap::from([(ids[0], ca), (ids[1], cb)]), &message);
            let share_a = round_two(&a, &keys[0], &left, &package)?;
            ensure!(
                round_two(&a, &keys[0], &left, &package)?.serialize() == share_a.serialize(),
                "exact retry changed share"
            );
            let share_b = round_two(&b, &keys[1], &right, &package)?;
            let randomizer = frost::rerandomized::Randomizer::deserialize(&alpha)?;
            let parameters = frost::rerandomized::RandomizedParams::from_randomizer(
                group.verifying_key(),
                randomizer,
            );
            frost::rerandomized::aggregate(
                &package,
                &BTreeMap::from([(ids[0], share_a), (ids[1], share_b)]),
                &group,
                &parameters,
            )?;
            let other = SigningPackage::new(package.signing_commitments().clone(), &[0x43; 32]);
            ensure!(
                round_two(&a, &keys[0], &left, &other).is_err(),
                "nonce reused for another message"
            );
            let replacement = frost::round1::commit(keys[1].signing_share(), &mut OsRng).1;
            let changed = SigningPackage::new(
                BTreeMap::from([(ids[0], ca), (ids[1], replacement)]),
                &message,
            );
            ensure!(
                round_two(&a, &keys[0], &left, &changed).is_err(),
                "nonce reused for different commitments"
            );
            fs::remove_file(a.join("share.json"))?;
            ensure!(
                round_two(&a, &keys[0], &left, &package).is_err(),
                "ambiguous consumed nonce signed again"
            );
            let torn = root.join("torn");
            directory(&torn)?;
            write_new(&torn.join("intent.json"), b"{")?;
            ensure!(
                round_one(&torn, &keys[0], &left).is_err(),
                "partial intent retried"
            );
            Ok(())
        })();
        fs::remove_dir_all(root)?;
        result
    }
}
