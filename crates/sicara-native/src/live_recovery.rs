//! Isolated, already-repaid loan recovery. This child module uses the existing
//! session's keys and frozen transaction; no new custody group or deadline.
//! Client builds/chooses its receiver; only redacted effects reach admissions.
use super::*;
#[path = "live_cancel.rs"]
mod cancel;
#[path = "live_claim.rs"]
pub(super) mod claim;
#[path = "live_escrow_import.rs"]
mod escrow_import;
#[path = "live_unpaid.rs"]
mod unpaid;
use crate::{
    lock,
    signing_journal::{FrozenDefault, SigningJournal},
};
use sha2::{Digest, Sha256};
use zcash_primitives::transaction::Transaction;
use zcash_transparent::address::TransparentAddress;

fn load(path: &Path) -> Result<Value> {
    Ok(serde_json::from_slice(&fs::read(path)?)?)
}
fn text<'a>(v: &'a Value, key: &str) -> Result<&'a str> {
    v[key]
        .as_str()
        .ok_or_else(|| anyhow!("missing backup field"))
}
fn hash(bytes: impl AsRef<[u8]>) -> String {
    hex::encode(Sha256::digest(bytes))
}
fn raw_transaction(packet: &Value) -> Result<(Vec<u8>, Transaction)> {
    let raw = hex::decode(text(packet, "rawTransaction")?)?;
    ensure!(raw.len() < 100_000, "oversized backup packet");
    let tx = Transaction::read(&raw[..], zcash_protocol::consensus::BranchId::Nu7)?;
    ensure!(
        packet["txid"] == tx.txid().to_string(),
        "backup transaction id changed"
    );
    Ok((raw, tx))
}
fn now_ms() -> Result<u64> {
    Ok(u64::try_from(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)?
            .as_millis(),
    )?)
}
struct Audit {
    directory: PathBuf,
    packet: Value,
    raw: Vec<u8>,
    tx: Transaction,
    frozen: FrozenDefault,
    public: Value,
    escrow: FullViewingKey,
    funding: FullViewingKey,
    lender: TransparentAddress,
    minimum: u64,
}
fn audit(id: &str, scenario: &str) -> Result<Audit> {
    audit_client_session(id)?;
    let directory = session_dir(id)?;
    let packet = load(&directory.join(format!("client/{scenario}-signed-default.json")))?;
    ensure!(
        packet["version"] == 1
            && packet["session"] == id
            && packet["scenario"] == scenario
            && packet["network"] == "zcash-testnet",
        "backup packet identity changed"
    );
    let frozen: FrozenDefault = serde_json::from_value(packet["frozen"].clone())?;
    let public = load(&directory.join(format!("public/{scenario}.json")))?;
    let recorded = load(&directory.join(format!("public/{scenario}-frozen-default.json")))?;
    ensure!(
        recorded["session"] == id
            && recorded["scenario"] == scenario
            && recorded["commonMinimumVerified"] == true
            && recorded["defaultTxid"] == packet["txid"]
            && recorded["defaultDigest"] == frozen.digest
            && recorded["custodyKey"] == frozen.custody_key
            && recorded["nullifier"] == frozen.nullifier
            && recorded["maturityHeight"] == frozen.maturity
            && recorded["releaseExpiryHeight"] == frozen.release_cutoff,
        "frozen backup evidence changed"
    );
    for role in ["client", "cosigner", "lender"] {
        let decision = load(&directory.join(format!("{role}/{scenario}-decision.json")))?;
        ensure!(
            decision["session"] == id
                && decision["scenario"] == scenario
                && decision["kind"] == "frozen-common-ceiling-default"
                && decision["digest"] == frozen.digest
                && decision["nullifier"] == frozen.nullifier,
            "original signer decision changed"
        );
    }
    for role in ["cosigner", "lender"] {
        ensure!(
            SigningJournal::open(&directory.join(format!("{scenario}-signing/{role}")))?
                .frozen(&frozen.custody_key)?
                == frozen,
            "original signer journal changed"
        );
    }
    let session: Session = serde_json::from_slice(&fs::read(directory.join("session.json"))?)?;
    let lender = TransparentAddress::decode(&TEST_NETWORK, &session.lender_transparent_address)?;
    let escrow = read_fvk(&directory, &format!("{scenario}-escrow"))?;
    let escrow_group = PublicKeyPackage::deserialize(&hex::decode(text(&public, "escrowGroup")?)?)?;
    ensure!(
        crate::ak(&escrow_group)? == escrow.to_bytes()[..32]
            && public["escrowAddress"] == address(&escrow)?,
        "escrow receiver or group changed"
    );
    let funding = read_fvk(&directory, "funding")?;
    let (raw, tx) = raw_transaction(&packet)?;
    let group = PublicKeyPackage::deserialize(&hex::decode(text(&public, "group")?)?)?;
    lock::verify_recovery_default(
        &tx,
        &frozen,
        &group,
        &lender,
        &escrow,
        &funding,
        session.minimum_zats,
    )?;
    Ok(Audit {
        directory,
        packet,
        raw,
        tx,
        frozen,
        public,
        escrow,
        funding,
        lender,
        minimum: session.minimum_zats,
    })
}
pub(super) async fn anchor(
    client: &mut CompactTxStreamerClient<tonic::transport::Channel>,
    height: u64,
    expected_hash: &Value,
    expected_root: &orchard::Anchor,
) -> Result<()> {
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
            && expected_hash == &state.hash
            && state.ironwood_tree()?.root().to_bytes() == expected_root.to_bytes(),
        "backup anchor reorganized"
    );
    Ok(())
}
pub(super) async fn known(
    client: &mut CompactTxStreamerClient<tonic::transport::Channel>,
    tx: &Transaction,
    raw: &[u8],
) -> Result<Option<u64>> {
    let mut id = hex::decode(tx.txid().to_string())?;
    id.reverse();
    match client
        .get_transaction(zcash_client_backend::proto::service::TxFilter {
            block: None,
            index: 0,
            hash: id,
        })
        .await
    {
        Ok(found) => {
            let found = found.into_inner();
            ensure!(found.data == raw, "known backup bytes changed");
            Ok(Some(found.height))
        }
        Err(status) if status.code() == tonic::Code::NotFound => Ok(None),
        Err(_) => Err(anyhow!("backup presence unknown; do not send")),
    }
}
fn default_proposal(a: &Audit, id: &str, scenario: &str) -> Value {
    json!({"version":1,"session":id,"scenario":scenario,"stage":"transition","digest":a.frozen.digest,
        "proposalHash":hash(&a.raw),"txid":a.tx.txid().to_string(),"custodyKey":a.frozen.custody_key,
        "escrowKey":a.public["escrowKey"],"nullifier":a.frozen.nullifier,"privateOutputPolicyVerified":true,
        "maturityHeight":a.frozen.maturity,"broadcastEnabled":false,"independentOperators":false})
}
async fn audit_transition(id: &str, scenario: &str) -> Result<Value> {
    let a = audit(id, scenario)?;
    let mut rpc = connect().await?;
    let tip = rpc
        .get_latest_block(ChainSpec {})
        .await?
        .into_inner()
        .height;
    ensure!(
        tip >= u64::from(a.frozen.maturity),
        "backup default has not matured"
    );
    let bundle =
        a.tx.ironwood_bundle()
            .ok_or_else(|| anyhow!("missing backup bundle"))?;
    anchor(
        &mut rpc,
        a.packet["anchorHeight"]
            .as_u64()
            .ok_or_else(|| anyhow!("missing frozen anchor"))?,
        &a.packet["anchorHash"],
        bundle.anchor(),
    )
    .await?;
    let already = known(&mut rpc, &a.tx, &a.raw).await?;
    if already.is_none() {
        let s: Session = serde_json::from_slice(&fs::read(a.directory.join("session.json"))?)?;
        let outpoint =
            a.tx.transparent_bundle()
                .ok_or_else(|| anyhow!("missing lender input"))?
                .vin[0]
                .prevout();
        let utxos = rpc
            .get_address_utxos(zcash_client_backend::proto::service::GetAddressUtxosArg {
                addresses: vec![s.lender_transparent_address],
                start_height: u64::from(s.birthday),
                max_entries: 100,
            })
            .await?
            .into_inner()
            .address_utxos;
        let matching: Vec<_> = utxos
            .iter()
            .filter(|u| u.txid == outpoint.hash() && u.index == outpoint.n() as i32)
            .collect();
        ensure!(
            matching.len() == 1
                && matching[0].value_zat == 10_000
                && matching[0].height > 0
                && matching[0].height.checked_add(9).is_some_and(|h| h <= tip)
                && matching[0].script
                    == zcash_transparent::address::Script::from(a.lender.script())
                        .0
                        .0,
            "frozen lender input unavailable or changed"
        );
    }
    let proposal = default_proposal(&a, id, scenario);
    replace_private(
        &a.directory
            .join(format!("public/{scenario}-backup-transition-proposal.json")),
        &proposal,
    )?;
    Ok(
        json!({"session":id,"scenario":scenario,"state":"frozen-backup-audited","tip":tip,
        "alreadyObserved":already.is_some(),"confirmedHeight":already,"privateOutputPolicyVerified":true,
        "newSignatures":0,"broadcastEnabled":false,"publicDepositsEnabled":false}),
    )
}
fn admission(
    a: &Audit,
    id: &str,
    scenario: &str,
    action: &str,
    stage: &str,
    token: &str,
    proposal: &Value,
) -> Result<()> {
    ensure!(
        token.len() == 32 && token.bytes().all(|c| c.is_ascii_hexdigit()),
        "invalid backup admission id"
    );
    let binding_bytes = fs::read(
        a.directory
            .join(format!("public/{scenario}-loan-binding.json")),
    )?;
    let binding: Value = serde_json::from_slice(&binding_bytes)?;
    ensure!(
        binding["custodyKey"] == format!("0x{}", a.frozen.custody_key),
        "backup loan changed"
    );
    let first = load(&a.directory.join(format!(
        "cosigner/{scenario}-backup-{stage}-admission-{token}.json"
    )))?;
    let second = load(&a.directory.join(format!(
        "lender/{scenario}-backup-{stage}-admission-{token}.json"
    )))?;
    let now = now_ms()?;
    let at = first["verifiedAt"]
        .as_u64()
        .ok_or_else(|| anyhow!("missing admission time"))?;
    ensure!(
        first == second
            && first["version"] == 1
            && first["scope"] == "canonical-repaid-backup-admission"
            && first["session"] == id
            && first["scenario"] == scenario
            && first["action"] == action
            && first["stage"] == stage
            && first["bindingFileHash"] == hash(binding_bytes)
            && first["digest"] == proposal["digest"]
            && first["proposalHash"] == proposal["proposalHash"]
            && first["escrowKey"] == a.public["escrowKey"]
            && first["pool"] == binding["pool"]
            && first["loanId"] == binding["loanId"]
            && first["settlementTx"] == binding["settlementTx"]
            && first["partner"] == "client"
            && at <= now
            && now - at <= 120_000,
        "missing, stale or changed canonical repayment admission"
    );
    Ok(())
}
async fn send_exact(
    a: &Audit,
    id: &str,
    scenario: &str,
    stage: &str,
    tx: &Transaction,
    raw: &[u8],
) -> Result<Value> {
    ensure!(
        std::env::args().any(|v| v == "--send-isolated-test"),
        "explicit backup send flag required"
    );
    let mut rpc = connect().await?;
    let intent = a
        .directory
        .join(format!("client/{scenario}-backup-{stage}-send-intent.json"));
    let status = known(&mut rpc, tx, raw).await?;
    if status.is_none() {
        ensure!(
            !intent.exists(),
            "backup send outcome unknown; reconcile exact hash"
        );
        save(
            &intent,
            &json!({"version":1,"session":id,"scenario":scenario,"stage":stage,"txid":tx.txid().to_string(),"packetHash":hash(raw)}),
        )?;
        let sent = rpc
            .send_transaction(zcash_client_backend::proto::service::RawTransaction {
                data: raw.to_vec(),
                height: 0,
            })
            .await?
            .into_inner();
        ensure!(
            sent.error_code == 0,
            "backup rejected; preserve intent and reconcile"
        );
    }
    let report = json!({"session":id,"scenario":scenario,"stage":stage,"state":if status.is_some(){"exact-backup-already-observed"}else{"exact-backup-broadcast-awaiting-confirmations"},
        "txid":tx.txid().to_string(),"confirmedHeight":status,"broadcastEnabled":true,"publicDepositsEnabled":false,"valuesPrinted":false});
    replace_private(
        &a.directory
            .join(format!("public/{scenario}-backup-{stage}-broadcast.json")),
        &report,
    )?;
    Ok(report)
}
async fn transition(id: &str, scenario: &str, token: &str) -> Result<Value> {
    audit_transition(id, scenario).await?;
    let a = audit(id, scenario)?;
    admission(
        &a,
        id,
        scenario,
        "backup-transition",
        "transition",
        token,
        &default_proposal(&a, id, scenario),
    )?;
    send_exact(&a, id, scenario, "transition", &a.tx, &a.raw).await
}
async fn confirmed_default(a: &Audit) -> Result<u64> {
    let mut rpc = connect().await?;
    let height = known(&mut rpc, &a.tx, &a.raw)
        .await?
        .filter(|h| *h > 0)
        .ok_or_else(|| anyhow!("backup escrow transition not mined"))?;
    let tip = rpc
        .get_latest_block(ChainSpec {})
        .await?
        .into_inner()
        .height;
    ensure!(
        height + 9 <= tip,
        "backup escrow transition needs ten confirmations"
    );
    Ok(height)
}
async fn prepare(id: &str, scenario: &str) -> Result<Value> {
    let a = audit(id, scenario)?;
    confirmed_default(&a).await?;
    let draft_path = a
        .directory
        .join(format!("client/{scenario}-backup-refund-draft.json"));
    ensure!(
        !draft_path.exists(),
        "backup draft already exists; use its exact proposal"
    );
    let escrow_scenario = format!("{scenario}-escrow");
    scan(id, &escrow_scenario).await?;
    let record = load(
        &a.directory
            .join(format!("client/{escrow_scenario}-scan.json")),
    )?;
    let notes = record["notes"]
        .as_array()
        .ok_or_else(|| anyhow!("missing escrow scan"))?;
    let notes: Vec<_> = notes
        .iter()
        .filter(|n| {
            n["txid"] == a.packet["txid"]
                && n["spent"] == false
                && n["value"].as_str() == Some(a.minimum.to_string().as_str())
        })
        .collect();
    ensure!(
        notes.len() == 1,
        "one confirmed unspent recovery escrow note required"
    );
    let mut rpc = connect().await?;
    let height = record["anchorHeight"]
        .as_u64()
        .ok_or_else(|| anyhow!("missing escrow anchor"))?;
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
        "escrow scan anchor changed"
    );
    let root: orchard::Anchor = state.ironwood_tree()?.root().into();
    let (note, path) = crate::live_transfer::scanned_note(notes[0], &a.escrow, root)?;
    let tip = u32::try_from(
        rpc.get_latest_block(ChainSpec {})
            .await?
            .into_inner()
            .height,
    )?;
    let draft = lock::prepare_live_escrow_return(lock::ClientExit {
        custody: &a.escrow,
        note,
        path,
        anchor: root,
        return_to: a.funding.address_at(0u32, Scope::External),
        tip,
        expected: a.minimum,
    })?;
    anchor(&mut rpc, height, &record["blockHash"], &root).await?;
    save(&draft_path, &draft)?;
    save(
        &a.directory
            .join(format!("client/{scenario}-backup-refund-anchor.json")),
        &json!({"height":height,"blockHash":state.hash}),
    )?;
    let proposal = json!({"version":1,"session":id,"scenario":scenario,"stage":"refund","digest":draft.digest,
        "proposalHash":hash(hex::decode(&draft.redacted_pczt)?),"escrowKey":draft.custody_key,"nullifier":draft.nullifier,
        "redactedPczt":draft.redacted_pczt,"privateOutputPolicyVerified":true,"broadcastEnabled":false,"independentOperators":false});
    save(
        &a.directory
            .join(format!("public/{scenario}-backup-refund-proposal.json")),
        &proposal,
    )?;
    Ok(
        json!({"session":id,"scenario":scenario,"state":"borrower-escrow-refund-prepared-not-signed","broadcastEnabled":false,"publicDepositsEnabled":false,"valuesPrinted":false}),
    )
}
fn check_refund(a: &Audit, draft: &lock::LiveDraft, tx: &Transaction) -> Result<()> {
    lock::verify_client_transaction(tx)?;
    lock::verify_shielded_digest(tx, &draft.digest)?;
    ensure!(
        draft.custody_key == a.public["escrowKey"]
            && tx.lock_time() == 0
            && u32::from(tx.expiry_height()) == 0
            && tx.transparent_bundle().is_none(),
        "escrow refund group or expiry changed"
    );
    let bundle = tx
        .ironwood_bundle()
        .ok_or_else(|| anyhow!("missing escrow refund bundle"))?;
    let received = bundle.decrypt_outputs_with_keys(&[a.funding.to_ivk(Scope::External)]);
    ensure!(
        bundle.actions().len() == 2
            && i64::from(*bundle.value_balance()) == 10_000
            && bundle
                .actions()
                .iter()
                .filter(|x| hex::encode(x.nullifier().to_bytes()) == draft.nullifier)
                .count()
                == 1
            && received.len() == 1
            && received[0].2.value().inner() == a.minimum - lock::PRIVATE_RETURN_FEE
            && received[0].2.recipient() == a.funding.address_at(0u32, Scope::External),
        "escrow refund destination or fee changed"
    );
    Ok(())
}
async fn sign_return(id: &str, scenario: &str, token: &str) -> Result<Value> {
    let a = audit(id, scenario)?;
    confirmed_default(&a).await?;
    let proposal = load(
        &a.directory
            .join(format!("public/{scenario}-backup-refund-proposal.json")),
    )?;
    admission(&a, id, scenario, "backup-sign", "refund", token, &proposal)?;
    let draft: lock::LiveDraft = serde_json::from_slice(&fs::read(
        a.directory
            .join(format!("client/{scenario}-backup-refund-draft.json")),
    )?)?;
    lock::verify_escrow_destination(&draft, &a.funding, a.minimum)?;
    ensure!(
        proposal["digest"] == draft.digest
            && proposal["nullifier"] == draft.nullifier
            && proposal["proposalHash"] == hash(hex::decode(&draft.redacted_pczt)?),
        "escrow refund proposal changed"
    );
    let state = load(
        &a.directory
            .join(format!("client/{scenario}-backup-refund-anchor.json")),
    )?;
    let root = orchard::Anchor::from_bytes(
        hex::decode(&draft.anchor)?
            .try_into()
            .map_err(|_| anyhow!("bad escrow root"))?,
    );
    let root = Option::<orchard::Anchor>::from(root).ok_or_else(|| anyhow!("bad escrow anchor"))?;
    anchor(
        &mut connect().await?,
        state["height"]
            .as_u64()
            .ok_or_else(|| anyhow!("missing escrow height"))?,
        &state["blockHash"],
        &root,
    )
    .await?;
    let path = a
        .directory
        .join(format!("client/{scenario}-backup-refund-signed.json"));
    if path.exists() {
        let packet = load(&path)?;
        let (_, tx) = raw_transaction(&packet)?;
        check_refund(&a, &draft, &tx)?;
        return Ok(
            json!({"session":id,"scenario":scenario,"state":"exact-escrow-refund-already-signed","txid":tx.txid().to_string(),"broadcastEnabled":false,"publicDepositsEnabled":false,"valuesPrinted":false}),
        );
    }
    let group = PublicKeyPackage::deserialize(&hex::decode(text(&a.public, "escrowGroup")?)?)?;
    let mut keys = Vec::new();
    for role in ["client", "cosigner"] {
        let private = load(&a.directory.join(format!("{role}/{scenario}.json")))?;
        keys.push(KeyPackage::deserialize(&hex::decode(text(
            &private,
            "escrowKeyPackage",
        )?)?)?);
    }
    // Actual participation of the original client share authorizes its chosen
    // receiver. No late-created identity key substitutes for that share.
    let tx = lock::sign_live_escrow_return(
        &draft,
        &keys,
        &group,
        &a.directory.join(format!("{scenario}-backup-signing")),
    )?;
    check_refund(&a, &draft, &tx)?;
    let mut raw = Vec::new();
    tx.write(&mut raw)?;
    save(
        &path,
        &json!({"version":1,"session":id,"scenario":scenario,"network":"zcash-testnet",
        "txid":tx.txid().to_string(),"rawTransaction":hex::encode(raw)}),
    )?;
    let report = json!({"session":id,"scenario":scenario,"state":"borrower-escrow-refund-signed-not-broadcast",
        "txid":tx.txid().to_string(),"broadcastEnabled":false,"publicDepositsEnabled":false,"valuesPrinted":false});
    replace_private(
        &a.directory
            .join(format!("public/{scenario}-backup-refund-signed.json")),
        &report,
    )?;
    Ok(report)
}
async fn broadcast_return(id: &str, scenario: &str, token: &str) -> Result<Value> {
    let a = audit(id, scenario)?;
    confirmed_default(&a).await?;
    let proposal = load(
        &a.directory
            .join(format!("public/{scenario}-backup-refund-proposal.json")),
    )?;
    admission(
        &a,
        id,
        scenario,
        "backup-broadcast",
        "refund",
        token,
        &proposal,
    )?;
    let draft: lock::LiveDraft = serde_json::from_slice(&fs::read(
        a.directory
            .join(format!("client/{scenario}-backup-refund-draft.json")),
    )?)?;
    ensure!(
        proposal["digest"] == draft.digest
            && proposal["proposalHash"] == hash(hex::decode(&draft.redacted_pczt)?),
        "refund broadcast proposal changed"
    );
    let packet = load(
        &a.directory
            .join(format!("client/{scenario}-backup-refund-signed.json")),
    )?;
    let (raw, tx) = raw_transaction(&packet)?;
    check_refund(&a, &draft, &tx)?;
    let state = load(
        &a.directory
            .join(format!("client/{scenario}-backup-refund-anchor.json")),
    )?;
    anchor(
        &mut connect().await?,
        state["height"]
            .as_u64()
            .ok_or_else(|| anyhow!("missing refund anchor"))?,
        &state["blockHash"],
        tx.ironwood_bundle()
            .ok_or_else(|| anyhow!("missing refund bundle"))?
            .anchor(),
    )
    .await?;
    send_exact(&a, id, scenario, "refund", &tx, &raw).await
}
async fn confirm(id: &str, scenario: &str) -> Result<Value> {
    let a = audit(id, scenario)?;
    let default_height = confirmed_default(&a).await?;
    let packet = load(
        &a.directory
            .join(format!("client/{scenario}-backup-refund-signed.json")),
    )?;
    let (raw, tx) = raw_transaction(&packet)?;
    let draft: lock::LiveDraft = serde_json::from_slice(&fs::read(
        a.directory
            .join(format!("client/{scenario}-backup-refund-draft.json")),
    )?)?;
    check_refund(&a, &draft, &tx)?;
    let mut rpc = connect().await?;
    let refund_height = known(&mut rpc, &tx, &raw)
        .await?
        .filter(|h| *h > 0)
        .ok_or_else(|| anyhow!("refund not mined"))?;
    let tip = rpc
        .get_latest_block(ChainSpec {})
        .await?
        .into_inner()
        .height;
    ensure!(refund_height + 9 <= tip, "refund needs ten confirmations");
    scan(id, "funding").await?;
    scan(id, &format!("{scenario}-escrow")).await?;
    let received = load(&a.directory.join("client/funding-scan.json"))?;
    let notes = received["notes"]
        .as_array()
        .ok_or_else(|| anyhow!("missing recipient scan"))?;
    let first: Vec<_> = notes
        .iter()
        .filter(|n| n["txid"] == a.packet["txid"])
        .collect();
    let last: Vec<_> = notes
        .iter()
        .filter(|n| n["txid"] == packet["txid"])
        .collect();
    ensure!(
        first.len() == 1
            && first[0]["value"].as_str() == Some("85000")
            && last.len() == 1
            && last[0]["value"].as_str()
                == Some((a.minimum - lock::PRIVATE_RETURN_FEE).to_string().as_str()),
        "borrower shielded receipts mismatch"
    );
    let escrow = load(
        &a.directory
            .join(format!("client/{scenario}-escrow-scan.json")),
    )?;
    let escrow_notes = escrow["notes"]
        .as_array()
        .ok_or_else(|| anyhow!("missing escrow confirmation"))?;
    let spent: Vec<_> = escrow_notes
        .iter()
        .filter(|n| n["txid"] == a.packet["txid"] && n["nullifier"] == draft.nullifier)
        .collect();
    ensure!(
        spent.len() == 1 && spent[0]["spent"] == true,
        "escrow spend not confirmed"
    );
    let report = json!({"session":id,"scenario":scenario,"state":"backup-shielded-return-confirmed",
        "transitionTxid":a.tx.txid().to_string(),"refundTxid":tx.txid().to_string(),"defaultHeight":default_height,
        "refundHeight":refund_height,"confirmations":tip-refund_height+1,"recipientReceivedChangeAndRefund":true,
        "escrowSpent":true,"scope":"one-host-repaid-loan-backup-under-approved-single-source-test-trust",
        "independentOperators":false,"broadcastEnabled":false,"publicDepositsEnabled":false,"valuesPrinted":false});
    replace_private(
        &a.directory
            .join(format!("public/{scenario}-backup-return-confirmed.json")),
        &report,
    )?;
    Ok(report)
}
/// Chain inclusion is not recipient verification; report the distinction.
async fn status(id: &str, scenario: &str) -> Result<Value> {
    let a = audit(id, scenario)?;
    let mut rpc = connect().await?;
    let transition = known(&mut rpc, &a.tx, &a.raw).await?;
    let path = a
        .directory
        .join(format!("client/{scenario}-backup-refund-signed.json"));
    let refund = if path.exists() {
        let (raw, tx) = raw_transaction(&load(&path)?)?;
        let draft: lock::LiveDraft = serde_json::from_slice(&fs::read(
            a.directory
                .join(format!("client/{scenario}-backup-refund-draft.json")),
        )?)?;
        check_refund(&a, &draft, &tx)?;
        known(&mut rpc, &tx, &raw).await?
    } else {
        None
    };
    let tip = rpc
        .get_latest_block(ChainSpec {})
        .await?
        .into_inner()
        .height;
    let confirmations = |height: Option<u64>| -> Result<u64> {
        match height {
            Some(h) if h > 0 => {
                ensure!(h <= tip, "observed backup height above tip");
                Ok(tip - h + 1)
            }
            _ => Ok(0),
        }
    };
    let transition_confirmations = confirmations(transition)?;
    let refund_confirmations = confirmations(refund)?;
    Ok(
        json!({"session":id,"scenario":scenario,"state":"backup-chain-progress-not-recipient-verification",
        "tip":tip,"transitionHeight":transition,"transitionConfirmations":transition_confirmations,
        "refundHeight":refund,"refundConfirmations":refund_confirmations,
        "readyForRecipientScan":transition_confirmations >= 10 && refund_confirmations >= 10,
        "recipientReceiptVerified":false,"broadcastEnabled":false,"publicDepositsEnabled":false,"valuesPrinted":false}),
    )
}
/// Fresh admission prerequisite for NEW isolated registration/draws. Historical
/// frozen-default evidence alone is never evidence of a current borrowing window.
fn check_borrow_window(tip: u64, expiry: u32) -> Result<()> {
    ensure!(
        tip > 0
            && tip < 500_000_000
            && expiry < 500_000_000
            && tip.checked_add(20).is_some_and(|h| h < u64::from(expiry)),
        "expired or insufficient borrowing release window"
    );
    Ok(())
}

pub(super) async fn audit_borrow_window(id: &str, scenario: &str) -> Result<Value> {
    ensure!(
        ["release", "default", "recovery"].contains(&scenario),
        "invalid borrow scenario"
    );
    let a = audit(id, scenario)?;
    ensure!(
        !a.directory
            .join(format!("client/{scenario}-cancel-intent.json"))
            .exists(),
        "collateral cancellation is terminal for new borrowing"
    );
    let early = load(
        &a.directory
            .join(format!("public/{scenario}-early-rejection.json")),
    )?;
    ensure!(
        early["state"] == "funded-default-rejected-before-maturity"
            && early["txid"] == a.tx.txid().to_string()
            && early["session"] == id
            && early["scenario"] == scenario
            && early["rejection"] == "non-final",
        "funded early-rejection evidence required before borrowing"
    );
    let mut rpc = connect().await?;
    let tip = rpc
        .get_latest_block(ChainSpec {})
        .await?
        .into_inner()
        .height;
    check_borrow_window(tip, a.frozen.release_cutoff)?;
    ensure!(
        known(&mut rpc, &a.tx, &a.raw).await?.is_none(),
        "default already observed; new borrowing forbidden"
    );
    scan(id, scenario).await?;
    let snapshot = load(&a.directory.join(format!("client/{scenario}-scan.json")))?;
    ensure!(
        snapshot["notes"].as_array().is_some_and(|notes| notes
            .iter()
            .filter(|n| n["nullifier"] == a.frozen.nullifier && n["spent"] == false)
            .count()
            == 1),
        "confirmed unspent locked note required"
    );
    let tip = rpc
        .get_latest_block(ChainSpec {})
        .await?
        .into_inner()
        .height;
    check_borrow_window(tip, a.frozen.release_cutoff)?;
    let bundle =
        a.tx.ironwood_bundle()
            .ok_or_else(|| anyhow!("missing default bundle"))?;
    anchor(
        &mut rpc,
        a.packet["anchorHeight"]
            .as_u64()
            .ok_or_else(|| anyhow!("missing frozen height"))?,
        &a.packet["anchorHash"],
        bundle.anchor(),
    )
    .await?;
    Ok(
        json!({"state":"isolated-borrow-window-verified","session":id,"scenario":scenario,"custodyKey":a.frozen.custody_key,"tip":tip,"releaseExpiryHeight":a.frozen.release_cutoff,"broadcastEnabled":false,"publicDepositsEnabled":false,"valuesPrinted":false,"independentOperators":false}),
    )
}
pub(super) async fn run(r: &Request) -> Result<Value> {
    if matches!(
        r.action.as_str(),
        "backup-service-import" | "unpaid-service-import"
    ) {
        return escrow_import::run(r).await;
    }
    if r.action.starts_with("cancel-") {
        return cancel::run(r).await;
    }
    if r.action.starts_with("unpaid-") {
        return unpaid::run(r).await;
    }
    let id = r
        .session
        .as_deref()
        .ok_or_else(|| anyhow!("backup session required"))?;
    let scenario = r
        .scenario
        .as_deref()
        .ok_or_else(|| anyhow!("backup scenario required"))?;
    ensure!(
        ["release", "default", "recovery"].contains(&scenario),
        "invalid backup scenario"
    );
    let send = matches!(r.action.as_str(), "backup-transition" | "backup-broadcast");
    ensure!(
        send == std::env::args().any(|v| v == "--send-isolated-test"),
        "backup broadcast flag mismatch"
    );
    let authorized = send || r.action == "backup-sign";
    ensure!(
        authorized == r.admission.is_some(),
        "backup admission required only for signing or sending"
    );
    match r.action.as_str() {
        "backup-audit" => audit_transition(id, scenario).await,
        "backup-transition" => {
            transition(
                id,
                scenario,
                r.admission
                    .as_deref()
                    .ok_or_else(|| anyhow!("missing admission"))?,
            )
            .await
        }
        "backup-prepare" => prepare(id, scenario).await,
        "backup-sign" => {
            sign_return(
                id,
                scenario,
                r.admission
                    .as_deref()
                    .ok_or_else(|| anyhow!("missing admission"))?,
            )
            .await
        }
        "backup-broadcast" => {
            broadcast_return(
                id,
                scenario,
                r.admission
                    .as_deref()
                    .ok_or_else(|| anyhow!("missing admission"))?,
            )
            .await
        }
        "backup-confirm" => confirm(id, scenario).await,
        "backup-status" => status(id, scenario).await,
        _ => Err(anyhow!("unknown backup action")),
    }
}

#[cfg(test)]
mod borrowing_tests {
    use super::*;
    #[test]
    fn expired_frozen_evidence_never_authorizes_a_new_loan() -> Result<()> {
        check_borrow_window(100, 121)?;
        for tip in [0, 101, 121, 1000, u64::MAX] {
            ensure!(
                check_borrow_window(tip, 121).is_err(),
                "expired, invalid or unsafe window accepted"
            );
        }
        ensure!(
            check_borrow_window(100, 500_000_000).is_err(),
            "timestamp lock accepted as height"
        );
        Ok(())
    }
}
