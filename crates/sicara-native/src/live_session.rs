//! Client-local isolated sessions, scanning and explicitly gated exact-packet broadcasts.
//! Viewing material and decrypted notes are written ONLY under client/. This is
//! a one-machine test harness, not a claim of independent remote DKG parties.
use super::frost::keys::{KeyPackage, PublicKeyPackage};
use anyhow::{Result, anyhow, ensure};
use incrementalmerkletree::witness::IncrementalWitness;
use orchard::{
    keys::{FullViewingKey, Scope},
    note::{ExtractedNoteCommitment, Nullifier},
    note_encryption::{CompactAction, IronwoodDomain},
    tree::MerkleHashOrchard,
};
use rand::TryRng;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    time::Duration,
};
use tonic::transport::{ClientTlsConfig, Endpoint};
use zcash_client_backend::proto::service::{
    BlockId, BlockRange, ChainSpec, Empty, compact_tx_streamer_client::CompactTxStreamerClient,
};
use zcash_keys::{address::UnifiedAddress, encoding::AddressCodec};
use zcash_note_encryption::{EphemeralKeyBytes, try_compact_note_decryption};
use zcash_protocol::consensus::TEST_NETWORK;

#[path = "live_enrollment.rs"]
mod enrollment;
#[path = "live_fresh.rs"]
mod fresh;
#[path = "live_recovery.rs"]
mod recovery;
#[path = "live_refill.rs"]
mod refill;
#[path = "live_service.rs"]
mod service;
#[path = "live_sweep.rs"]
mod sweep;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    action: String,
    session: Option<String>,
    scenario: Option<String>,
    context: Option<String>,
    minimum: Option<String>,
    admission: Option<String>,
    source: Option<String>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Session {
    version: u8,
    id: String,
    birthday: u32,
    trust: String,
    collateral_addresses: Vec<(String, String)>,
    lender_transparent_address: String,
    #[serde(default)]
    sealed_enrollment: bool,
    // Sessions created before configurable collateral used this minimum.
    #[serde(default = "legacy_minimum")]
    minimum_zats: u64,
}
fn legacy_minimum() -> u64 {
    100_000
}
impl Session {
    fn collateral_zats(&self) -> u64 {
        self.minimum_zats + super::lock::COLLATERAL_MARGIN
    }
}
fn session_policy(directory: &Path) -> Result<Session> {
    let session: Session = serde_json::from_slice(&fs::read(directory.join("session.json"))?)?;
    ensure!(
        super::lock::ALLOWED_MINIMUMS.contains(&session.minimum_zats),
        "unsupported collateral policy"
    );
    Ok(session)
}
fn bytes32() -> Result<[u8; 32]> {
    let mut b = [0; 32];
    rand::rngs::SysRng.try_fill_bytes(&mut b)?;
    Ok(b)
}
fn dir(p: &Path) -> Result<()> {
    let mut b = fs::DirBuilder::new();
    b.mode(0o700);
    b.create(p)?;
    File::open(p.parent().ok_or_else(|| anyhow!("missing parent"))?)?.sync_all()?;
    Ok(())
}
fn save(p: &Path, v: &impl Serialize) -> Result<()> {
    let mut f = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(p)?;
    f.write_all(&serde_json::to_vec(v)?)?;
    f.sync_all()?;
    File::open(p.parent().ok_or_else(|| anyhow!("missing parent"))?)?.sync_all()?;
    Ok(())
}
fn replace_private(p: &Path, v: &impl Serialize) -> Result<()> {
    let temp = p.with_extension(format!("{}.tmp", hex::encode(bytes32()?)));
    save(&temp, v)?;
    fs::rename(temp, p)?;
    File::open(p.parent().ok_or_else(|| anyhow!("missing parent"))?)?.sync_all()?;
    Ok(())
}
fn address(fvk: &FullViewingKey) -> Result<String> {
    Ok(UnifiedAddress::from_receivers(
        Some(fvk.address_at(0u32, Scope::External)),
        None,
        None,
        None,
        None,
    )
    .ok_or_else(|| anyhow!("invalid receiver"))?
    .encode(&TEST_NETWORK))
}
fn root_dir() -> Result<PathBuf> {
    ensure!(
        Path::new("crates/sicara-native/Cargo.toml").is_file(),
        "run from Sicara root"
    );
    let p = PathBuf::from(".local/isolated-live");
    fs::create_dir_all(&p)?;
    fs::set_permissions(&p, fs::Permissions::from_mode(0o700))?;
    Ok(p)
}
fn session_dir(id: &str) -> Result<PathBuf> {
    ensure!(
        id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit()),
        "invalid session id"
    );
    Ok(root_dir()?.join(id))
}

/// One operator's scan, whose roots a second operator's mined blocks must confirm.
const MINED_ANCHOR_FLAG: &str = "--mined-anchor-route";
const MINED_ANCHOR_TRUST: &str = "zec-rocks-with-second-operator-mined-anchor";
async fn connect() -> Result<CompactTxStreamerClient<tonic::transport::Channel>> {
    let channel = Endpoint::from_static("https://testnet.zec.rocks:443")
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(30))
        .tls_config(ClientTlsConfig::new().with_webpki_roots())?
        .connect()
        .await?;
    let mut client = CompactTxStreamerClient::new(channel).max_decoding_message_size(4_000_000);
    ensure!(
        client
            .get_lightd_info(Empty {})
            .await?
            .into_inner()
            .chain_name
            == "test",
        "wrong network"
    );
    Ok(client)
}
async fn create() -> Result<Value> {
    let mut client = connect().await?;
    let tip = client
        .get_latest_block(ChainSpec {})
        .await?
        .into_inner()
        .height;
    ensure!((10..500_000_000).contains(&tip), "invalid testnet height");
    let id = hex::encode(&bytes32()?[..16]);
    let directory = session_dir(&id)?;
    dir(&directory)?;
    for role in ["client", "cosigner", "lender", "public"] {
        dir(&directory.join(role))?;
    }
    let mut receivers = Vec::new();
    let funding_key = loop {
        if let Some(sk) = Option::<orchard::keys::SpendingKey>::from(
            orchard::keys::SpendingKey::from_bytes(bytes32()?),
        ) {
            break sk;
        }
    };
    let funding_fvk = FullViewingKey::from(&funding_key);
    let funding_address = address(&funding_fvk)?;
    save(
        &directory.join("client/funding.json"),
        &json!({"version":1,"spendingKey":hex::encode(funding_key.to_bytes()),"fvk":hex::encode(funding_fvk.to_bytes())}),
    )?;
    save(
        &directory.join("public/funding.json"),
        &json!({"version":1,"address":funding_address,"birthday":tip.saturating_sub(2)}),
    )?;
    for scenario in ["release", "default", "recovery"] {
        let (keys, group) = super::lock::dkg_three()?;
        let fvk = super::client_fvk(&group)?;
        let (escrow_keys, escrow_group) = super::lock::dkg_three()?;
        let escrow = super::client_fvk(&escrow_group)?;
        let public = json!({"version":1,"network":"zcash-testnet","scenario":scenario,"group":hex::encode(group.serialize()?),"escrowGroup":hex::encode(escrow_group.serialize()?),"custodyKey":hex::encode(super::ak(&group)?),"escrowKey":hex::encode(super::ak(&escrow_group)?),"address":address(&fvk)?,"escrowAddress":address(&escrow)?,"birthday":tip.saturating_sub(2)});
        save(
            &directory.join("public").join(format!("{scenario}.json")),
            &public,
        )?;
        for (i, role) in ["client", "cosigner", "lender"].iter().enumerate() {
            let mut private = json!({"version":1,"scenario":scenario,"keyPackage":hex::encode(keys[i].serialize()?),"escrowKeyPackage":hex::encode(escrow_keys[i].serialize()?)});
            if i == 0 {
                private["fvk"] = json!(hex::encode(fvk.to_bytes()));
            }
            if i == 0 || i == 2 {
                private["escrowFvk"] = json!(hex::encode(escrow.to_bytes()));
            }
            save(
                &directory.join(role).join(format!("{scenario}.json")),
                &private,
            )?;
        }
        receivers.push((scenario.to_string(), address(&fvk)?));
    }
    let transparent = secp256k1::SecretKey::from_secret_bytes(bytes32()?)?;
    let public = secp256k1::PublicKey::from_secret_key(&transparent);
    let taddr =
        zcash_transparent::address::TransparentAddress::from_pubkey(&public).encode(&TEST_NETWORK);
    save(
        &directory.join("lender/transparent.json"),
        &json!({"network":"zcash-testnet","secretKey":hex::encode(transparent.to_secret_bytes())}),
    )?;
    save(
        &directory.join("public/lender.json"),
        &json!({"publicKey":hex::encode(public.serialize()),"address":taddr}),
    )?;
    let session = Session {
        version: 1,
        id: id.clone(),
        birthday: tip.saturating_sub(2) as u32,
        trust: "owner-approved-single-server-isolated-test-only".into(),
        collateral_addresses: receivers,
        lender_transparent_address: taddr,
        sealed_enrollment: false,
        minimum_zats: legacy_minimum(),
    };
    save(&directory.join("session.json"), &session)?;
    Ok(
        json!({"session":id,"directory":directory,"state":"keys-created-not-funded","birthday":session.birthday,"fundingAddress":funding_address,"rolesSeparatedOnDisk":true,"independentOperators":false,"viewingMaterialPrinted":false,"fundingEnabled":false,"broadcastEnabled":false}),
    )
}
fn read_fvk(directory: &Path, scenario: &str) -> Result<FullViewingKey> {
    if scenario == "lender-recovery" {
        let v: Value =
            serde_json::from_slice(&fs::read(directory.join("lender/recovery-receiver.json"))?)?;
        let bytes: [u8; 96] = hex::decode(
            v["fvk"]
                .as_str()
                .ok_or_else(|| anyhow!("missing lender receiver key"))?,
        )?
        .try_into()
        .map_err(|_| anyhow!("invalid lender receiver key"))?;
        return FullViewingKey::from_bytes(&bytes)
            .ok_or_else(|| anyhow!("invalid lender receiver"));
    }
    let (scenario, field) = scenario
        .strip_suffix("-escrow")
        .map_or((scenario, "fvk"), |s| (s, "escrowFvk"));
    let v: Value = serde_json::from_slice(&fs::read(
        directory.join("client").join(format!("{scenario}.json")),
    )?)?;
    let bytes = hex::decode(
        v[field]
            .as_str()
            .ok_or_else(|| anyhow!("client viewing key missing"))?,
    )?;
    FullViewingKey::from_bytes(
        &bytes
            .try_into()
            .map_err(|_| anyhow!("invalid viewing material"))?,
    )
    .ok_or_else(|| anyhow!("invalid viewing key"))
}
/// Bounded RPC batches, retaining every block from the original wallet birthday.
/// Continuity, accumulated tree and witnesses persist across all batch boundaries.
fn scan_ranges(start: u64, end: u64) -> Result<Vec<(u64, u64)>> {
    ensure!(
        start > 0 && end >= start && end - start < 100_000 && end < 500_000_000,
        "scan window exceeded; do not silently change birthday"
    );
    let mut ranges = Vec::new();
    let mut next = start;
    while next <= end {
        let last = (next + 999).min(end);
        ranges.push((next, last));
        next = last + 1;
    }
    Ok(ranges)
}

async fn scan(id: &str, scenario: &str) -> Result<Value> {
    ensure!(
        [
            "funding",
            "release",
            "default",
            "recovery",
            "release-escrow",
            "default-escrow",
            "recovery-escrow",
            "lender-recovery"
        ]
        .contains(&scenario),
        "invalid scenario"
    );
    let directory = session_dir(id)?;
    let s: Session = serde_json::from_slice(&fs::read(directory.join("session.json"))?)?;
    ensure!(s.version == 1 && s.id == id, "session mismatch");
    let fvk = read_fvk(&directory, scenario)?;
    let Some(ChainScan {
        tip,
        end,
        hash: final_hash,
        root,
        notes,
    }) = scan_chain(&fvk, s.birthday).await?
    else {
        return Ok(
            json!({"state":"awaiting-confirmations","session":id,"scenario":scenario,"tip":0,"broadcastEnabled":false}),
        );
    };
    let unspent = notes
        .iter()
        .filter(|n| n["spent"] == false && n["value"].as_str() != Some("0"))
        .count();
    scan_report(ScanOutcome {
        directory: &directory,
        id,
        scenario,
        tip,
        end,
        final_hash,
        root,
        notes,
        unspent,
    })
}

struct ChainScan {
    tip: u64,
    end: u64,
    hash: String,
    root: [u8; 32],
    notes: Vec<Value>,
}

/// Confirmed notes of one viewing key from its birthday. None until the window has blocks.
async fn scan_chain(fvk: &FullViewingKey, birthday: u32) -> Result<Option<ChainScan>> {
    let ivk = fvk.to_ivk(Scope::External).prepare();
    let mut client = connect().await?;
    let tip = client
        .get_latest_block(ChainSpec {})
        .await?
        .into_inner()
        .height;
    let end = tip.checked_sub(9).ok_or_else(|| anyhow!("tip too low"))?;
    if end < u64::from(birthday) {
        return Ok(None);
    }
    let ranges = scan_ranges(u64::from(birthday), end)?;
    let start = client
        .get_tree_state(BlockId {
            height: u64::from(birthday) - 1,
            hash: vec![],
        })
        .await?
        .into_inner();
    ensure!(
        start.network == "test" && start.height == u64::from(birthday) - 1,
        "bad birthday state"
    );
    let mut tree = start.ironwood_tree()?;
    let mut prev = hex::decode(&start.hash)?;
    prev.reverse();
    let mut expected = u64::from(birthday);
    let mut found: Vec<(Value, IncrementalWitness<MerkleHashOrchard, 32>, [u8; 32])> = Vec::new();
    let mut spent = std::collections::BTreeSet::new();
    for (batch_start, batch_end) in ranges {
        let mut stream = client
            .get_block_range(BlockRange {
                start: Some(BlockId {
                    height: batch_start,
                    hash: vec![],
                }),
                end: Some(BlockId {
                    height: batch_end,
                    hash: vec![],
                }),
                pool_types: vec![],
            })
            .await?
            .into_inner();
        while let Some(block) = stream.message().await? {
            ensure!(
                block.height == expected && block.prev_hash == prev && block.hash.len() == 32,
                "compact chain discontinuity"
            );
            prev = block.hash;
            expected += 1;
            for tx in block.vtx {
                for (index, a) in tx.ironwood_actions.iter().enumerate() {
                    let nf_bytes: [u8; 32] = a.nullifier.as_slice().try_into()?;
                    spent.insert(nf_bytes);
                    let nf = Option::<Nullifier>::from(Nullifier::from_bytes(&nf_bytes))
                        .ok_or_else(|| anyhow!("invalid nullifier"))?;
                    let cmx = Option::<ExtractedNoteCommitment>::from(
                        ExtractedNoteCommitment::from_bytes(&a.cmx.as_slice().try_into()?),
                    )
                    .ok_or_else(|| anyhow!("invalid commitment"))?;
                    let leaf = MerkleHashOrchard::from_cmx(&cmx);
                    for (_, w, _) in &mut found {
                        w.append(leaf).map_err(|_| anyhow!("witness full"))?;
                    }
                    tree.append(leaf).map_err(|_| anyhow!("tree full"))?;
                    let action = CompactAction::from_parts(
                        nf,
                        cmx,
                        EphemeralKeyBytes(a.ephemeral_key.as_slice().try_into()?),
                        a.ciphertext.as_slice().try_into()?,
                    );
                    if let Some((note, recipient)) = try_compact_note_decryption(
                        &IronwoodDomain::for_compact_action(&action),
                        &ivk,
                        &action,
                    ) {
                        ensure!(
                            ExtractedNoteCommitment::from(note.commitment()) == cmx,
                            "decrypted commitment mismatch"
                        );
                        let nullifier = note.nullifier(fvk).to_bytes();
                        let mut txid = tx.txid.clone();
                        txid.reverse();
                        let private = json!({"txid":hex::encode(txid),"action":index,"cmx":hex::encode(cmx.to_bytes()),"height":block.height,"value":note.value().inner().to_string(),"recipient":hex::encode(recipient.to_raw_address_bytes()),"rho":hex::encode(note.rho().to_bytes()),"rseed":hex::encode(note.rseed().as_bytes()),"nullifier":hex::encode(nullifier)});
                        found.push((
                            private,
                            IncrementalWitness::from_tree(tree.clone())
                                .ok_or_else(|| anyhow!("empty witness"))?,
                            nullifier,
                        ));
                    }
                }
            }
        }
        ensure!(expected == batch_end + 1, "incomplete compact batch");
    }
    ensure!(expected == end + 1, "incomplete compact stream");
    let final_state = client
        .get_tree_state(BlockId {
            height: end,
            hash: vec![],
        })
        .await?
        .into_inner();
    let mut hash = prev;
    hash.reverse();
    ensure!(
        final_state.height == end
            && final_state.network == "test"
            && final_state.hash.to_lowercase() == hex::encode(hash)
            && final_state.ironwood_tree()?.root() == tree.root(),
        "root/hash mismatch or observed reorg"
    );
    let mut notes = Vec::new();
    for (mut n, w, nf) in found {
        ensure!(w.root() == tree.root(), "witness root mismatch");
        let path = w.path().ok_or_else(|| anyhow!("missing note path"))?;
        n["position"] = json!(u64::from(path.position()));
        n["path"] = json!(
            path.path_elems()
                .iter()
                .map(|h| hex::encode(h.to_bytes()))
                .collect::<Vec<_>>()
        );
        n["spent"] = json!(spent.contains(&nf));
        notes.push(n);
    }
    Ok(Some(ChainScan {
        tip,
        end,
        hash: final_state.hash,
        root: tree.root().to_bytes(),
        notes,
    }))
}

struct ScanOutcome<'a> {
    directory: &'a Path,
    id: &'a str,
    scenario: &'a str,
    tip: u64,
    end: u64,
    final_hash: String,
    root: [u8; 32],
    notes: Vec<Value>,
    unspent: usize,
}

fn scan_report(o: ScanOutcome<'_>) -> Result<Value> {
    let ScanOutcome {
        directory,
        id,
        scenario,
        tip,
        end,
        final_hash,
        root,
        notes,
        unspent,
    } = o;
    let mut funding_verified = false;
    let mut funding_confirmations = 0;
    if scenario == "funding" {
        let receipt_path = directory.join("public/funding-receipt.json");
        if receipt_path.exists() {
            let receipt: Value = serde_json::from_slice(&fs::read(receipt_path)?)?;
            ensure!(
                receipt["session"] == id,
                "funding receipt identity mismatch"
            );
            let amount = receipt["amountZats"]
                .as_str()
                .ok_or_else(|| anyhow!("missing funding amount"))?
                .parse::<u64>()?;
            let fee = receipt["feeZats"]
                .as_str()
                .ok_or_else(|| anyhow!("missing funding fee"))?
                .parse::<u64>()?;
            ensure!(
                amount
                    .checked_add(fee)
                    .is_some_and(|total| total <= 1_000_000),
                "funding receipt exceeds grant"
            );
            let matches: Vec<_> = notes
                .iter()
                .filter(|n| {
                    n["txid"] == receipt["txid"]
                        && n["value"] == receipt["amountZats"]
                        && n["spent"] == false
                })
                .collect();
            ensure!(matches.len() <= 1, "ambiguous funding receipt");
            funding_verified = matches.len() == 1;
            if funding_verified {
                let received_height = matches[0]["height"]
                    .as_u64()
                    .ok_or_else(|| anyhow!("missing deposit height"))?;
                funding_confirmations = tip - received_height + 1;
                ensure!(funding_confirmations >= 10, "funding is not confirmed");
            }
            replace_private(
                &directory.join("public/funding-observation.json"),
                &json!({"session":id,"txid":receipt["txid"],"confirmed":funding_verified,"confirmations":funding_confirmations,"tip":tip,"anchorHeight":end,"anchorHash":final_hash,"trust":"owner-approved-single-server-isolated-test-only","scope":"as-of-confirmed-anchor-not-current-unspent-proof"}),
            )?;
        }
    }

    replace_private(
        &directory
            .join("client")
            .join(format!("{scenario}-scan.json")),
        &json!({"version":1,"session":id,"scenario":scenario,"tip":tip,"anchorHeight":end,"blockHash":final_hash,"root":hex::encode(root),"notes":notes}),
    )?;
    Ok(
        json!({"session":id,"scenario":scenario,"state":if unspent>0{"confirmed-note-found"}else{"awaiting-deposit"},"confirmedUnspentNotes":unspent,"tip":tip,"anchorHeight":end,"root":hex::encode(root),"fundingReceiptVerified":funding_verified,"fundingConfirmations":funding_confirmations,"valuesPrinted":false,"broadcastEnabled":false}),
    )
}
/// Operational client checks: never open a peer's key-share file.
fn audit_client_session(id: &str) -> Result<()> {
    let d = session_dir(id)?;
    audit_client_directory(&d, id)
}
fn audit_client_directory(d: &Path, id: &str) -> Result<()> {
    let s: Session = serde_json::from_slice(&fs::read(d.join("session.json"))?)?;
    ensure!(s.id == id && s.version == 1, "wrong client session");
    let funding: Value = serde_json::from_slice(&fs::read(d.join("client/funding.json"))?)?;
    let raw: [u8; 32] = hex::decode(
        funding["spendingKey"]
            .as_str()
            .ok_or_else(|| anyhow!("missing client funding key"))?,
    )?
    .try_into()
    .map_err(|_| anyhow!("invalid client key"))?;
    let sk =
        Option::<orchard::keys::SpendingKey>::from(orchard::keys::SpendingKey::from_bytes(raw))
            .ok_or_else(|| anyhow!("invalid client key"))?;
    ensure!(
        orchard::keys::FullViewingKey::from(&sk) == read_fvk(d, "funding")?,
        "client funding key mismatch"
    );
    for name in if s.sealed_enrollment {
        vec!["default"]
    } else {
        vec!["release", "default", "recovery"]
    } {
        let public: Value =
            serde_json::from_slice(&fs::read(d.join(format!("public/{name}.json")))?)?;
        let own: Value = serde_json::from_slice(&fs::read(d.join(format!("client/{name}.json")))?)?;
        let group = PublicKeyPackage::deserialize(&hex::decode(
            public["group"]
                .as_str()
                .ok_or_else(|| anyhow!("missing group"))?,
        )?)?;
        let valid_share = if s.sealed_enrollment {
            own["sealedEnrollment"] == true
                && own["keyPackage"].is_null()
                && public["sealedEnrollment"] == true
        } else {
            let key = KeyPackage::deserialize(&hex::decode(
                own["keyPackage"]
                    .as_str()
                    .ok_or_else(|| anyhow!("missing client share"))?,
            )?)?;
            key.identifier() == &crate::frost::Identifier::try_from(1u16)?
                && group.verifying_shares().get(key.identifier()) == Some(key.verifying_share())
        };
        ensure!(
            valid_share
                && read_fvk(d, name)?.to_bytes()[..32] == crate::ak(&group)?
                && public["address"] == address(&read_fvk(d, name)?)?,
            "client custody mismatch"
        );
    }
    Ok(())
}
fn audit_session(id: &str) -> Result<Value> {
    use reddsa_frost::frost::redpallas::keys::{KeyPackage, PublicKeyPackage};
    let directory = session_dir(id)?;
    let session: Session = serde_json::from_slice(&fs::read(directory.join("session.json"))?)?;
    ensure!(session.id == id && session.version == 1, "wrong session");
    ensure!(
        !session.sealed_enrollment,
        "all-role audit is not valid for sealed enrollment"
    );
    let funding = read_fvk(&directory, "funding")?;
    let secret: Value = serde_json::from_slice(&fs::read(directory.join("client/funding.json"))?)?;
    let raw: [u8; 32] = hex::decode(
        secret["spendingKey"]
            .as_str()
            .ok_or_else(|| anyhow!("missing funding key"))?,
    )?
    .try_into()
    .map_err(|_| anyhow!("wrong funding key length"))?;
    let key =
        Option::<orchard::keys::SpendingKey>::from(orchard::keys::SpendingKey::from_bytes(raw))
            .ok_or_else(|| anyhow!("bad funding key"))?;
    let public: Value = serde_json::from_slice(&fs::read(directory.join("public/funding.json"))?)?;
    ensure!(
        FullViewingKey::from(&key) == funding && public["address"] == address(&funding)?,
        "funding key/receiver mismatch"
    );
    ensure!(
        fs::metadata(directory.join("client/funding.json"))?
            .permissions()
            .mode()
            & 0o077
            == 0,
        "insecure funding key permissions"
    );
    let mut custody_keys = std::collections::BTreeSet::new();
    for scenario in ["release", "default", "recovery"] {
        let public: Value = serde_json::from_slice(&fs::read(
            directory.join("public").join(format!("{scenario}.json")),
        )?)?;
        ensure!(
            public["fvk"].is_null()
                && public["escrowFvk"].is_null()
                && public["keyPackage"].is_null(),
            "private material in public metadata"
        );
        let decode = |name: &str| -> Result<PublicKeyPackage> {
            Ok(PublicKeyPackage::deserialize(&hex::decode(
                public[name]
                    .as_str()
                    .ok_or_else(|| anyhow!("missing public key"))?,
            )?)?)
        };
        let group = decode("group")?;
        let escrow_group = decode("escrowGroup")?;
        let fvk = read_fvk(&directory, scenario)?;
        ensure!(
            super::ak(&group)? == fvk.to_bytes()[..32],
            "viewing/spend key mismatch"
        );
        ensure!(
            public["address"] == address(&fvk)?,
            "deposit receiver mismatch"
        );
        ensure!(
            custody_keys.insert(hex::encode(super::ak(&group)?)),
            "reused custody key"
        );
        ensure!(
            super::ak(&group)? != super::ak(&escrow_group)?,
            "custody and escrow keys reused"
        );
        let mut seen = std::collections::BTreeSet::new();
        for role in ["client", "cosigner", "lender"] {
            let file = directory.join(role).join(format!("{scenario}.json"));
            ensure!(
                fs::symlink_metadata(&file)?.is_file()
                    && fs::metadata(&file)?.permissions().mode() & 0o077 == 0,
                "insecure share permissions"
            );
            let private: Value = serde_json::from_slice(&fs::read(file)?)?;
            ensure!(
                role == "client" || private["fvk"].is_null(),
                "collateral viewing key outside client"
            );
            ensure!(
                role != "cosigner" || private["escrowFvk"].is_null(),
                "escrow viewing key sent to cosigner"
            );
            let key = KeyPackage::deserialize(&hex::decode(
                private["keyPackage"]
                    .as_str()
                    .ok_or_else(|| anyhow!("missing share"))?,
            )?)?;
            let escrow = KeyPackage::deserialize(&hex::decode(
                private["escrowKeyPackage"]
                    .as_str()
                    .ok_or_else(|| anyhow!("missing escrow share"))?,
            )?)?;
            ensure!(
                key.verifying_key() == group.verifying_key()
                    && group.verifying_shares().get(key.identifier())
                        == Some(key.verifying_share()),
                "share/group mismatch"
            );
            ensure!(
                escrow.verifying_key() == escrow_group.verifying_key()
                    && escrow_group.verifying_shares().get(escrow.identifier())
                        == Some(escrow.verifying_share()),
                "escrow share/group mismatch"
            );
            ensure!(
                seen.insert(hex::encode(key.identifier().serialize())),
                "reused signer identifier"
            );
            if role != "cosigner" {
                let raw: [u8; 96] = hex::decode(
                    private["escrowFvk"]
                        .as_str()
                        .ok_or_else(|| anyhow!("missing escrow viewing key"))?,
                )?
                .try_into()
                .map_err(|_| anyhow!("wrong escrow key length"))?;
                let escrow_fvk = FullViewingKey::from_bytes(&raw)
                    .ok_or_else(|| anyhow!("bad escrow viewing key"))?;
                ensure!(
                    super::ak(&escrow_group)? == escrow_fvk.to_bytes()[..32]
                        && public["escrowAddress"] == address(&escrow_fvk)?,
                    "escrow receiver mismatch"
                );
            }
        }
    }
    Ok(
        json!({"session":id,"state":"local-key-audit-passed","scenarios":3,"collateralViewingKeyClientOnly":true,"independentOperators":false,"readyForFundedLock":false,"broadcastEnabled":false}),
    )
}
fn audit_funding_note(id: &str) -> Result<Value> {
    audit_client_session(id)?;
    let directory = session_dir(id)?;
    let scan: Value =
        serde_json::from_slice(&fs::read(directory.join("client/funding-scan.json"))?)?;
    let receipt: Value =
        serde_json::from_slice(&fs::read(directory.join("public/funding-receipt.json"))?)?;
    ensure!(
        scan["session"] == id && scan["scenario"] == "funding" && receipt["session"] == id,
        "funding witness identity mismatch"
    );
    let root: [u8; 32] = hex::decode(
        scan["root"]
            .as_str()
            .ok_or_else(|| anyhow!("missing root"))?,
    )?
    .try_into()
    .map_err(|_| anyhow!("wrong root length"))?;
    let anchor = Option::<orchard::Anchor>::from(orchard::Anchor::from_bytes(root))
        .ok_or_else(|| anyhow!("invalid anchor"))?;
    let tip = scan["tip"].as_u64().ok_or_else(|| anyhow!("missing tip"))?;
    let anchor_height = scan["anchorHeight"]
        .as_u64()
        .ok_or_else(|| anyhow!("missing anchor height"))?;
    ensure!(
        anchor_height.checked_add(9) == Some(tip),
        "invalid confirmation boundary"
    );
    let notes = scan["notes"]
        .as_array()
        .ok_or_else(|| anyhow!("missing notes"))?;
    let matches: Vec<_> = notes
        .iter()
        .filter(|n| {
            n["txid"] == receipt["txid"]
                && n["spent"] == false
                && n["value"] == receipt["amountZats"]
        })
        .collect();
    ensure!(matches.len() == 1, "one confirmed funding note required");
    let received_height = matches[0]["height"]
        .as_u64()
        .ok_or_else(|| anyhow!("missing note height"))?;
    ensure!(
        received_height <= anchor_height,
        "note not under confirmed anchor"
    );
    let (note, _) =
        super::live_transfer::scanned_note(matches[0], &read_fvk(&directory, "funding")?, anchor)?;
    ensure!(
        note.value().inner() == 900_000,
        "unexpected authorized funding note"
    );
    let report = json!({"session":id,"state":"live-funding-witness-audit-passed","txid":receipt["txid"],"anchorHeight":anchor_height,"confirmationsAtScan":tip-received_height+1,"commitmentPathAndOwnerVerified":true,"valuesPrinted":false,"readyForFundedLock":false,"broadcastEnabled":false,"scope":"client-funding-note-under-previously-observed-test-root; not-a-collateral-lock-or-fresh-unspent-proof"});
    replace_private(
        &directory.join("public/funding-witness-audit.json"),
        &report,
    )?;
    Ok(report)
}
async fn prepare_funding_spend(id: &str, split: bool) -> Result<Value> {
    if split {
        audit_client_session(id)?;
    }
    scan(id, "funding").await?;
    let directory = session_dir(id)?;
    let auth: Value = serde_json::from_slice(&fs::read(
        directory.join("public/funding-authorization.json"),
    )?)?;
    ensure!(
        auth["session"] == id && auth["network"] == "zcash-testnet",
        "funding authorization mismatch"
    );
    let destination = UnifiedAddress::decode(
        &TEST_NETWORK,
        auth["returnAddress"]
            .as_str()
            .ok_or_else(|| anyhow!("missing return address"))?,
    )?;
    let to = *destination
        .orchard()
        .ok_or_else(|| anyhow!("shielded return receiver required"))?;
    let scan: Value =
        serde_json::from_slice(&fs::read(directory.join("client/funding-scan.json"))?)?;
    ensure!(
        scan["session"] == id && scan["scenario"] == "funding",
        "scan identity mismatch"
    );
    let scan_tip = scan["tip"]
        .as_u64()
        .ok_or_else(|| anyhow!("missing scan tip"))?;
    let height = scan["anchorHeight"]
        .as_u64()
        .ok_or_else(|| anyhow!("missing anchor height"))?;
    ensure!(
        height.checked_add(9) == Some(scan_tip),
        "insufficient confirmations"
    );
    let mut client = connect().await?;
    let tip = client
        .get_latest_block(ChainSpec {})
        .await?
        .into_inner()
        .height;
    ensure!(
        tip >= scan_tip && tip <= scan_tip + 2,
        "rescan before preparing a return"
    );
    let state = client
        .get_tree_state(BlockId {
            height,
            hash: vec![],
        })
        .await?
        .into_inner();
    ensure!(
        state.network == "test"
            && state.height == height
            && scan["blockHash"] == state.hash
            && scan["root"] == hex::encode(state.ironwood_tree()?.root().to_bytes()),
        "return anchor changed"
    );
    let fvk = read_fvk(&directory, "funding")?;
    let secret: Value = serde_json::from_slice(&fs::read(directory.join("client/funding.json"))?)?;
    let key: [u8; 32] = hex::decode(
        secret["spendingKey"]
            .as_str()
            .ok_or_else(|| anyhow!("missing client key"))?,
    )?
    .try_into()
    .map_err(|_| anyhow!("invalid client key length"))?;
    let sk =
        Option::<orchard::keys::SpendingKey>::from(orchard::keys::SpendingKey::from_bytes(key))
            .ok_or_else(|| anyhow!("invalid client key"))?;
    ensure!(FullViewingKey::from(&sk) == fvk, "client key mismatch");
    let notes = scan["notes"]
        .as_array()
        .ok_or_else(|| anyhow!("missing scanned notes"))?;
    let unspent: Vec<_> = notes
        .iter()
        .filter(|n| n["spent"] == false && n["value"].as_str() != Some("0"))
        .collect();
    ensure!(
        unspent.len() == 1,
        "expected one funding note; manual reconciliation required"
    );
    let root = state.ironwood_tree()?.root().into();
    let (note, path) = super::live_transfer::scanned_note(unspent[0], &fvk, root)?;
    ensure!(
        note.value().inner() <= 1_000_000,
        "funding note exceeds authorized budget"
    );
    let receivers = if split {
        let mut addresses = Vec::new();
        for scenario in ["release", "default", "recovery"] {
            addresses.push(read_fvk(&directory, scenario)?.address_at(0u32, Scope::External));
        }
        Some(
            <[orchard::Address; 3]>::try_from(addresses)
                .map_err(|_| anyhow!("missing test receivers"))?,
        )
    } else {
        None
    };
    let lender: Value =
        serde_json::from_slice(&fs::read(directory.join("lender/transparent.json"))?)?;
    let lender_bytes: [u8; 32] = hex::decode(
        lender["secretKey"]
            .as_str()
            .ok_or_else(|| anyhow!("lender key unavailable"))?,
    )?
    .try_into()
    .map_err(|_| anyhow!("invalid lender key length"))?;
    let lender_key = secp256k1::SecretKey::from_secret_bytes(lender_bytes)?;
    let lender_address = zcash_transparent::address::TransparentAddress::from_pubkey(
        &secp256k1::PublicKey::from_secret_key(&lender_key),
    );
    let session: Session = serde_json::from_slice(&fs::read(directory.join("session.json"))?)?;
    ensure!(
        session.id == id
            && session.lender_transparent_address == lender_address.encode(&TEST_NETWORK),
        "lender destination mismatch"
    );
    // Write-ahead single-input decision. A crash blocks a replacement builder;
    // reconcile this intent instead of creating another signed transaction.
    save(
        &directory.join("client/funding-spend-intent.json"),
        &json!({"version":1,"session":id,"kind":if split {"split"}else{"return"},"nullifier":unspent[0]["nullifier"],"destination":auth["returnAddress"],"anchorHeight":height,"anchorHash":state.hash}),
    )?;
    let tx = match receivers {
        Some(receivers) => super::live_transfer::split_note(
            &sk,
            note,
            path,
            root,
            receivers,
            &lender_address,
            u32::try_from(tip)?,
        )?,
        None => super::live_transfer::return_note(&sk, note, path, root, to, u32::try_from(tip)?)?,
    };
    let mut raw = Vec::new();
    tx.write(&mut raw)?;
    save(
        &directory.join(if split {
            "client/funding-split.json"
        } else {
            "client/funding-return.json"
        }),
        &json!({"version":1,"session":id,"network":"zcash-testnet","txid":tx.txid().to_string(),"rawTransaction":hex::encode(raw),"expiryHeight":u32::from(tx.expiry_height()),"anchorHeight":height,"anchorHash":state.hash}),
    )?;
    Ok(
        json!({"session":id,"state":if split {"three-scenario-split-prepared-not-broadcast"}else{"shielded-return-prepared-not-broadcast"},"txid":tx.txid().to_string(),"expiryHeight":u32::from(tx.expiry_height()),"broadcastEnabled":false,"valuesPrinted":false}),
    )
}
/// Builds live proposals without issuing signing authority. The exact confirmed
/// split transaction, lender output and client-local note must all agree.
async fn prepare_lock(id: &str, scenario: &str, freeze: bool) -> Result<Value> {
    prepare_lock_with_offset(id, scenario, freeze, 240).await
}
async fn prepare_lock_with_offset(
    id: &str,
    scenario: &str,
    freeze: bool,
    offset: u32,
) -> Result<Value> {
    ensure!(
        [80, 240].contains(&offset),
        "invalid isolated lock schedule"
    );
    let slot = ["release", "default", "recovery"]
        .iter()
        .position(|v| *v == scenario)
        .ok_or_else(|| anyhow!("invalid collateral scenario"))?;
    audit_client_session(id)?;
    let directory = session_dir(id)?;
    // A second operator already confirmed this exact scan's root. Rescanning here would
    // lock against a newer root nobody confirmed, so that scan stays usable for longer.
    let confirmed_scan = session_policy(&directory)?.trust == MINED_ANCHOR_TRUST;
    if !confirmed_scan {
        scan(id, scenario).await?;
    }
    let record: Value = serde_json::from_slice(&fs::read(
        directory.join(format!("client/{scenario}-scan.json")),
    )?)?;
    let split: Value =
        serde_json::from_slice(&fs::read(directory.join("client/funding-split.json"))?)?;
    ensure!(
        split["session"] == id && split["network"] == "zcash-testnet",
        "split identity mismatch"
    );
    let notes = record["notes"]
        .as_array()
        .ok_or_else(|| anyhow!("missing collateral notes"))?;
    let notes: Vec<_> = notes
        .iter()
        .filter(|n| n["spent"] == false && n["value"].as_str() != Some("0"))
        .collect();
    ensure!(
        notes.len() == 1 && notes[0]["txid"] == split["txid"],
        "one confirmed split collateral note required"
    );
    let height = record["anchorHeight"]
        .as_u64()
        .ok_or_else(|| anyhow!("missing anchor"))?;
    let scan_tip = record["tip"]
        .as_u64()
        .ok_or_else(|| anyhow!("missing scan height"))?;
    let mut rpc = connect().await?;
    let tip = rpc
        .get_latest_block(ChainSpec {})
        .await?
        .into_inner()
        .height;
    ensure!(
        height.checked_add(9) == Some(scan_tip)
            && tip >= scan_tip
            && tip <= scan_tip + if confirmed_scan { 60 } else { 2 },
        "stale collateral scan"
    );
    let state = rpc
        .get_tree_state(BlockId {
            height,
            hash: vec![],
        })
        .await?
        .into_inner();
    let anchor = state.ironwood_tree()?.root().into();
    ensure!(
        state.network == "test"
            && record["blockHash"] == state.hash
            && record["root"] == hex::encode(state.ironwood_tree()?.root().to_bytes()),
        "collateral anchor changed"
    );
    let fvk = read_fvk(&directory, scenario)?;
    let (note, path) = super::live_transfer::scanned_note(notes[0], &fvk, anchor)?;
    ensure!(
        note.value().inner() == session_policy(&directory)?.collateral_zats(),
        "isolated collateral budget changed"
    );
    let session: Session = serde_json::from_slice(&fs::read(directory.join("session.json"))?)?;
    let public_key = if directory.join("public/lender.json").exists() {
        let v: Value = serde_json::from_slice(&fs::read(directory.join("public/lender.json"))?)?;
        secp256k1::PublicKey::from_slice(&hex::decode(
            v["publicKey"]
                .as_str()
                .ok_or_else(|| anyhow!("missing lender public key"))?,
        )?)?
    } else {
        ensure!(freeze, "public lender setup required");
        let v: Value =
            serde_json::from_slice(&fs::read(directory.join("lender/transparent.json"))?)?;
        let raw: [u8; 32] = hex::decode(
            v["secretKey"]
                .as_str()
                .ok_or_else(|| anyhow!("missing lender key"))?,
        )?
        .try_into()
        .map_err(|_| anyhow!("invalid lender key"))?;
        secp256k1::PublicKey::from_secret_key(&secp256k1::SecretKey::from_secret_bytes(raw)?)
    };
    let lender_address = zcash_transparent::address::TransparentAddress::from_pubkey(&public_key);
    ensure!(
        session.lender_transparent_address == lender_address.encode(&TEST_NETWORK),
        "lender address changed"
    );
    // This public timelock input is deliberately visible; no collateral key is sent.
    let utxos = rpc
        .get_address_utxos(zcash_client_backend::proto::service::GetAddressUtxosArg {
            addresses: vec![session.lender_transparent_address],
            start_height: u64::from(session.birthday),
            max_entries: 100,
        })
        .await?
        .into_inner()
        .address_utxos;
    let mut txid = hex::decode(
        split["txid"]
            .as_str()
            .ok_or_else(|| anyhow!("missing split txid"))?,
    )?;
    txid.reverse();
    let output_index = if split["fundingMode"] == "single-default" {
        ensure!(
            scenario == "default" && split["lenderOutputIndex"] == 0,
            "invalid single-test lender input"
        );
        0
    } else {
        slot as u32
    };
    let found: Vec<_> = utxos
        .iter()
        .filter(|u| u.txid == txid && u.index == output_index as i32)
        .collect();
    ensure!(found.len() == 1, "dedicated lender UTXO unavailable");
    let utxo = found[0];
    ensure!(
        utxo.height > 0
            && utxo.height <= height
            && utxo.value_zat == 10_000
            && utxo.script
                == zcash_transparent::address::Script::from(lender_address.script())
                    .0
                    .0,
        "lender UTXO does not match policy"
    );
    let outpoint = zcash_transparent::bundle::OutPoint::new(
        txid.try_into().map_err(|_| anyhow!("bad transaction ID"))?,
        output_index,
    );
    let client = read_fvk(&directory, "funding")?.address_at(0u32, Scope::External);
    let private: Value = serde_json::from_slice(&fs::read(
        directory.join(format!("client/{scenario}.json")),
    )?)?;
    let escrow: [u8; 96] = hex::decode(
        private["escrowFvk"]
            .as_str()
            .ok_or_else(|| anyhow!("missing escrow viewing material"))?,
    )?
    .try_into()
    .map_err(|_| anyhow!("invalid escrow viewing material"))?;
    let escrow_viewing =
        FullViewingKey::from_bytes(&escrow).ok_or_else(|| anyhow!("invalid escrow key"))?;
    let escrow = escrow_viewing.address_at(0u32, Scope::External);
    let tip = u32::try_from(tip)?;
    let maturity = tip
        // New unsigned proposals need room for real cross-chain confirmations.
        // Existing frozen schedules are immutable and must never be rewritten.
        .checked_add(offset)
        .ok_or_else(|| anyhow!("height overflow"))?;
    let cutoff = maturity - 20;
    let (default, release) = super::lock::prepare_live_lock(super::lock::LiveLock {
        custody: &fvk,
        note,
        path,
        anchor,
        return_to: client,
        escrow_to: escrow,
        lender_public_key: public_key,
        lender_outpoint: outpoint.clone(),
        tip,
        maturity,
        release_cutoff: cutoff,
        minimum: session_policy(&directory)?.minimum_zats,
    })?;
    // Recheck after proving; an old root cannot silently authorize a new proposal.
    let recheck = rpc
        .get_tree_state(BlockId {
            height,
            hash: vec![],
        })
        .await?
        .into_inner();
    ensure!(
        recheck.hash == state.hash
            && recheck.ironwood_tree()?.root() == state.ironwood_tree()?.root(),
        "anchor reorganized during proposal"
    );
    save(
        &directory.join(format!("client/{scenario}-default-draft.json")),
        &default,
    )?;
    save(
        &directory.join(format!("client/{scenario}-release-draft.json")),
        &release,
    )?;
    for role in ["cosigner", "lender"] {
        save(
            &directory
                .join(role)
                .join(format!("{scenario}-release-proposal.json")),
            &json!({"session":id,"scenario":scenario,"redactedPczt":release.redacted_pczt,"digest":release.digest,"custodyKey":release.custody_key,"nullifier":release.nullifier,"maturity":maturity,"releaseCutoff":cutoff}),
        )?;
    }
    if freeze {
        for role in ["client", "cosigner", "lender"] {
            ensure!(
                !directory
                    .join(role)
                    .join(format!("{scenario}-decision.json"))
                    .exists(),
                "prior scenario decision exists"
            );
        }
        let public: Value = serde_json::from_slice(&fs::read(
            directory.join(format!("public/{scenario}.json")),
        )?)?;
        let group = PublicKeyPackage::deserialize(&hex::decode(
            public["group"]
                .as_str()
                .ok_or_else(|| anyhow!("missing custody group"))?,
        )?)?;
        let mut signers = Vec::new();
        for role in ["client", "cosigner"] {
            let private: Value = serde_json::from_slice(&fs::read(
                directory.join(role).join(format!("{scenario}.json")),
            )?)?;
            signers.push(KeyPackage::deserialize(&hex::decode(
                private["keyPackage"]
                    .as_str()
                    .ok_or_else(|| anyhow!("missing signing share"))?,
            )?)?);
        }
        let decision = json!({"session":id,"scenario":scenario,"kind":"frozen-common-ceiling-default","nullifier":default.nullifier,"digest":default.digest});
        for role in ["client", "cosigner", "lender"] {
            save(
                &directory
                    .join(role)
                    .join(format!("{scenario}-decision.json")),
                &decision,
            )?;
        }
        let (tx, frozen) = super::lock::sign_live_default(super::lock::LiveDefaultSigning {
            minimum: session_policy(&directory)?.minimum_zats,
            proposal: &default,
            signers: &signers,
            group: &group,
            lender_secret: &{
                let v: Value =
                    serde_json::from_slice(&fs::read(directory.join("lender/transparent.json"))?)?;
                secp256k1::SecretKey::from_secret_bytes(
                    hex::decode(
                        v["secretKey"]
                            .as_str()
                            .ok_or_else(|| anyhow!("missing lender key"))?,
                    )?
                    .try_into()
                    .map_err(|_| anyhow!("invalid lender key"))?,
                )?
            },
            lender_outpoint: outpoint,
            escrow_viewing: &escrow_viewing.to_ivk(Scope::External),
            anchor,
            tip,
            directory: &directory.join(format!("{scenario}-signing")),
        })?;
        let mut raw = Vec::new();
        tx.write(&mut raw)?;
        save(
            &directory.join(format!("client/{scenario}-signed-default.json")),
            &json!({"version":1,"session":id,"scenario":scenario,"network":"zcash-testnet","txid":tx.txid().to_string(),"rawTransaction":hex::encode(raw),"frozen":frozen,"anchorHeight":height,"anchorHash":state.hash,"root":default.anchor}),
        )?;
        let report = json!({"session":id,"scenario":scenario,"state":"live-default-frozen-not-borrowed","defaultTxid":tx.txid().to_string(),"defaultDigest":default.digest,
            "anchorHeight":height,"anchorHash":state.hash,"root":default.anchor,"custodyKey":default.custody_key,"nullifier":default.nullifier,"lenderOutpointHash":frozen.lender_outpoint,"maturityHeight":maturity,"releaseExpiryHeight":cutoff,
            "commonMinimumVerified":true,"independentOperators":false,"broadcastEnabled":false,"valuesPrinted":false});
        save(
            &directory.join(format!("public/{scenario}-frozen-default.json")),
            &report,
        )?;
        return Ok(report);
    }
    let report = json!({"session":id,"scenario":scenario,"state":"live-lock-proposals-prepared-not-signed",
        "anchorHeight":height,"maturityHeight":maturity,"releaseExpiryHeight":cutoff,
        "defaultDigest":default.digest,"releaseDigest":release.digest,"loanLockEnforced":false,
        "signingEnabled":false,"broadcastEnabled":false,"valuesPrinted":false});
    save(
        &directory.join(format!("public/{scenario}-draft-observation.json")),
        &report,
    )?;
    Ok(report)
}

/// Recover an isolated test note BEFORE it has ever authorized a loan. This
/// path cannot release pledged collateral and is deliberately not a web API.
async fn prepare_unpledged_exit(id: &str, scenario: &str) -> Result<Value> {
    ensure!(
        ["release", "default", "recovery"].contains(&scenario),
        "invalid exit scenario"
    );
    audit_client_session(id)?;
    let directory = session_dir(id)?;
    // Any partial signing or issuance decision blocks the simple cancellation path.
    for role in ["client", "cosigner", "lender"] {
        ensure!(
            !directory
                .join(role)
                .join(format!("{scenario}-decision.json"))
                .exists(),
            "scenario already admitted; use settlement/recovery"
        );
        for entry in fs::read_dir(directory.join(role))? {
            ensure!(
                entry?.path().extension().is_none_or(|v| v != "default"),
                "default signing history exists"
            );
        }
    }
    ensure!(
        !directory
            .join(format!("client/{scenario}-issuance.json"))
            .exists(),
        "issuance intent exists"
    );
    scan(id, scenario).await?;
    let record: Value = serde_json::from_slice(&fs::read(
        directory.join(format!("client/{scenario}-scan.json")),
    )?)?;
    let height = record["anchorHeight"]
        .as_u64()
        .ok_or_else(|| anyhow!("missing exit anchor"))?;
    let notes = record["notes"]
        .as_array()
        .ok_or_else(|| anyhow!("missing exit notes"))?;
    let notes: Vec<_> = notes
        .iter()
        .filter(|n| n["spent"] == false && n["value"].as_str() != Some("0"))
        .collect();
    ensure!(notes.len() == 1, "one unpledged note required");
    let split: Value =
        serde_json::from_slice(&fs::read(directory.join("client/funding-split.json"))?)?;
    ensure!(
        split["session"] == id && notes[0]["txid"] == split["txid"],
        "exit not from isolated split"
    );
    let fvk = read_fvk(&directory, scenario)?;
    let mut rpc = connect().await?;
    let tip = rpc
        .get_latest_block(ChainSpec {})
        .await?
        .into_inner()
        .height;
    let scan_tip = record["tip"]
        .as_u64()
        .ok_or_else(|| anyhow!("missing exit scan tip"))?;
    ensure!(
        tip >= scan_tip && tip <= scan_tip + 2 && height.checked_add(9) == Some(scan_tip),
        "stale exit scan"
    );
    let state = rpc
        .get_tree_state(BlockId {
            height,
            hash: vec![],
        })
        .await?
        .into_inner();
    ensure!(
        state.network == "test"
            && record["blockHash"] == state.hash
            && record["root"] == hex::encode(state.ironwood_tree()?.root().to_bytes()),
        "exit anchor changed"
    );
    let anchor = state.ironwood_tree()?.root().into();
    let (note, path) = super::live_transfer::scanned_note(notes[0], &fvk, anchor)?;
    ensure!(
        note.value().inner() == session_policy(&directory)?.collateral_zats(),
        "isolated exit amount changed"
    );
    let public: Value = serde_json::from_slice(&fs::read(
        directory.join(format!("public/{scenario}.json")),
    )?)?;
    let group = PublicKeyPackage::deserialize(&hex::decode(
        public["group"]
            .as_str()
            .ok_or_else(|| anyhow!("missing exit group"))?,
    )?)?;
    let mut signers = Vec::new();
    for role in ["client", "lender"] {
        let private: Value = serde_json::from_slice(&fs::read(
            directory.join(role).join(format!("{scenario}.json")),
        )?)?;
        signers.push(KeyPackage::deserialize(&hex::decode(
            private["keyPackage"]
                .as_str()
                .ok_or_else(|| anyhow!("missing exit share"))?,
        )?)?);
    }
    let decision = json!({"session":id,"scenario":scenario,"kind":"cancel-never-pledged-isolated-note","nullifier":notes[0]["nullifier"],"anchorHeight":height,"anchorHash":state.hash});
    for role in ["client", "cosigner", "lender"] {
        save(
            &directory
                .join(role)
                .join(format!("{scenario}-decision.json")),
            &decision,
        )?;
    }
    let tx = super::lock::exit_unpledged(
        super::lock::ClientExit {
            custody: &fvk,
            note,
            path,
            anchor,
            return_to: read_fvk(&directory, "funding")?.address_at(0u32, Scope::External),
            tip: u32::try_from(tip)?,
            expected: session_policy(&directory)?.collateral_zats(),
        },
        &signers,
        &group,
        &directory.join(format!("{scenario}-exit-rounds")),
    )?;
    let recheck = rpc
        .get_tree_state(BlockId {
            height,
            hash: vec![],
        })
        .await?
        .into_inner();
    ensure!(recheck.hash == state.hash, "exit anchor reorganized");
    let mut raw = Vec::new();
    tx.write(&mut raw)?;
    save(
        &directory.join(format!("client/{scenario}-unpledged-exit.json")),
        &json!({"version":1,"session":id,"scenario":scenario,"kind":"unpledged-exit","network":"zcash-testnet","txid":tx.txid().to_string(),"rawTransaction":hex::encode(raw),"expiryHeight":u32::from(tx.expiry_height()),"anchorHeight":height,"anchorHash":state.hash}),
    )?;
    Ok(
        json!({"session":id,"scenario":scenario,"state":"unpledged-threshold-exit-signed-not-broadcast","txid":tx.txid().to_string(),"expiryHeight":u32::from(tx.expiry_height()),"repaidLoan":false,"broadcastEnabled":false,"valuesPrinted":false}),
    )
}

/// Exact-packet, isolated-only broadcaster. Any uncertain prior send is
/// reconciled by hash and NEVER replaced or automatically sent again.
/// Each service may verify at its own time; both must freshly authorize the
/// same immutable decision. Matching a timestamp must not require shared state.
fn check_release_admissions(first: &Value, second: &Value, now: u64) -> Result<u64> {
    const FIELDS: [&str; 12] = [
        "version",
        "session",
        "scenario",
        "scope",
        "transactionDigest",
        "custodyKey",
        "loanId",
        "pool",
        "settlementTx",
        "settlementBlock",
        "settlementBlockHash",
        "verifiedAt",
    ];
    let mut earliest = now;
    for receipt in [first, second] {
        let object = receipt
            .as_object()
            .ok_or_else(|| anyhow!("invalid release admission"))?;
        ensure!(
            object.len() == FIELDS.len() && object.keys().all(|key| FIELDS.contains(&key.as_str())),
            "unexpected release admission fields"
        );
        let at = receipt["verifiedAt"]
            .as_u64()
            .ok_or_else(|| anyhow!("missing release admission time"))?;
        ensure!(
            at <= now && now - at <= 120_000,
            "stale release admission; reverify repayment"
        );
        ensure!(
            receipt["version"] == 1 && receipt["scope"] == "canonical-settlement-release-admission",
            "wrong release admission scope"
        );
        earliest = earliest.min(at);
    }
    let mut one = first
        .as_object()
        .ok_or_else(|| anyhow!("invalid admission"))?
        .clone();
    let mut two = second
        .as_object()
        .ok_or_else(|| anyhow!("invalid admission"))?
        .clone();
    one.remove("verifiedAt");
    two.remove("verifiedAt");
    ensure!(one == two, "role release decisions disagree");
    Ok(earliest)
}

async fn broadcast_client_packet(id: &str, scenario: Option<&str>, settled: bool) -> Result<Value> {
    ensure!(
        std::env::args().any(|a| a == "--send-isolated-test"),
        "explicit test broadcast flag required"
    );
    let directory = session_dir(id)?;
    let (name, packet_path) = match scenario {
        None => (
            "funding-split".to_string(),
            directory.join("client/funding-split.json"),
        ),
        Some(s) if settled => {
            ensure!(
                ["release", "default", "recovery"].contains(&s),
                "invalid settled scenario"
            );
            let report: Value = serde_json::from_slice(&fs::read(
                directory.join(format!("public/{s}-signed-release.json")),
            )?)?;
            let admitted: Value = serde_json::from_slice(&fs::read(
                directory.join(format!("cosigner/{s}-release-admission.json")),
            )?)?;
            let second: Value = serde_json::from_slice(&fs::read(
                directory.join(format!("lender/{s}-release-admission.json")),
            )?)?;

            let now = u64::try_from(
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)?
                    .as_millis(),
            )?;
            check_release_admissions(&admitted, &second, now)?;
            ensure!(
                report["session"] == id
                    && report["scenario"] == s
                    && report["state"]
                        == "repayment-admitted-threshold-release-signed-not-broadcast"
                    && admitted["settlementTx"] == report["settlementTx"],
                "settled release not admitted"
            );
            (
                format!("{s}-settled-release"),
                directory.join(format!("client/{s}-settled-release.json")),
            )
        }
        Some(s) => {
            ensure!(
                ["release", "default", "recovery"].contains(&s),
                "invalid exit scenario"
            );
            let decision: Value = serde_json::from_slice(&fs::read(
                directory.join(format!("client/{s}-decision.json")),
            )?)?;
            ensure!(
                decision["session"] == id
                    && decision["kind"] == "cancel-never-pledged-isolated-note",
                "not an unpledged cancellation"
            );
            (
                format!("{s}-unpledged-exit"),
                directory.join(format!("client/{s}-unpledged-exit.json")),
            )
        }
    };
    let packet: Value = serde_json::from_slice(&fs::read(packet_path)?)?;
    ensure!(
        packet["version"] == 1 && packet["session"] == id && packet["network"] == "zcash-testnet",
        "packet identity mismatch"
    );
    let raw = hex::decode(
        packet["rawTransaction"]
            .as_str()
            .ok_or_else(|| anyhow!("missing packet"))?,
    )?;
    ensure!(raw.len() < 100_000, "oversized isolated packet");
    let tx = zcash_primitives::transaction::Transaction::read(
        &raw[..],
        zcash_protocol::consensus::BranchId::Nu7,
    )?;
    ensure!(
        packet["txid"] == tx.txid().to_string()
            && tx.lock_time() == 0
            && packet["expiryHeight"] == u32::from(tx.expiry_height()),
        "packet digest or expiry changed"
    );
    super::lock::verify_client_transaction(&tx)?;
    let funding = read_fvk(&directory, "funding")?;
    let bundle = tx
        .ironwood_bundle()
        .ok_or_else(|| anyhow!("missing funding bundle"))?;
    if scenario.is_none() {
        let intent: Value = serde_json::from_slice(&fs::read(
            directory.join("client/funding-spend-intent.json"),
        )?)?;
        ensure!(
            intent["session"] == id
                && intent["kind"] == "split"
                && bundle
                    .actions()
                    .iter()
                    .any(|a| intent["nullifier"] == hex::encode(a.nullifier().to_bytes())),
            "split spend intent changed"
        );
        let session: Session = serde_json::from_slice(&fs::read(directory.join("session.json"))?)?;
        let lender = zcash_transparent::address::TransparentAddress::decode(
            &TEST_NETWORK,
            &session.lender_transparent_address,
        )?;
        let public = tx
            .transparent_bundle()
            .ok_or_else(|| anyhow!("missing test UTXOs"))?;
        ensure!(
            public.vin.is_empty()
                && public.vout.len() == 3
                && public.vout.iter().all(|o| o.value().into_u64() == 10_000
                    && o.script_pubkey() == &lender.script().into()),
            "timelock outputs changed"
        );
        for s in ["release", "default", "recovery"] {
            let fvk = read_fvk(&directory, s)?;
            let received = bundle.decrypt_outputs_with_keys(&[fvk.to_ivk(Scope::External)]);
            ensure!(
                received.len() == 1 && received[0].2.value().inner() == 200_000,
                "threshold deposit changed"
            );
        }
        let change = bundle.decrypt_outputs_with_keys(&[funding.to_ivk(Scope::External)]);
        ensure!(
            change.len() == 1
                && change[0].2.value().inner() == 235_000
                && i64::from(*bundle.value_balance()) == 65_000
                && bundle.actions().len() == 4,
            "funding budget/fee changed"
        );
    } else {
        let received = bundle.decrypt_outputs_with_keys(&[funding.to_ivk(Scope::External)]);
        ensure!(
            tx.transparent_bundle().is_none()
                && received.len() == 1
                && received[0].2.value().inner()
                    == session_policy(&directory)?.collateral_zats()
                        - super::lock::PRIVATE_RETURN_FEE
                && i64::from(*bundle.value_balance()) == 10_000
                && bundle.actions().len() == 2,
            "unpledged return changed"
        );
    }
    let mut rpc = connect().await?;
    let attempt_path = directory.join(format!("client/{name}-broadcast.json"));
    let mut hash = hex::decode(tx.txid().to_string())?;
    hash.reverse();
    let known = rpc
        .get_transaction(zcash_client_backend::proto::service::TxFilter {
            block: None,
            index: 0,
            hash,
        })
        .await;
    if let Ok(found) = known {
        ensure!(
            found.into_inner().data == raw,
            "observed transaction bytes changed"
        );
        return Ok(
            json!({"session":id,"state":"exact-packet-already-observed","txid":tx.txid().to_string(),"broadcastEnabled":true,"publicDepositsEnabled":false,"valuesPrinted":false}),
        );
    }
    // A failed lookup is only a clean absence when the server says NotFound.
    // Transport/unavailable errors never authorize another send.
    if let Err(status) = known {
        ensure!(
            status.code() == tonic::Code::NotFound,
            "cannot establish packet absence"
        );
    }
    ensure!(
        !attempt_path.exists(),
        "prior send outcome unknown; do not resend"
    );
    let tip = rpc
        .get_latest_block(ChainSpec {})
        .await?
        .into_inner()
        .height;
    ensure!(
        u64::from(u32::from(tx.expiry_height())) > tip + 10,
        "insufficient broadcast expiry window"
    );
    let height = packet["anchorHeight"]
        .as_u64()
        .ok_or_else(|| anyhow!("missing packet anchor"))?;
    let state = rpc
        .get_tree_state(BlockId {
            height,
            hash: vec![],
        })
        .await?
        .into_inner();
    ensure!(
        state.network == "test"
            && packet["anchorHash"] == state.hash
            && bundle.anchor() == &state.ironwood_tree()?.root().into(),
        "packet anchor changed"
    );
    if settled {
        let s = scenario.ok_or_else(|| anyhow!("settled scenario required"))?;
        let first: Value = serde_json::from_slice(&fs::read(
            directory.join(format!("cosigner/{s}-release-admission.json")),
        )?)?;
        let second: Value = serde_json::from_slice(&fs::read(
            directory.join(format!("lender/{s}-release-admission.json")),
        )?)?;
        let now = u64::try_from(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)?
                .as_millis(),
        )?;
        check_release_admissions(&first, &second, now)?;
        ensure!(
            first["session"] == id
                && first["scenario"] == s
                && first["settlementTx"] == packet["settlementTx"],
            "send admission identity changed"
        );
        super::lock::verify_shielded_digest(
            &tx,
            first["transactionDigest"]
                .as_str()
                .ok_or_else(|| anyhow!("missing send digest"))?,
        )?;
    }
    save(
        &attempt_path,
        &json!({"version":1,"session":id,"kind":name,"txid":tx.txid().to_string(),"state":"send-intent-preserve-on-uncertainty"}),
    )?;
    let result = rpc
        .send_transaction(zcash_client_backend::proto::service::RawTransaction {
            data: raw,
            height: 0,
        })
        .await?
        .into_inner();
    ensure!(
        result.error_code == 0,
        "isolated packet rejected; preserve intent and reconcile"
    );
    let report = json!({"session":id,"state":"exact-isolated-packet-broadcast-awaiting-confirmations","txid":tx.txid().to_string(),"broadcastEnabled":true,"publicDepositsEnabled":false,"valuesPrinted":false});
    save(
        &directory.join(format!("public/{name}-broadcast.json")),
        &report,
    )?;
    Ok(report)
}

/// The native signer consumes the exact durable admissions emitted by the two
/// canonical-settlement verifiers. It does not accept an HTTP paid flag.
async fn confirm_settled_release(id: &str, scenario: &str) -> Result<Value> {
    ensure!(
        ["release", "default", "recovery"].contains(&scenario),
        "invalid release scenario"
    );
    let directory = session_dir(id)?;
    let packet: Value = serde_json::from_slice(&fs::read(
        directory.join(format!("client/{scenario}-settled-release.json")),
    )?)?;
    let frozen: Value = serde_json::from_slice(&fs::read(
        directory.join(format!("public/{scenario}-frozen-default.json")),
    )?)?;
    let proposal: super::lock::LiveDraft = serde_json::from_slice(&fs::read(
        directory.join(format!("client/{scenario}-release-draft.json")),
    )?)?;
    ensure!(
        packet["session"] == id
            && packet["scenario"] == scenario
            && packet["kind"] == "settled-release",
        "release packet identity changed"
    );
    let raw = hex::decode(
        packet["rawTransaction"]
            .as_str()
            .ok_or_else(|| anyhow!("missing release packet"))?,
    )?;
    let tx = zcash_primitives::transaction::Transaction::read(
        &raw[..],
        zcash_protocol::consensus::BranchId::Nu7,
    )?;
    ensure!(
        packet["txid"] == tx.txid().to_string(),
        "release transaction changed"
    );
    super::lock::verify_client_transaction(&tx)?;
    super::lock::verify_shielded_digest(&tx, &proposal.digest)?;
    let funding = read_fvk(&directory, "funding")?;
    let collateral = session_policy(&directory)?.collateral_zats();
    super::lock::verify_release_destination(&proposal, &funding, collateral)?;
    let returned_value = (collateral - super::lock::PRIVATE_RETURN_FEE).to_string();
    let mut rpc = connect().await?;
    let mut hash = hex::decode(tx.txid().to_string())?;
    hash.reverse();
    let observed = rpc
        .get_transaction(zcash_client_backend::proto::service::TxFilter {
            block: None,
            index: 0,
            hash,
        })
        .await?
        .into_inner();
    let tip = rpc
        .get_latest_block(ChainSpec {})
        .await?
        .into_inner()
        .height;
    ensure!(
        observed.data == raw,
        "release transaction observation changed"
    );
    if observed.height == 0 || observed.height.checked_add(9).is_none_or(|h| h > tip) {
        return Ok(
            json!({"state":"awaiting-confirmations","session":id,"scenario":scenario,"txid":packet["txid"],"broadcastEnabled":false,"publicDepositsEnabled":false}),
        );
    }
    scan(id, "funding").await?;
    scan(id, scenario).await?;
    let returned: Value =
        serde_json::from_slice(&fs::read(directory.join("client/funding-scan.json"))?)?;
    let collateral: Value = serde_json::from_slice(&fs::read(
        directory.join(format!("client/{scenario}-scan.json")),
    )?)?;
    let receipts: Vec<_> = returned["notes"]
        .as_array()
        .ok_or_else(|| anyhow!("missing recipient scan"))?
        .iter()
        .filter(|n| {
            n["txid"] == packet["txid"]
                && n["value"] == returned_value
                && n["height"] == observed.height
        })
        .collect();
    let spent: Vec<_> = collateral["notes"]
        .as_array()
        .ok_or_else(|| anyhow!("missing collateral scan"))?
        .iter()
        .filter(|n| n["nullifier"] == frozen["nullifier"] && n["spent"] == true)
        .collect();
    ensure!(
        receipts.len() == 1 && spent.len() == 1,
        "recipient or spent-note confirmation missing"
    );
    let bundle = tx
        .ironwood_bundle()
        .ok_or_else(|| anyhow!("missing release bundle"))?;
    ensure!(
        bundle
            .actions()
            .iter()
            .any(|a| frozen["nullifier"] == hex::encode(a.nullifier().to_bytes())),
        "release did not consume frozen collateral"
    );
    let report = json!({"version":1,"session":id,"scenario":scenario,"state":"normal-threshold-return-confirmed","txid":packet["txid"],"height":observed.height,"confirmations":tip-observed.height+1,"recipientReceiptVerified":true,"frozenCollateralSpent":true,"defaultConflictsWithConfirmedRelease":true,"independentOperators":false,"publicDepositsEnabled":false,"broadcastEnabled":false,"valuesPrinted":false,"scope":"one-host-normal-return-under-approved-single-source-test-trust"});
    replace_private(
        &directory.join(format!("public/{scenario}-normal-return-confirmed.json")),
        &report,
    )?;
    Ok(report)
}

async fn sign_settled_release(id: &str, scenario: &str) -> Result<Value> {
    ensure!(
        ["release", "default", "recovery"].contains(&scenario),
        "invalid release scenario"
    );
    let directory = session_dir(id)?;
    let proposal: super::lock::LiveDraft = serde_json::from_slice(&fs::read(
        directory.join(format!("client/{scenario}-release-draft.json")),
    )?)?;
    let default: Value = serde_json::from_slice(&fs::read(
        directory.join(format!("client/{scenario}-signed-default.json")),
    )?)?;
    let frozen: super::signing_journal::FrozenDefault =
        serde_json::from_value(default["frozen"].clone())?;
    let first: Value = serde_json::from_slice(&fs::read(
        directory.join(format!("cosigner/{scenario}-release-admission.json")),
    )?)?;
    let second: Value = serde_json::from_slice(&fs::read(
        directory.join(format!("lender/{scenario}-release-admission.json")),
    )?)?;
    let binding: Value = serde_json::from_slice(&fs::read(
        directory.join(format!("public/{scenario}-loan-binding.json")),
    )?)?;
    ensure!(
        first["version"] == 1
            && first["session"] == id
            && first["scenario"] == scenario
            && first["scope"] == "canonical-settlement-release-admission"
            && first["transactionDigest"] == proposal.digest
            && first["custodyKey"] == proposal.custody_key
            && first["loanId"] == binding["loanId"]
            && first["pool"] == binding["pool"]
            && first["settlementTx"] == binding["settlementTx"]
            && binding["custodyKey"] == format!("0x{}", proposal.custody_key),
        "missing or mismatched repayment admissions"
    );

    let now = u64::try_from(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)?
            .as_millis(),
    )?;
    let verified_at = check_release_admissions(&first, &second, now)?;
    let hex = |v: &Value, n: usize| {
        v.as_str().is_some_and(|v| {
            v.len() == n + 2
                && v.starts_with("0x")
                && v[2..].bytes().all(|b| b.is_ascii_hexdigit())
                && v[2..].bytes().any(|b| b != b'0')
        })
    };
    ensure!(
        hex(&first["pool"], 40)
            && hex(&first["loanId"], 64)
            && hex(&first["settlementTx"], 64)
            && hex(&first["settlementBlockHash"], 64)
            && first["settlementBlock"]
                .as_str()
                .is_some_and(|v| v.parse::<u64>().is_ok_and(|n| n > 0)),
        "malformed settlement admission"
    );
    let public: Value = serde_json::from_slice(&fs::read(
        directory.join(format!("public/{scenario}.json")),
    )?)?;
    let group = PublicKeyPackage::deserialize(&hex::decode(
        public["group"]
            .as_str()
            .ok_or_else(|| anyhow!("missing release group"))?,
    )?)?;
    let mut signers = Vec::new();
    for role in ["client", "cosigner"] {
        let private: Value = serde_json::from_slice(&fs::read(
            directory.join(role).join(format!("{scenario}.json")),
        )?)?;
        signers.push(KeyPackage::deserialize(&hex::decode(
            private["keyPackage"]
                .as_str()
                .ok_or_else(|| anyhow!("missing release share"))?,
        )?)?);
    }
    let mut rpc = connect().await?;
    let tip = u32::try_from(
        rpc.get_latest_block(ChainSpec {})
            .await?
            .into_inner()
            .height,
    )?;
    let height = default["anchorHeight"]
        .as_u64()
        .ok_or_else(|| anyhow!("missing frozen anchor"))?;
    let state = rpc
        .get_tree_state(BlockId {
            height,
            hash: vec![],
        })
        .await?
        .into_inner();
    ensure!(
        state.network == "test"
            && default["anchorHash"] == state.hash
            && proposal.anchor == hex::encode(state.ironwood_tree()?.root().to_bytes()),
        "frozen release anchor changed"
    );
    super::lock::verify_release_destination(
        &proposal,
        &read_fvk(&directory, "funding")?,
        session_policy(&directory)?.collateral_zats(),
    )?;
    let now = u64::try_from(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)?
            .as_millis(),
    )?;
    ensure!(
        verified_at <= now && now - verified_at <= 120_000,
        "release admission expired during chain check"
    );
    let tx = super::lock::sign_live_release(super::lock::LiveReleaseSigning {
        proposal: &proposal,
        frozen: &frozen,
        signers: &signers,
        group: &group,
        tip,
        directory: &directory.join(format!("{scenario}-signing")),
    })?;
    let mut raw = Vec::new();
    tx.write(&mut raw)?;
    let envelope = json!({"version":1,"session":id,"scenario":scenario,"kind":"settled-release","network":"zcash-testnet","txid":tx.txid().to_string(),"rawTransaction":hex::encode(raw),"expiryHeight":u32::from(tx.expiry_height()),"anchorHeight":height,"anchorHash":state.hash,"settlementTx":binding["settlementTx"]});
    let packet_path = directory.join(format!("client/{scenario}-settled-release.json"));
    if packet_path.exists() {
        let previous: Value = serde_json::from_slice(&fs::read(&packet_path)?)?;
        ensure!(previous == envelope, "cached release envelope changed");
    } else {
        save(&packet_path, &envelope)?;
    }
    let report = json!({"session":id,"scenario":scenario,"state":"repayment-admitted-threshold-release-signed-not-broadcast","txid":tx.txid().to_string(),"settlementTx":binding["settlementTx"],"broadcastEnabled":false,"valuesPrinted":false});
    let report_path = directory.join(format!("public/{scenario}-signed-release.json"));
    if report_path.exists() {
        let previous: Value = serde_json::from_slice(&fs::read(&report_path)?)?;
        ensure!(previous == report, "cached release report changed");
    } else {
        save(&report_path, &report)?;
    }
    Ok(report)
}

async fn prove_note(id: &str, scenario: &str, minimum: &str, context: &str) -> Result<Value> {
    let minimum = minimum.parse::<u64>()?;
    let context_bytes: [u8; 32] = hex::decode(context)?
        .try_into()
        .map_err(|_| anyhow!("invalid context length"))?;
    ensure!(
        minimum > 0 && minimum <= 2_100_000_000_000_000,
        "invalid public minimum"
    );
    // Refresh locally before accessing the witness. No note identifier/FVK is
    // transmitted: the scanner downloads compact blocks and decrypts in client/.
    scan(id, scenario).await?;
    let directory = session_dir(id)?;
    let record: Value = serde_json::from_slice(&fs::read(
        directory
            .join("client")
            .join(format!("{scenario}-scan.json")),
    )?)?;
    ensure!(
        record["session"] == id && record["scenario"] == scenario,
        "scan identity changed"
    );
    let height = record["anchorHeight"]
        .as_u64()
        .ok_or_else(|| anyhow!("missing confirmed anchor"))?;
    let tip = record["tip"]
        .as_u64()
        .ok_or_else(|| anyhow!("missing scan tip"))?;
    ensure!(height.checked_add(9) == Some(tip), "unconfirmed anchor");
    let mut client = connect().await?;
    let state = client
        .get_tree_state(BlockId {
            height,
            hash: vec![],
        })
        .await?
        .into_inner();
    ensure!(
        state.network == "test"
            && state.height == height
            && record["blockHash"] == state.hash
            && record["root"] == hex::encode(state.ironwood_tree()?.root().to_bytes()),
        "anchor changed before proving"
    );
    let notes = record["notes"]
        .as_array()
        .ok_or_else(|| anyhow!("missing scanned notes"))?;
    let unspent: Vec<_> = notes
        .iter()
        .filter(|n| n["spent"] == false && n["value"].as_str() != Some("0"))
        .collect();
    ensure!(
        unspent.len() == 1,
        "proof requires one unambiguous scanned note"
    );
    let viewing = read_fvk(&directory, scenario)?;
    let (note, path) = super::live_transfer::scanned_note(
        unspent[0],
        &viewing,
        state.ironwood_tree()?.root().into(),
    )?;
    let proof =
        super::note_eligibility::prove_scanned_note(note, viewing, path, minimum, context_bytes)?;
    // A proof does not excuse a reorganized anchor. Recheck after expensive work.
    let after = client
        .get_tree_state(BlockId {
            height,
            hash: vec![],
        })
        .await?
        .into_inner();
    ensure!(
        after.network == "test"
            && after.height == height
            && after.hash == state.hash
            && after.ironwood_tree()?.root() == state.ironwood_tree()?.root(),
        "anchor changed during proving"
    );
    let name = format!("{scenario}-note-proof-{context}-{height}.json");
    save(&directory.join("public").join(&name), &proof)?;
    let report = json!({"session":id,"scenario":scenario,"state":"confirmed-chain-note-relation-proved","proofFile":format!("public/{name}"),"proofBytes":5024,"minimumZats":minimum.to_string(),"anchorHeight":height,"anchorHash":state.hash,"root":record["root"],"trust":"owner-approved-single-server-isolated-test-only","syntheticNote":false,"chainNoteRelationVerified":true,"anchorRecheckedAfterProof":true,"currentUnspentProven":false,"loanLockEnforced":false,"readyForLoan":false,"broadcastEnabled":false,"valuesPrinted":false});
    replace_private(
        &directory
            .join("public")
            .join(format!("{scenario}-note-proof-observation.json")),
        &report,
    )?;
    Ok(report)
}

/// Read-only: the primary source's hash at one height, to compare with the second operator.
pub(crate) fn block_hash_command() -> Result<()> {
    let height: u64 = std::env::args()
        .nth(2)
        .ok_or_else(|| anyhow!("height required"))?
        .parse()?;
    let hash = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(async {
            let state = connect()
                .await?
                .get_tree_state(BlockId {
                    height,
                    hash: vec![],
                })
                .await?
                .into_inner();
            ensure!(
                state.network == "test" && state.height == height,
                "wrong block"
            );
            Ok::<String, anyhow::Error>(state.hash)
        })?;
    println!("{}", json!({"height":height,"hash":hash}));
    Ok(())
}

pub(crate) fn wallet_sweep_command() -> Result<()> {
    sweep::command()
}

pub(crate) fn lender_claim_command() -> Result<()> {
    recovery::claim::command()
}

pub fn command() -> Result<()> {
    let mined_route = std::env::args().any(|a| a == MINED_ANCHOR_FLAG);
    ensure!(
        mined_route || std::env::args().any(|a| a == "--trusted-test-source"),
        "explicit source policy required"
    );
    let mut input = Vec::new();
    std::io::stdin().take(4097).read_to_end(&mut input)?;
    ensure!(input.len() <= 4096, "oversized request");
    let request: Request = serde_json::from_slice(&input)?;
    // A session keeps the source policy it was created under, in both directions.
    if let Some(id) = request.session.as_deref() {
        let path = session_dir(id)?.join("session.json");
        if path.exists() {
            let s: Session = serde_json::from_slice(&fs::read(path)?)?;
            ensure!(
                mined_route == (s.trust == MINED_ANCHOR_TRUST),
                "session source policy changed"
            );
        }
    }
    ensure!(
        (request.action.starts_with("backup-")
            || request.action.starts_with("unpaid-")
            || request.action.starts_with("cancel-"))
            || request.admission.is_none(),
        "unexpected backup admission"
    );
    ensure!(
        request.action == "prove-note" || request.context.is_none() && request.minimum.is_none(),
        "unexpected proof arguments"
    );
    ensure!(
        (request.action.starts_with("refill-")
            || request.action.starts_with("service-")
            || request.action.ends_with("-service-import")
            || request.action.starts_with("fresh-"))
            || request.source.is_none(),
        "unexpected funding source"
    );
    let result = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(async {
            tokio::time::timeout(Duration::from_secs(120), async {
                match request.action.as_str() {
                    action
                        if action.starts_with("backup-")
                            || action.starts_with("unpaid-")
                            || action.starts_with("cancel-") =>
                    {
                        recovery::run(&request).await
                    }
                    "audit-borrow-window" => {
                        recovery::audit_borrow_window(
                            request
                                .session
                                .as_deref()
                                .ok_or_else(|| anyhow!("session required"))?,
                            request
                                .scenario
                                .as_deref()
                                .ok_or_else(|| anyhow!("scenario required"))?,
                        )
                        .await
                    }
                    action if action.starts_with("refill-") => refill::run(&request).await,
                    action if action.starts_with("fresh-") => fresh::run(&request).await,
                    "create" => create().await,
                    "prove-note" => {
                        prove_note(
                            request
                                .session
                                .as_deref()
                                .ok_or_else(|| anyhow!("session required"))?,
                            request
                                .scenario
                                .as_deref()
                                .ok_or_else(|| anyhow!("scenario required"))?,
                            request
                                .minimum
                                .as_deref()
                                .ok_or_else(|| anyhow!("public minimum required"))?,
                            request
                                .context
                                .as_deref()
                                .ok_or_else(|| anyhow!("public context required"))?,
                        )
                        .await
                    }
                    "broadcast-split" => {
                        broadcast_client_packet(
                            request
                                .session
                                .as_deref()
                                .ok_or_else(|| anyhow!("session required"))?,
                            None,
                            false,
                        )
                        .await
                    }
                    "broadcast-unpledged-exit" | "broadcast-settled-release" => {
                        broadcast_client_packet(
                            request
                                .session
                                .as_deref()
                                .ok_or_else(|| anyhow!("session required"))?,
                            Some(
                                request
                                    .scenario
                                    .as_deref()
                                    .ok_or_else(|| anyhow!("scenario required"))?,
                            ),
                            request.action == "broadcast-settled-release",
                        )
                        .await
                    }
                    "confirm-settled-release" => {
                        confirm_settled_release(
                            request
                                .session
                                .as_deref()
                                .ok_or_else(|| anyhow!("session required"))?,
                            request
                                .scenario
                                .as_deref()
                                .ok_or_else(|| anyhow!("scenario required"))?,
                        )
                        .await
                    }
                    "sign-settled-release" => {
                        sign_settled_release(
                            request
                                .session
                                .as_deref()
                                .ok_or_else(|| anyhow!("session required"))?,
                            request
                                .scenario
                                .as_deref()
                                .ok_or_else(|| anyhow!("scenario required"))?,
                        )
                        .await
                    }
                    "service-freeze" | "service-import-return" | "service-send-return" => {
                        service::run(&request).await
                    }
                    "prepare-unpledged-exit" => {
                        prepare_unpledged_exit(
                            request
                                .session
                                .as_deref()
                                .ok_or_else(|| anyhow!("session required"))?,
                            request
                                .scenario
                                .as_deref()
                                .ok_or_else(|| anyhow!("scenario required"))?,
                        )
                        .await
                    }
                    "prepare-unpaid-service-lock" => {
                        ensure!(
                            request.scenario.as_deref() == Some("default"),
                            "short schedule is only for isolated default testing"
                        );
                        prepare_lock_with_offset(
                            request
                                .session
                                .as_deref()
                                .ok_or_else(|| anyhow!("session required"))?,
                            "default",
                            false,
                            80,
                        )
                        .await
                    }
                    "prepare-lock" | "freeze-lock" => {
                        prepare_lock(
                            request
                                .session
                                .as_deref()
                                .ok_or_else(|| anyhow!("session required"))?,
                            request
                                .scenario
                                .as_deref()
                                .ok_or_else(|| anyhow!("scenario required"))?,
                            request.action == "freeze-lock",
                        )
                        .await
                    }
                    "scan" => {
                        scan(
                            request
                                .session
                                .as_deref()
                                .ok_or_else(|| anyhow!("session required"))?,
                            request
                                .scenario
                                .as_deref()
                                .ok_or_else(|| anyhow!("scenario required"))?,
                        )
                        .await
                    }
                    "audit-note" => audit_funding_note(
                        request
                            .session
                            .as_deref()
                            .ok_or_else(|| anyhow!("session required"))?,
                    ),
                    "audit" => audit_session(
                        request
                            .session
                            .as_deref()
                            .ok_or_else(|| anyhow!("session required"))?,
                    ),
                    "prepare-return" | "prepare-split" => {
                        prepare_funding_spend(
                            request
                                .session
                                .as_deref()
                                .ok_or_else(|| anyhow!("session required"))?,
                            request.action == "prepare-split",
                        )
                        .await
                    }
                    _ => Err(anyhow!("unsupported live stage")),
                }
            })
            .await
            .map_err(|_| anyhow!("bounded live operation timed out"))?
        })?;
    println!("{result}");
    Ok(())
}

/// Client-only review of the prepared ordinary-wallet collateral deposit.
pub(crate) fn review_enrolled_deposit() -> Result<()> {
    let mut bytes = Vec::new();
    std::io::stdin().take(1025).read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= 1024, "oversized deposit review");
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Input {
        session: String,
    }
    let input: Input = serde_json::from_slice(&bytes)?;
    println!("{}", enrollment::review_deposit(&input.session)?);
    Ok(())
}

pub(crate) fn enrolled_command() -> Result<()> {
    enrollment::command()
}

#[cfg(test)]
mod release_admission_tests {
    use super::*;
    #[test]
    fn scan_batches_cover_old_wallet_without_gaps_or_birthday_changes() -> Result<()> {
        let ranges = scan_ranges(100, 20_101)?;
        ensure!(
            ranges.first() == Some(&(100, 1099)) && ranges.last() == Some(&(20_100, 20_101)),
            "scan endpoints changed"
        );
        ensure!(
            ranges.iter().all(|(a, b)| b - a < 1000)
                && ranges.windows(2).all(|pair| pair[0].1 + 1 == pair[1].0),
            "gap or oversized scan request"
        );
        ensure!(
            scan_ranges(0, 100).is_err()
                && scan_ranges(100, 99).is_err()
                && scan_ranges(1, 100_001).is_err(),
            "unbounded or invalid scan accepted"
        );
        Ok(())
    }
    fn receipt(at: u64) -> Value {
        json!({"version":1,"session":"test","scenario":"recovery","scope":"canonical-settlement-release-admission","transactionDigest":"digest","custodyKey":"key","loanId":"loan","pool":"pool","settlementTx":"tx","settlementBlock":"12","settlementBlockHash":"hash","verifiedAt":at})
    }
    #[test]
    fn separate_role_clocks_accept_only_the_same_fresh_decision() -> Result<()> {
        ensure!(
            check_release_admissions(&receipt(1_000), &receipt(1_500), 2_000)? == 1_000,
            "independent timestamps rejected"
        );
        for field in [
            "session",
            "scenario",
            "transactionDigest",
            "custodyKey",
            "loanId",
            "pool",
            "settlementTx",
            "settlementBlock",
            "settlementBlockHash",
        ] {
            let mut changed = receipt(1_500);
            changed[field] = json!("changed");
            ensure!(
                check_release_admissions(&receipt(1_000), &changed, 2_000).is_err(),
                "changed role decision accepted"
            );
        }
        ensure!(
            check_release_admissions(&receipt(1_000), &receipt(122_001), 122_001).is_err(),
            "stale role accepted"
        );
        ensure!(
            check_release_admissions(&receipt(2_001), &receipt(1_500), 2_000).is_err(),
            "future role accepted"
        );
        let mut extra = receipt(1_500);
        extra["paid"] = json!(true);
        ensure!(
            check_release_admissions(&receipt(1_000), &extra, 2_000).is_err(),
            "extra authority field accepted"
        );
        Ok(())
    }
}
