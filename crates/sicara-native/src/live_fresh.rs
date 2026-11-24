//! Recycle only verified ordinary cancellation/surplus notes into a fresh client.
use super::*;
use sha2::{Digest, Sha256};
use zcash_primitives::transaction::Transaction;
use zcash_protocol::consensus::BranchId;
fn load(p: &Path) -> Result<Value> {
    Ok(serde_json::from_slice(&fs::read(p)?)?)
}
fn sk(d: &Path, lender: bool) -> Result<orchard::keys::SpendingKey> {
    let v = load(&d.join(if lender {
        "lender/recovery-receiver.json"
    } else {
        "client/funding.json"
    }))?;
    let b: [u8; 32] = hex::decode(
        v["spendingKey"]
            .as_str()
            .ok_or_else(|| anyhow!("missing ordinary key"))?,
    )?
    .try_into()
    .map_err(|_| anyhow!("invalid ordinary key"))?;
    Option::<orchard::keys::SpendingKey>::from(orchard::keys::SpendingKey::from_bytes(b))
        .ok_or_else(|| anyhow!("invalid ordinary key"))
}
fn transfer_evidence(source: &Path, kind: &str) -> Result<(String, u64)> {
    if kind == "paid-complete" || kind == "paid-refund" {
        let (allowed, scenario) = if kind == "paid-complete" {
            ("4836ef20bfc06f4d13557e060973804b", "default")
        } else {
            ("2fb00ded941be9b6998045999a359576", "release")
        };
        ensure!(
            source.file_name().and_then(|v| v.to_str()) == Some(allowed),
            "unapproved completed source"
        );
        let v = load(&source.join(format!("public/{scenario}-backup-return-confirmed.json")))?;
        ensure!(
            v["session"] == allowed
                && v["scenario"] == scenario
                && v["publicDepositsEnabled"] == false
                && v["recipientReceivedChangeAndRefund"] == true
                && v["escrowSpent"] == true,
            "paid refund not verified"
        );
        return Ok((
            v["refundTxid"]
                .as_str()
                .ok_or_else(|| anyhow!("missing paid refund"))?
                .into(),
            90000,
        ));
    }
    if kind == "paid-surplus" {
        let v = load(&source.join("public/release-backup-return-confirmed.json"))?;
        ensure!(
            v["publicDepositsEnabled"] == false
                && v["recipientReceivedChangeAndRefund"] == true
                && v["escrowSpent"] == true,
            "paid backup surplus not verified"
        );
        return Ok((
            v["transitionTxid"]
                .as_str()
                .ok_or_else(|| anyhow!("missing paid surplus hash"))?
                .into(),
            85000,
        ));
    }
    if kind == "normal-return" || kind == "lender-claim" {
        let v = load(&source.join(if kind == "normal-return" {
            "public/default-normal-return-confirmed.json"
        } else {
            "public/default-unpaid-recovery-confirmed.json"
        }))?;
        ensure!(
            v["publicDepositsEnabled"] == false,
            "unexpected recovery scope"
        );
        if kind == "normal-return" {
            ensure!(
                v["recipientReceiptVerified"] == true && v["frozenCollateralSpent"] == true,
                "normal return not verified"
            );
            return Ok((
                v["txid"]
                    .as_str()
                    .ok_or_else(|| anyhow!("missing return hash"))?
                    .into(),
                190000,
            ));
        }
        ensure!(
            v["lenderReceiptVerified"] == true && v["escrowSpent"] == true,
            "lender claim not verified"
        );
        return Ok((
            v["claimTxid"]
                .as_str()
                .ok_or_else(|| anyhow!("missing claim hash"))?
                .into(),
            90000,
        ));
    }
    let v = load(&source.join(format!(
        "public/default-{}.json",
        if kind == "cancellation" {
            "cancel-confirmed"
        } else {
            "unpaid-recovery-confirmed"
        }
    )))?;
    if kind == "cancellation" {
        ensure!(
            v["recipientVerified"] == true && v["originalCollateralSpent"] == true,
            "cancellation not verified"
        );
        Ok((
            v["txid"]
                .as_str()
                .ok_or_else(|| anyhow!("missing return hash"))?
                .into(),
            190000,
        ))
    } else {
        ensure!(
            v["borrowerSurplusVerified"] == true && v["escrowSpent"] == true,
            "surplus not verified"
        );
        Ok((
            v["transitionTxid"]
                .as_str()
                .ok_or_else(|| anyhow!("missing surplus hash"))?
                .into(),
            85000,
        ))
    }
}
async fn tree_for(d: &Path, lender: bool) -> Result<(Value, orchard::Anchor)> {
    let v = load(&d.join(if lender {
        "client/lender-recovery-scan.json"
    } else {
        "client/funding-scan.json"
    }))?;
    let h = v["anchorHeight"]
        .as_u64()
        .ok_or_else(|| anyhow!("missing funding anchor"))?;
    let mut c = connect().await?;
    let state = c
        .get_tree_state(BlockId {
            height: h,
            hash: vec![],
        })
        .await?
        .into_inner();
    let root: orchard::Anchor = state.ironwood_tree()?.root().into();
    recovery::anchor(&mut c, h, &v["blockHash"], &root).await?;
    Ok((v, root))
}
async fn prepare_transfer(id: &str, source_id: &str, kind: &str) -> Result<Value> {
    ensure!(
        id != source_id
            && [
                "cancellation",
                "surplus",
                "normal-return",
                "lender-claim",
                "paid-surplus",
                "unpaid-client-return",
                "paid-complete",
                "paid-refund"
            ]
            .contains(&kind),
        "invalid ordinary source"
    );
    audit_client_session(id)?;
    audit_client_session(source_id)?;
    let target = session_dir(id)?;
    let source = session_dir(source_id)?;
    ensure!(
        !target.join("client/default-decision.json").exists(),
        "fresh funding target already pledged"
    );
    let (hash, value) = transfer_evidence(
        &source,
        if kind == "unpaid-client-return" {
            "surplus"
        } else {
            kind
        },
    )?;
    let lender = kind == "lender-claim";
    scan(
        source_id,
        if lender { "lender-recovery" } else { "funding" },
    )
    .await?;
    let (record, root) = tree_for(&source, lender).await?;
    let expected_value = value.to_string();
    let candidates: Vec<_> = record["notes"]
        .as_array()
        .ok_or_else(|| anyhow!("missing ordinary notes"))?
        .iter()
        .filter(|n| n["txid"] == hash && n["value"] == expected_value && n["spent"] == false)
        .collect();
    ensure!(
        candidates.len() == 1,
        "designated ordinary return unavailable"
    );
    let owner = read_fvk(&source, if lender { "lender-recovery" } else { "funding" })?;
    let receiver = read_fvk(&target, "funding")?;
    let mut inputs = vec![crate::live_transfer::scanned_note(
        candidates[0],
        &owner,
        root,
    )?];
    let mut reservations = vec![candidates[0]];
    if kind == "unpaid-client-return" {
        let split = load(&source.join("client/funding-split.json"))?;
        let deposit = load(&source.join("client/fresh-deposit-packet.json"))?;
        ensure!(
            split["session"] == source_id
                && split["fundingMode"] == "single-default"
                && split["txid"] == deposit["txid"],
            "completed client change binding missing"
        );
        let change: Vec<_> = record["notes"]
            .as_array()
            .ok_or_else(|| anyhow!("missing client change"))?
            .iter()
            .filter(|n| n["txid"] == split["txid"] && n["value"] == "35000" && n["spent"] == false)
            .collect();
        ensure!(
            change.len() == 1,
            "designated ordinary client change unavailable"
        );
        inputs.push(crate::live_transfer::scanned_note(change[0], &owner, root)?);
        reservations.push(change[0]);
    }
    if kind == "paid-complete" {
        let evidence = load(&source.join("public/default-backup-return-confirmed.json"))?;
        let split = load(&source.join("client/funding-split.json"))?;
        ensure!(
            split["session"] == source_id && split["fundingMode"] == "single-default",
            "completed deposit mismatch"
        );
        for (txid, value) in [
            (&evidence["transitionTxid"], "85000"),
            (&split["txid"], "35000"),
        ] {
            let matching: Vec<_> = record["notes"]
                .as_array()
                .ok_or_else(|| anyhow!("ordinary notes missing"))?
                .iter()
                .filter(|n| n["txid"] == *txid && n["value"] == value && n["spent"] == false)
                .collect();
            ensure!(matching.len() == 1, "completed ordinary return unavailable");
            inputs.push(crate::live_transfer::scanned_note(
                matching[0],
                &owner,
                root,
            )?);
            reservations.push(matching[0]);
        }
    }
    let mut c = connect().await?;
    let tip = u32::try_from(c.get_latest_block(ChainSpec {}).await?.into_inner().height)?;
    for candidate in reservations {
        let intent = source.join(format!(
            "client/fresh-transfer-{}.json",
            candidate["nullifier"]
                .as_str()
                .ok_or_else(|| anyhow!("missing ordinary nullifier"))?
        ));
        save(&intent, &json!({"target":id,"kind":kind,"txid":hash}))?;
    }
    let tx = if kind == "paid-complete" {
        crate::live_transfer::completed_paid_notes(
            &sk(&source, false)?,
            inputs,
            root,
            receiver.address_at(0u32, Scope::External),
            tip,
        )?
    } else if kind == "unpaid-client-return" {
        crate::live_transfer::recovered_client_notes(
            &sk(&source, false)?,
            inputs,
            root,
            receiver.address_at(0u32, Scope::External),
            tip,
        )?
    } else {
        let (note, path) = inputs
            .pop()
            .ok_or_else(|| anyhow!("missing ordinary input"))?;
        crate::live_transfer::return_note(
            &sk(&source, lender)?,
            note,
            path,
            root,
            receiver.address_at(0u32, Scope::External),
            tip,
        )?
    };
    let bundle = tx
        .ironwood_bundle()
        .ok_or_else(|| anyhow!("missing transfer bundle"))?;
    let received = bundle.decrypt_outputs_with_keys(&[receiver.to_ivk(Scope::External)]);
    ensure!(
        received.len() == 1
            && received[0].2.value().inner()
                == if kind == "paid-complete" {
                    195000
                } else if kind == "unpaid-client-return" {
                    110000
                } else {
                    value - 10000
                }
            && received[0].2.recipient() == receiver.address_at(0u32, Scope::External),
        "ordinary transfer changed"
    );
    let mut raw = Vec::new();
    tx.write(&mut raw)?;
    save(
        &target.join(format!("client/fresh-{kind}-packet.json")),
        &json!({"source":source_id,"session":id,"kind":kind,"txid":tx.txid().to_string(),"rawTransaction":hex::encode(&raw),"packetHash":hex::encode(Sha256::digest(&raw)),"anchorHeight":record["anchorHeight"],"anchorHash":record["blockHash"],"root":hex::encode(root.to_bytes())}),
    )?;
    Ok(
        json!({"state":"ordinary-transfer-prepared","session":id,"kind":kind,"txid":tx.txid().to_string(),"broadcastEnabled":false,"publicDepositsEnabled":false}),
    )
}
async fn prepare_split(id: &str) -> Result<Value> {
    audit_client_session(id)?;
    let d = session_dir(id)?;
    ensure!(
        !d.join("client/funding-split.json").exists(),
        "fresh split already prepared"
    );
    scan(id, "funding").await?;
    let (record, root) = tree_for(&d, false).await?;
    let owner = read_fvk(&d, "funding")?;
    let mut inputs = Vec::new();
    let s: Session = serde_json::from_slice(&fs::read(d.join("session.json"))?)?;
    if s.sealed_enrollment {
        let notes: Vec<_> = record["notes"]
            .as_array()
            .ok_or_else(|| anyhow!("funding notes required"))?
            .iter()
            .filter(|n| n["spent"] == false)
            .collect();
        ensure!(
            (1..=3).contains(&notes.len()),
            "bounded ordinary funding notes required"
        );
        for n in notes {
            inputs.push(crate::live_transfer::scanned_note(n, &owner, root)?);
        }
    } else {
        let recovery = d.join("client/fresh-normal-return-packet.json").exists();
        let paid_backup = d
            .join("client/fresh-unpaid-client-return-packet.json")
            .exists();
        let expected: &[(&str, &str)] = if paid_backup {
            &[
                ("unpaid-client-return", "110000"),
                ("lender-claim", "80000"),
                ("paid-surplus", "75000"),
            ]
        } else if recovery {
            &[("normal-return", "180000"), ("lender-claim", "80000")]
        } else {
            &[("cancellation", "180000"), ("surplus", "75000")]
        };
        for &(kind, amount) in expected {
            let p = load(&d.join(format!("client/fresh-{kind}-packet.json")))?;
            let n: Vec<_> = record["notes"]
                .as_array()
                .ok_or_else(|| anyhow!("missing funding notes"))?
                .iter()
                .filter(|n| n["txid"] == p["txid"] && n["value"] == amount && n["spent"] == false)
                .collect();
            ensure!(n.len() == 1, "fresh ordinary funding not confirmed");
            inputs.push(crate::live_transfer::scanned_note(n[0], &owner, root)?);
        }
    }
    let lender = zcash_transparent::address::TransparentAddress::decode(
        &TEST_NETWORK,
        &s.lender_transparent_address,
    )?;
    let mut c = connect().await?;
    let tip = u32::try_from(c.get_latest_block(ChainSpec {}).await?.into_inner().height)?;
    let receiver = read_fvk(&d, "default")?.address_at(0u32, Scope::External);
    let tx = if s.sealed_enrollment {
        crate::live_transfer::enrolled_default_notes(
            &sk(&d, false)?,
            inputs,
            root,
            receiver,
            &lender,
            tip,
            s.collateral_zats(),
        )?
    } else {
        crate::live_transfer::fresh_default_notes(
            &sk(&d, false)?,
            inputs,
            root,
            receiver,
            &lender,
            tip,
        )?
    };
    let mut raw = Vec::new();
    tx.write(&mut raw)?;
    save(
        &d.join("client/fresh-deposit-packet.json"),
        &json!({"session":id,"kind":"deposit","txid":tx.txid().to_string(),"rawTransaction":hex::encode(&raw),"packetHash":hex::encode(Sha256::digest(&raw)),"anchorHeight":record["anchorHeight"],"anchorHash":record["blockHash"],"root":hex::encode(root.to_bytes())}),
    )?;
    save(
        &d.join("client/funding-split.json"),
        &json!({"version":1,"session":id,"network":"zcash-testnet","fundingMode":"single-default","txid":tx.txid().to_string(),"lenderOutputIndex":0}),
    )?;
    Ok(
        json!({"state":"fresh-deposit-prepared","session":id,"txid":tx.txid().to_string(),"broadcastEnabled":false,"publicDepositsEnabled":false}),
    )
}
async fn send(id: &str, kind: &str) -> Result<Value> {
    ensure!(
        [
            "cancellation",
            "surplus",
            "normal-return",
            "lender-claim",
            "unpaid-client-return",
            "paid-surplus",
            "paid-complete",
            "paid-refund",
            "deposit"
        ]
        .contains(&kind)
            && std::env::args().any(|v| v == "--send-isolated-test"),
        "explicit fresh send required"
    );
    let d = session_dir(id)?;
    let p = load(&d.join(format!("client/fresh-{kind}-packet.json")))?;
    let raw = hex::decode(
        p["rawTransaction"]
            .as_str()
            .ok_or_else(|| anyhow!("missing fresh packet"))?,
    )?;
    let tx = Transaction::read(&raw[..], BranchId::Nu7)?;
    ensure!(
        p["session"] == id
            && p["kind"] == kind
            && p["txid"] == tx.txid().to_string()
            && p["packetHash"] == hex::encode(Sha256::digest(&raw)),
        "fresh packet changed"
    );
    crate::lock::verify_client_transaction(&tx)?;
    let bundle = tx
        .ironwood_bundle()
        .ok_or_else(|| anyhow!("missing fresh payment"))?;
    let funding = read_fvk(&d, "funding")?;
    let mine = bundle.decrypt_outputs_with_keys(&[funding.to_ivk(Scope::External)]);
    let session: Session = serde_json::from_slice(&fs::read(d.join("session.json"))?)?;
    if kind == "deposit" && session.sealed_enrollment {
        super::enrollment::review_deposit(id)?;
    } else if kind == "deposit" {
        let target = read_fvk(&d, "default")?;
        let paid = bundle.decrypt_outputs_with_keys(&[target.to_ivk(Scope::External)]);
        let session: Session = serde_json::from_slice(&fs::read(d.join("session.json"))?)?;
        let lender = zcash_transparent::address::TransparentAddress::decode(
            &TEST_NETWORK,
            &session.lender_transparent_address,
        )?;
        let public = tx
            .transparent_bundle()
            .ok_or_else(|| anyhow!("missing fresh lender funding"))?;
        ensure!(
            paid.len() == 1
                && paid[0].2.value().inner() == 200000
                && paid[0].2.recipient() == target.address_at(0u32, Scope::External)
                && mine.len() == 1
                && mine[0].2.value().inner()
                    == if d.join("client/fresh-normal-return-packet.json").exists()
                        || d.join("client/fresh-unpaid-client-return-packet.json")
                            .exists()
                    {
                        35000
                    } else {
                        30000
                    }
                && mine[0].2.recipient() == funding.address_at(0u32, Scope::External)
                && bundle.actions().len()
                    == if d
                        .join("client/fresh-unpaid-client-return-packet.json")
                        .exists()
                    {
                        3
                    } else {
                        2
                    }
                && i64::from(*bundle.value_balance())
                    == if d
                        .join("client/fresh-unpaid-client-return-packet.json")
                        .exists()
                    {
                        30000
                    } else {
                        25000
                    }
                && public.vin.is_empty()
                && public.vout.len() == 1
                && public.vout[0].value().into_u64() == 10000
                && public.vout[0].script_pubkey() == &lender.script().into(),
            "fresh collateral destinations changed"
        );
    } else {
        ensure!(
            tx.transparent_bundle().is_none()
                && mine.len() == 1
                && mine[0].2.value().inner()
                    == if kind == "paid-complete" {
                        195000
                    } else if kind == "paid-refund" {
                        80000
                    } else if kind == "unpaid-client-return" {
                        110000
                    } else if kind == "cancellation" || kind == "normal-return" {
                        180000
                    } else if kind == "lender-claim" {
                        80000
                    } else {
                        75000
                    }
                && mine[0].2.recipient() == funding.address_at(0u32, Scope::External)
                && bundle.actions().len() == if kind == "paid-complete" { 3 } else { 2 }
                && i64::from(*bundle.value_balance())
                    == if kind == "paid-complete" {
                        15000
                    } else {
                        10000
                    },
            "fresh ordinary destination changed"
        );
    }
    let mut c = connect().await?;
    if let Some(h) = recovery::known(&mut c, &tx, &raw).await? {
        return Ok(
            json!({"state":"fresh-packet-already-observed","session":id,"kind":kind,"txid":tx.txid().to_string(),"height":h,"broadcastEnabled":true,"publicDepositsEnabled":false}),
        );
    }
    let intent = d.join(format!("client/fresh-{kind}-send-intent.json"));
    ensure!(
        !intent.exists(),
        "fresh send unknown; reconcile exact packet"
    );
    let root = Option::<orchard::Anchor>::from(orchard::Anchor::from_bytes(
        hex::decode(
            p["root"]
                .as_str()
                .ok_or_else(|| anyhow!("missing fresh root"))?,
        )?
        .try_into()
        .map_err(|_| anyhow!("invalid root"))?,
    ))
    .ok_or_else(|| anyhow!("invalid root"))?;
    recovery::anchor(
        &mut c,
        p["anchorHeight"]
            .as_u64()
            .ok_or_else(|| anyhow!("missing height"))?,
        &p["anchorHash"],
        &root,
    )
    .await?;
    let tip = c.get_latest_block(ChainSpec {}).await?.into_inner().height;
    ensure!(
        tip + 10 < u64::from(u32::from(tx.expiry_height())),
        "fresh packet expiry too close"
    );
    save(
        &intent,
        &json!({"txid":tx.txid().to_string(),"packetHash":p["packetHash"]}),
    )?;
    let result = c
        .send_transaction(zcash_client_backend::proto::service::RawTransaction {
            data: raw,
            height: 0,
        })
        .await?
        .into_inner();
    ensure!(
        result.error_code == 0,
        "fresh packet rejected; preserve intent"
    );
    Ok(
        json!({"state":"fresh-packet-submitted","session":id,"kind":kind,"txid":tx.txid().to_string(),"broadcastEnabled":true,"publicDepositsEnabled":false}),
    )
}
pub(super) async fn run(r: &Request) -> Result<Value> {
    let id = r
        .session
        .as_deref()
        .ok_or_else(|| anyhow!("fresh session required"))?;
    match r.action.as_str() {
        "fresh-transfer-prepare" => {
            prepare_transfer(
                id,
                r.source
                    .as_deref()
                    .ok_or_else(|| anyhow!("ordinary source required"))?,
                r.scenario
                    .as_deref()
                    .ok_or_else(|| anyhow!("ordinary kind required"))?,
            )
            .await
        }
        "fresh-deposit-prepare" => prepare_split(id).await,
        "fresh-send" => {
            send(
                id,
                r.scenario
                    .as_deref()
                    .ok_or_else(|| anyhow!("fresh kind required"))?,
            )
            .await
        }
        _ => Err(anyhow!("invalid fresh action")),
    }
}
