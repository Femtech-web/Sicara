//! Closed-market, never-registered cancellation only. No repayment/default claim.
use super::*;

fn path(a: &Audit, scenario: &str, suffix: &str) -> PathBuf {
    a.directory
        .join(format!("client/{scenario}-cancel-{suffix}.json"))
}
fn draft(a: &Audit, scenario: &str) -> Result<lock::LiveDraft> {
    let d: lock::LiveDraft = serde_json::from_slice(&fs::read(path(a, scenario, "draft"))?)?;
    ensure!(
        d.nullifier == a.frozen.nullifier && d.custody_key == a.frozen.custody_key,
        "cancellation changed collateral"
    );
    lock::verify_unpledged_destination(&d, &a.funding, a.minimum + lock::COLLATERAL_MARGIN)?;
    Ok(d)
}
fn admission(a: &Audit, id: &str, scenario: &str, token: &str, d: &lock::LiveDraft) -> Result<()> {
    ensure!(
        token.len() == 32 && token.bytes().all(|c| c.is_ascii_hexdigit()),
        "invalid cancellation token"
    );
    let first = load(
        &a.directory
            .join(format!("client/{scenario}-cancel-admission-{token}.json")),
    )?;
    let second = load(
        &a.directory
            .join(format!("lender/{scenario}-cancel-admission-{token}.json")),
    )?;
    let now = now_ms()?;
    let at = first["verifiedAt"]
        .as_u64()
        .ok_or_else(|| anyhow!("missing cancellation time"))?;
    ensure!(
        first == second
            && first["version"] == 1
            && first["scope"] == "closed-market-unused-key"
            && first["session"] == id
            && first["scenario"] == scenario
            && first["custodyKey"] == a.frozen.custody_key
            && first["nullifier"] == a.frozen.nullifier
            && first["digest"] == d.digest
            && first["proposalHash"] == hash(hex::decode(&d.redacted_pczt)?)
            && first["marketHash"]
                == hash(fs::read(
                    a.directory.join(format!("public/{scenario}-market.json"))
                )?)
            && first["runHash"]
                == hash(fs::read(
                    a.directory.join(format!("public/{scenario}-sepolia.json"))
                )?)
            && first["independentOperators"] == false
            && at <= now
            && now - at <= 120_000,
        "missing or stale closed-market cancellation admission"
    );
    Ok(())
}
fn check(a: &Audit, d: &lock::LiveDraft, tx: &Transaction) -> Result<()> {
    lock::verify_client_transaction(tx)?;
    lock::verify_shielded_digest(tx, &d.digest)?;
    let b = tx
        .ironwood_bundle()
        .ok_or_else(|| anyhow!("missing cancellation bundle"))?;
    let received = b.decrypt_outputs_with_keys(&[a.funding.to_ivk(Scope::External)]);
    ensure!(
        tx.transparent_bundle().is_none()
            && tx.lock_time() == 0
            && u32::from(tx.expiry_height()) == 0
            && b.actions().len() == 2
            && i64::from(*b.value_balance()) == 10_000
            && b.actions()
                .iter()
                .filter(|x| hex::encode(x.nullifier().to_bytes()) == a.frozen.nullifier)
                .count()
                == 1
            && received.len() == 1
            && received[0].2.value().inner()
                == a.minimum + lock::COLLATERAL_MARGIN - lock::PRIVATE_RETURN_FEE
            && received[0].2.recipient() == a.funding.address_at(0u32, Scope::External),
        "unsafe cancellation transaction"
    );
    Ok(())
}
async fn not_defaulted(a: &Audit) -> Result<()> {
    ensure!(
        known(&mut connect().await?, &a.tx, &a.raw).await?.is_none(),
        "default observed; cancellation requires separate escrow recovery"
    );
    Ok(())
}
async fn prepare(id: &str, scenario: &str) -> Result<Value> {
    let a = audit(id, scenario)?;
    ensure!(
        !path(&a, scenario, "draft").exists(),
        "cancellation already prepared; resume exact draft"
    );
    not_defaulted(&a).await?;
    scan(id, scenario).await?;
    let snapshot = load(&a.directory.join(format!("client/{scenario}-scan.json")))?;
    let notes: Vec<_> = snapshot["notes"]
        .as_array()
        .ok_or_else(|| anyhow!("missing notes"))?
        .iter()
        .filter(|n| {
            n["nullifier"] == a.frozen.nullifier
                && n["spent"] == false
                && n["value"].as_str()
                    == Some((a.minimum + lock::COLLATERAL_MARGIN).to_string().as_str())
        })
        .collect();
    ensure!(notes.len() == 1, "unpledged collateral unavailable");
    let h = snapshot["anchorHeight"]
        .as_u64()
        .ok_or_else(|| anyhow!("missing cancellation anchor"))?;
    let mut rpc = connect().await?;
    let state = rpc
        .get_tree_state(BlockId {
            height: h,
            hash: vec![],
        })
        .await?
        .into_inner();
    let root: orchard::Anchor = state.ironwood_tree()?.root().into();
    anchor(&mut rpc, h, &snapshot["blockHash"], &root).await?;
    let fvk = read_fvk(&a.directory, scenario)?;
    let (note, witness) = crate::live_transfer::scanned_note(notes[0], &fvk, root)?;
    let tip = u32::try_from(
        rpc.get_latest_block(ChainSpec {})
            .await?
            .into_inner()
            .height,
    )?;
    let d = lock::prepare_live_unpledged_return(lock::ClientExit {
        custody: &fvk,
        note,
        path: witness,
        anchor: root,
        return_to: a.funding.address_at(0u32, Scope::External),
        tip,
        expected: a.minimum + lock::COLLATERAL_MARGIN,
    })?;
    lock::verify_unpledged_destination(&d, &a.funding, a.minimum + lock::COLLATERAL_MARGIN)?;
    anchor(&mut rpc, h, &snapshot["blockHash"], &root).await?;
    save(&path(&a, scenario, "draft"), &d)?;
    save(
        &path(&a, scenario, "anchor"),
        &json!({"height":h,"blockHash":state.hash}),
    )?;
    save(
        &a.directory
            .join(format!("public/{scenario}-cancel-proposal.json")),
        &json!({"version":1,"session":id,"scenario":scenario,"custodyKey":d.custody_key,"nullifier":d.nullifier,"digest":d.digest,"proposalHash":hash(hex::decode(&d.redacted_pczt)?),"redactedPczt":d.redacted_pczt,"independentOperators":false}),
    )?;
    Ok(
        json!({"state":"unpledged-return-prepared","session":id,"broadcastEnabled":false,"publicDepositsEnabled":false}),
    )
}
async fn sign_or_send(r: &Request, id: &str, scenario: &str, sending: bool) -> Result<Value> {
    let a = audit(id, scenario)?;
    let d = draft(&a, scenario)?;
    admission(
        &a,
        id,
        scenario,
        r.admission
            .as_deref()
            .ok_or_else(|| anyhow!("cancellation admission required"))?,
        &d,
    )?;
    not_defaulted(&a).await?;
    let root = Option::<orchard::Anchor>::from(orchard::Anchor::from_bytes(
        hex::decode(&d.anchor)?
            .try_into()
            .map_err(|_| anyhow!("invalid cancellation root"))?,
    ))
    .ok_or_else(|| anyhow!("invalid root"))?;
    let state = load(&path(&a, scenario, "anchor"))?;
    anchor(
        &mut connect().await?,
        state["height"]
            .as_u64()
            .ok_or_else(|| anyhow!("missing anchor"))?,
        &state["blockHash"],
        &root,
    )
    .await?;
    let intent = a
        .directory
        .join(format!("client/{scenario}-cancel-intent.json"));
    let expected = json!({"session":id,"scenario":scenario,"nullifier":d.nullifier,"digest":d.digest,"outcome":"cancelled-unregistered"});
    if intent.exists() {
        ensure!(load(&intent)? == expected, "cancellation intent changed");
    } else {
        save(&intent, &expected)?;
    }
    let signed = path(&a, scenario, "signed");
    if !signed.exists() {
        ensure!(!sending, "sign exact cancellation before send");
        let group = PublicKeyPackage::deserialize(&hex::decode(text(&a.public, "group")?)?)?;
        let mut keys = Vec::new();
        for role in ["client", "lender"] {
            let k = load(&a.directory.join(format!("{role}/{scenario}.json")))?;
            keys.push(KeyPackage::deserialize(&hex::decode(text(
                &k,
                "keyPackage",
            )?)?)?);
        }
        let tx = lock::sign_live_unpledged_return(
            &d,
            &keys,
            &group,
            &a.directory.join(format!("{scenario}-cancel-signing")),
        )?;
        check(&a, &d, &tx)?;
        let mut raw = Vec::new();
        tx.write(&mut raw)?;
        save(
            &signed,
            &json!({"txid":tx.txid().to_string(),"rawTransaction":hex::encode(raw)}),
        )?;
    }
    let (raw, tx) = raw_transaction(&load(&signed)?)?;
    check(&a, &d, &tx)?;
    if sending {
        let mut rpc = connect().await?;
        if known(&mut rpc, &tx, &raw).await?.is_none() {
            let send_intent = path(&a, scenario, "send-intent");
            ensure!(
                !send_intent.exists(),
                "cancellation send unknown; reconcile exact packet"
            );
            save(
                &send_intent,
                &json!({"txid":tx.txid().to_string(),"packetHash":hash(&raw)}),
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
                "cancellation rejected; preserve send intent"
            );
        }
    }
    let report = json!({"state":if sending {"unpledged-return-broadcast"}else{"unpledged-return-signed"},"session":id,"txid":tx.txid().to_string(),"broadcastEnabled":sending,"publicDepositsEnabled":false});
    replace_private(
        &a.directory
            .join(format!("public/{scenario}-cancel-status.json")),
        &report,
    )?;
    Ok(report)
}
async fn confirm(id: &str, scenario: &str) -> Result<Value> {
    let a = audit(id, scenario)?;
    let d = draft(&a, scenario)?;
    let (raw, tx) = raw_transaction(&load(&path(&a, scenario, "signed"))?)?;
    check(&a, &d, &tx)?;
    let mut rpc = connect().await?;
    let h = known(&mut rpc, &tx, &raw)
        .await?
        .filter(|h| *h > 0)
        .ok_or_else(|| anyhow!("return not mined"))?;
    let tip = rpc
        .get_latest_block(ChainSpec {})
        .await?
        .into_inner()
        .height;
    ensure!(tip >= h + 9, "return confirmation pending");
    scan(id, "funding").await?;
    scan(id, scenario).await?;
    let received = load(&a.directory.join("client/funding-scan.json"))?;
    let spent = load(&a.directory.join(format!("client/{scenario}-scan.json")))?;
    ensure!(
        received["notes"].as_array().is_some_and(|ns| ns
            .iter()
            .filter(|n| n["txid"] == tx.txid().to_string()
                && n["value"].as_str()
                    == Some(
                        (a.minimum + lock::COLLATERAL_MARGIN - lock::PRIVATE_RETURN_FEE)
                            .to_string()
                            .as_str()
                    )
                && n["spent"] == false)
            .count()
            == 1)
            && spent["notes"].as_array().is_some_and(|ns| ns
                .iter()
                .any(|n| n["nullifier"] == a.frozen.nullifier && n["spent"] == true)),
        "recipient receipt or spent collateral missing"
    );
    not_defaulted(&a).await?;
    let report = json!({"state":"unpledged-shielded-return-confirmed","session":id,"txid":tx.txid().to_string(),"height":h,"confirmations":tip-h+1,"recipientVerified":true,"originalCollateralSpent":true,"broadcastEnabled":false,"publicDepositsEnabled":false,"independentOperators":false});
    replace_private(
        &a.directory
            .join(format!("public/{scenario}-cancel-confirmed.json")),
        &report,
    )?;
    Ok(report)
}
pub(super) async fn run(r: &Request) -> Result<Value> {
    let id = r
        .session
        .as_deref()
        .ok_or_else(|| anyhow!("session required"))?;
    let scenario = r
        .scenario
        .as_deref()
        .ok_or_else(|| anyhow!("scenario required"))?;
    ensure!(scenario == "default", "isolated default cancellation only");
    let sending = std::env::args().any(|v| v == "--send-isolated-test");
    ensure!(
        sending == (r.action == "cancel-send"),
        "unexpected cancellation send flag"
    );
    match r.action.as_str() {
        "cancel-prepare" => prepare(id, scenario).await,
        "cancel-sign" | "cancel-send" => sign_or_send(r, id, scenario, sending).await,
        "cancel-confirm" => confirm(id, scenario).await,
        _ => Err(anyhow!("unknown cancellation stage")),
    }
}
