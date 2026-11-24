//! A fresh single-loan test funded only from the original ordinary split change.
//! Never opens the source custody wallet or sweeps repaid/locked collateral.
use super::*;
use sha2::{Digest, Sha256};
use zcash_primitives::transaction::Transaction;
use zcash_protocol::consensus::BranchId;
fn load(path: &Path) -> Result<Value> {
    Ok(serde_json::from_slice(&fs::read(path)?)?)
}
fn text<'a>(v: &'a Value, field: &str) -> Result<&'a str> {
    v[field]
        .as_str()
        .ok_or_else(|| anyhow!("missing refill field"))
}
fn digest(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}
fn lender(directory: &Path) -> Result<zcash_transparent::address::TransparentAddress> {
    let s: Session = serde_json::from_slice(&fs::read(directory.join("session.json"))?)?;
    Ok(zcash_transparent::address::TransparentAddress::decode(
        &TEST_NETWORK,
        &s.lender_transparent_address,
    )?)
}
fn verify(tx: &Transaction, source: &Path, target: &Path, recycled: bool) -> Result<()> {
    crate::lock::verify_client_transaction(tx)?;
    ensure!(
        tx.lock_time() == 0 && tx.sapling_bundle().is_none() && tx.orchard_bundle().is_none(),
        "unexpected refill transaction"
    );
    let public = tx
        .transparent_bundle()
        .ok_or_else(|| anyhow!("missing test lender output"))?;
    let address = lender(target)?;
    ensure!(
        public.vin.is_empty()
            && public.vout.len() == 1
            && public.vout[0].value().into_u64() == 10_000
            && public.vout[0].script_pubkey() == &address.script().into(),
        "refill timelock funding changed"
    );
    let bundle = tx
        .ironwood_bundle()
        .ok_or_else(|| anyhow!("missing private refill"))?;
    let owner = read_fvk(source, "funding")?;
    let receiver = read_fvk(target, "default")?;
    let mine = bundle.decrypt_outputs_with_keys(&[owner.to_ivk(Scope::External)]);
    let collateral = bundle.decrypt_outputs_with_keys(&[receiver.to_ivk(Scope::External)]);
    ensure!(
        bundle.actions().len() == 2
            && i64::from(*bundle.value_balance()) == 25_000
            && mine.len() == 1
            && mine[0].2.value().inner() == if recycled { 55_000 } else { 10_000 }
            && mine[0].2.recipient() == owner.address_at(0u32, Scope::External)
            && collateral.len() == 1
            && collateral[0].2.value().inner() == 200_000
            && collateral[0].2.recipient() == receiver.address_at(0u32, Scope::External),
        "refill receiver, amount or fee changed"
    );
    Ok(())
}
async fn prepare(source_id: &str, target_id: &str, recycled: bool) -> Result<Value> {
    ensure!(source_id != target_id, "fresh session required");
    audit_client_session(source_id)?;
    audit_client_session(target_id)?;
    let source = session_dir(source_id)?;
    let target = session_dir(target_id)?;
    ensure!(
        !target.join("client/funding-split.json").exists()
            && !target.join("client/default-decision.json").exists(),
        "target test already prepared or pledged"
    );
    let source_split = load(&source.join("client/funding-split.json"))?;
    ensure!(
        source_split["session"] == source_id && source_split["network"] == "zcash-testnet",
        "original funding split missing"
    );
    scan(source_id, "funding").await?;
    let record = load(&source.join("client/funding-scan.json"))?;
    let completed = if recycled {
        let normal = load(&source.join("public/recovery-normal-return-confirmed.json"))?;
        let backup = load(&source.join("public/release-backup-return-confirmed.json"))?;
        ensure!(
            normal["recipientReceiptVerified"] == true
                && normal["frozenCollateralSpent"] == true
                && backup["escrowSpent"] == true,
            "completed return evidence required"
        );
        Some([
            (normal["txid"].clone(), "190000"),
            (backup["refundTxid"].clone(), "90000"),
        ])
    } else {
        None
    };
    let mut notes = Vec::new();
    let required = completed.as_ref().map_or_else(
        || vec![(source_split["txid"].clone(), "235000")],
        |pairs| pairs.to_vec(),
    );
    for (txid, amount) in required {
        let matches: Vec<_> = record["notes"]
            .as_array()
            .ok_or_else(|| anyhow!("missing ordinary funding scan"))?
            .iter()
            .filter(|n| n["txid"] == txid && n["spent"] == false && n["value"] == amount)
            .collect();
        ensure!(
            matches.len() == 1,
            "designated unpledged funding note unavailable; never sweep other notes"
        );
        notes.push(matches[0]);
    }
    let height = record["anchorHeight"]
        .as_u64()
        .ok_or_else(|| anyhow!("missing refill anchor"))?;
    let mut rpc = connect().await?;
    let state = rpc
        .get_tree_state(BlockId {
            height,
            hash: vec![],
        })
        .await?
        .into_inner();
    let root: orchard::Anchor = state.ironwood_tree()?.root().into();
    recovery::anchor(&mut rpc, height, &record["blockHash"], &root).await?;
    let owner = read_fvk(&source, "funding")?;
    let receiver = read_fvk(&target, "default")?;
    ensure!(
        owner != receiver && receiver != read_fvk(&source, "default")?,
        "collateral keys must be fresh"
    );
    let inputs = notes
        .iter()
        .map(|n| crate::live_transfer::scanned_note(n, &owner, root))
        .collect::<Result<Vec<_>>>()?;
    let private = load(&source.join("client/funding.json"))?;
    let key: [u8; 32] = hex::decode(text(&private, "spendingKey")?)?
        .try_into()
        .map_err(|_| anyhow!("invalid ordinary funding key"))?;
    let key =
        Option::<orchard::keys::SpendingKey>::from(orchard::keys::SpendingKey::from_bytes(key))
            .ok_or_else(|| anyhow!("invalid ordinary key"))?;
    ensure!(
        FullViewingKey::from(&key) == owner,
        "ordinary funding key changed"
    );
    let tip = u32::try_from(
        rpc.get_latest_block(ChainSpec {})
            .await?
            .into_inner()
            .height,
    )?;
    let nullifiers: Vec<_> = notes.iter().map(|n| n["nullifier"].clone()).collect();
    let intent = json!({"version":1,"source":source_id,"target":target_id,"nullifier":notes[0]["nullifier"],"nullifiers":nullifiers,"custodyKey":hex::encode(&receiver.to_bytes()[..32]),"kind":if recycled {"completed-returns-only"}else{"ordinary-split-change-only"}});
    for n in &notes {
        save(
            &source.join(format!(
                "client/refill-{}-intent.json",
                text(n, "nullifier")?
            )),
            &intent,
        )?;
    }
    let tx = if recycled {
        crate::live_transfer::recycled_default_notes(
            &key,
            inputs,
            root,
            receiver.address_at(0u32, Scope::External),
            &lender(&target)?,
            tip,
        )?
    } else {
        let (note, path) = inputs
            .into_iter()
            .next()
            .ok_or_else(|| anyhow!("missing funding input"))?;
        crate::live_transfer::single_default_note(
            &key,
            note,
            path,
            root,
            receiver.address_at(0u32, Scope::External),
            &lender(&target)?,
            tip,
        )?
    };
    verify(&tx, &source, &target, recycled)?;
    recovery::anchor(&mut rpc, height, &record["blockHash"], &root).await?;
    let mut raw = Vec::new();
    tx.write(&mut raw)?;
    save(
        &target.join("client/refill-packet.json"),
        &json!({"version":1,"source":source_id,"session":target_id,"network":"zcash-testnet","txid":tx.txid().to_string(),"rawTransaction":hex::encode(&raw),"packetHash":digest(&raw),"nullifier":notes[0]["nullifier"],"nullifiers":nullifiers,"recycled":recycled,"anchorHeight":height,"anchorHash":state.hash}),
    )?;
    save(
        &target.join("client/funding-split.json"),
        &json!({"version":1,"session":target_id,"network":"zcash-testnet","txid":tx.txid().to_string(),"fundingMode":"single-default","lenderOutputIndex":0,"sourceSession":source_id}),
    )?;
    Ok(
        json!({"state":"fresh-default-test-funding-prepared","source":source_id,"session":target_id,"txid":tx.txid().to_string(),"broadcastEnabled":false,"publicDepositsEnabled":false,"valuesPrinted":false}),
    )
}
async fn broadcast(source_id: &str, target_id: &str) -> Result<Value> {
    let source = session_dir(source_id)?;
    let target = session_dir(target_id)?;
    audit_client_session(source_id)?;
    audit_client_session(target_id)?;
    let packet = load(&target.join("client/refill-packet.json"))?;
    ensure!(
        packet["source"] == source_id
            && packet["session"] == target_id
            && packet["network"] == "zcash-testnet",
        "refill session changed"
    );
    let intent = load(&source.join(format!(
        "client/refill-{}-intent.json",
        text(&packet, "nullifier")?
    )))?;
    ensure!(
        intent["source"] == source_id
            && intent["target"] == target_id
            && intent["nullifier"] == packet["nullifier"],
        "ordinary funding reservation changed"
    );
    ensure!(
        intent["custodyKey"] == hex::encode(&read_fvk(&target, "default")?.to_bytes()[..32]),
        "fresh custody key changed after funding reservation"
    );
    let split = load(&target.join("client/funding-split.json"))?;
    ensure!(
        split["txid"] == packet["txid"]
            && split["session"] == target_id
            && split["fundingMode"] == "single-default"
            && split["lenderOutputIndex"] == 0
            && split["sourceSession"] == source_id,
        "fresh funding manifest changed"
    );
    let raw = hex::decode(text(&packet, "rawTransaction")?)?;
    ensure!(
        raw.len() < 100_000 && packet["packetHash"] == digest(&raw),
        "refill packet changed"
    );
    let tx = Transaction::read(&raw[..], BranchId::Nu7)?;
    ensure!(
        packet["txid"] == tx.txid().to_string(),
        "refill transaction identity changed"
    );
    let recycled = packet["recycled"] == true;
    ensure!(
        intent["kind"]
            == if recycled {
                "completed-returns-only"
            } else {
                "ordinary-split-change-only"
            },
        "funding mode changed"
    );
    // Preserve reconciliation of the already-broadcast v1 single-input packet.
    // The compatibility path never permits two inputs or the recycled mode.
    let legacy = json!([packet["nullifier"]]);
    let nullifiers = packet
        .get("nullifiers")
        .unwrap_or(&legacy)
        .as_array()
        .ok_or_else(|| anyhow!("missing funding reservations"))?;
    ensure!(
        nullifiers.len() == if recycled { 2 } else { 1 }
            && (intent["nullifiers"] == packet["nullifiers"]
                || (!recycled
                    && packet.get("nullifiers").is_none()
                    && intent.get("nullifiers").is_none())),
        "funding reservations changed"
    );
    for nf in nullifiers {
        let r = load(&source.join(format!(
                "client/refill-{}-intent.json",
                nf.as_str()
                    .ok_or_else(|| anyhow!("invalid funding nullifier"))?
            )))?;
        ensure!(r == intent, "funding input reservation changed");
        ensure!(
            tx.ironwood_bundle().is_some_and(|b| b
                .actions()
                .iter()
                .filter(|a| *nf == hex::encode(a.nullifier().to_bytes()))
                .count()
                == 1),
            "reserved input missing"
        );
    }
    verify(&tx, &source, &target, recycled)?;
    ensure!(
        tx.ironwood_bundle().is_some_and(|b| b
            .actions()
            .iter()
            .filter(|a| packet["nullifier"] == hex::encode(a.nullifier().to_bytes()))
            .count()
            == 1),
        "refill does not spend reserved ordinary change"
    );
    let mut rpc = connect().await?;
    let known = recovery::known(&mut rpc, &tx, &raw).await?;
    if known.is_none() {
        let attempt = target.join("client/refill-send-intent.json");
        ensure!(
            !attempt.exists(),
            "refill outcome unknown; reconcile exact hash before retrying"
        );
        let tip = rpc
            .get_latest_block(ChainSpec {})
            .await?
            .into_inner()
            .height;
        ensure!(
            u64::from(u32::from(tx.expiry_height())) > tip + 10,
            "refill packet window expired"
        );
        let bundle = tx
            .ironwood_bundle()
            .ok_or_else(|| anyhow!("missing refill bundle"))?;
        recovery::anchor(
            &mut rpc,
            packet["anchorHeight"]
                .as_u64()
                .ok_or_else(|| anyhow!("missing refill height"))?,
            &packet["anchorHash"],
            bundle.anchor(),
        )
        .await?;
        save(
            &attempt,
            &json!({"source":source_id,"session":target_id,"txid":tx.txid().to_string(),"packetHash":digest(&raw)}),
        )?;
        let response = rpc
            .send_transaction(zcash_client_backend::proto::service::RawTransaction {
                data: raw,
                height: 0,
            })
            .await?
            .into_inner();
        ensure!(
            response.error_code == 0,
            "fresh funding rejected; preserve exact packet and intent"
        );
    }
    let report = json!({"state":if known.is_some(){"exact-fresh-funding-already-observed"}else{"fresh-default-funding-broadcast"},"source":source_id,"session":target_id,"txid":tx.txid().to_string(),"confirmedHeight":known,"broadcastEnabled":true,"publicDepositsEnabled":false,"valuesPrinted":false});
    replace_private(&target.join("public/refill-broadcast.json"), &report)?;
    Ok(report)
}
pub(super) async fn run(request: &Request) -> Result<Value> {
    let target = request
        .session
        .as_deref()
        .ok_or_else(|| anyhow!("target session required"))?;
    let source = request
        .source
        .as_deref()
        .ok_or_else(|| anyhow!("source session required"))?;
    ensure!(
        source != target && request.scenario.is_none() && request.admission.is_none(),
        "invalid refill arguments"
    );
    let sending = request.action == "refill-broadcast";
    ensure!(
        sending == std::env::args().any(|v| v == "--send-isolated-test"),
        "refill send flag mismatch"
    );
    match request.action.as_str() {
        "refill-prepare" => prepare(source, target, false).await,
        "refill-recycle-prepare" => prepare(source, target, true).await,
        "refill-broadcast" => broadcast(source, target).await,
        _ => Err(anyhow!("unknown refill action")),
    }
}
