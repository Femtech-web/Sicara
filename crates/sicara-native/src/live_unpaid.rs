//! Isolated lender recovery, distinct from the repaid-client backup branch.
//! Only a fresh canonical nonzero-debt admission permits transition/sign/send.
use super::*;

fn proposal_path(a: &Audit, scenario: &str, stage: &str) -> PathBuf {
    a.directory
        .join(format!("public/{scenario}-unpaid-{stage}-proposal.json"))
}
fn check_admission(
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
        "invalid unpaid admission token"
    );
    let bytes = fs::read(
        a.directory
            .join(format!("public/{scenario}-loan-binding.json")),
    )?;
    let binding: Value = serde_json::from_slice(&bytes)?;
    ensure!(
        binding.get("settlementTx").is_none()
            && binding["custodyKey"] == format!("0x{}", a.frozen.custody_key),
        "repaid or changed lender binding"
    );
    let first = load(&a.directory.join(format!(
        "cosigner/{scenario}-unpaid-{stage}-admission-{token}.json"
    )))?;
    let second = load(&a.directory.join(format!(
        "lender/{scenario}-unpaid-{stage}-admission-{token}.json"
    )))?;
    let at = first["verifiedAt"]
        .as_u64()
        .ok_or_else(|| anyhow!("missing unpaid verification time"))?;
    let now = now_ms()?;
    ensure!(
        first == second
            && first["version"] == 1
            && first["scope"] == "canonical-unpaid-escrow-admission"
            && first["session"] == id
            && first["scenario"] == scenario
            && first["action"] == action
            && first["stage"] == stage
            && first["bindingFileHash"] == hash(bytes)
            && first["digest"] == proposal["digest"]
            && first["proposalHash"] == proposal["proposalHash"]
            && first["escrowKey"] == a.public["escrowKey"]
            && first["pool"] == binding["pool"]
            && first["loanId"] == binding["loanId"]
            && first["partner"] == "lender"
            && at <= now
            && now - at <= 120_000,
        "missing or stale nonzero-debt admission"
    );
    ensure!(
        first["observedBlock"]
            .as_str()
            .is_some_and(|v| v.parse::<u64>().is_ok_and(|n| n > 0))
            && first["observedBlockHash"]
                .as_str()
                .is_some_and(|v| v.starts_with("0x") && v.len() == 66),
        "missing confirmed debt observation"
    );
    Ok(())
}
async fn audit_unpaid(id: &str, scenario: &str) -> Result<Value> {
    let report = audit_transition(id, scenario).await?;
    let a = audit(id, scenario)?;
    replace_private(
        &proposal_path(&a, scenario, "transition"),
        &default_proposal(&a, id, scenario),
    )?;
    Ok(report)
}
async fn transition_unpaid(id: &str, scenario: &str, token: &str) -> Result<Value> {
    audit_unpaid(id, scenario).await?;
    let a = audit(id, scenario)?;
    check_admission(
        &a,
        id,
        scenario,
        "unpaid-transition",
        "transition",
        token,
        &default_proposal(&a, id, scenario),
    )?;
    send_exact(&a, id, scenario, "unpaid-transition", &a.tx, &a.raw).await
}
fn receiver(a: &Audit) -> Result<FullViewingKey> {
    let private = load(&a.directory.join("lender/recovery-receiver.json"))?;
    ensure!(
        private["network"] == "zcash-testnet",
        "wrong lender receiver network"
    );
    let bytes: [u8; 96] = hex::decode(text(&private, "fvk")?)?
        .try_into()
        .map_err(|_| anyhow!("invalid lender viewing material"))?;
    FullViewingKey::from_bytes(&bytes).ok_or_else(|| anyhow!("invalid lender receiver"))
}
fn ensure_receiver(a: &Audit) -> Result<FullViewingKey> {
    let path = a.directory.join("lender/recovery-receiver.json");
    if !path.exists() {
        let sk = loop {
            if let Some(sk) = Option::<orchard::keys::SpendingKey>::from(
                orchard::keys::SpendingKey::from_bytes(bytes32()?),
            ) {
                break sk;
            }
        };
        let fvk = FullViewingKey::from(&sk);
        save(
            &path,
            &json!({"version":1,"network":"zcash-testnet","spendingKey":hex::encode(sk.to_bytes()),"fvk":hex::encode(fvk.to_bytes())}),
        )?;
    }
    receiver(a)
}
async fn prepare_claim(id: &str, scenario: &str) -> Result<Value> {
    let a = audit(id, scenario)?;
    confirmed_default(&a).await?;
    let destination = ensure_receiver(&a)?;
    let draft_path = a
        .directory
        .join(format!("lender/{scenario}-unpaid-claim-draft.json"));
    ensure!(
        !draft_path.exists(),
        "claim draft exists; preserve exact proposal"
    );
    scan(id, &format!("{scenario}-escrow")).await?;
    let record = load(
        &a.directory
            .join(format!("client/{scenario}-escrow-scan.json")),
    )?;
    let notes: Vec<_> = record["notes"]
        .as_array()
        .ok_or_else(|| anyhow!("missing escrow scan"))?
        .iter()
        .filter(|n| {
            n["txid"] == a.packet["txid"]
                && n["spent"] == false
                && n["value"].as_str() == Some(a.minimum.to_string().as_str())
        })
        .collect();
    ensure!(notes.len() == 1, "one confirmed unpaid escrow required");
    let height = record["anchorHeight"]
        .as_u64()
        .ok_or_else(|| anyhow!("missing claim anchor"))?;
    let mut rpc = connect().await?;
    let state = rpc
        .get_tree_state(BlockId {
            height,
            hash: vec![],
        })
        .await?
        .into_inner();
    let root: orchard::Anchor = state.ironwood_tree()?.root().into();
    anchor(&mut rpc, height, &record["blockHash"], &root).await?;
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
        return_to: destination.address_at(0u32, Scope::External),
        tip,
        expected: a.minimum,
    })?;
    lock::verify_escrow_destination(&draft, &destination, a.minimum)?;
    anchor(&mut rpc, height, &record["blockHash"], &root).await?;
    save(&draft_path, &draft)?;
    save(
        &a.directory
            .join(format!("lender/{scenario}-unpaid-claim-anchor.json")),
        &json!({"height":height,"blockHash":state.hash}),
    )?;
    save(
        &proposal_path(&a, scenario, "claim"),
        &json!({"version":1,"session":id,"scenario":scenario,"stage":"refund","digest":draft.digest,"proposalHash":hash(hex::decode(&draft.redacted_pczt)?),"escrowKey":draft.custody_key,"nullifier":draft.nullifier,"redactedPczt":draft.redacted_pczt,"privateOutputPolicyVerified":true,"broadcastEnabled":false,"independentOperators":false}),
    )?;
    Ok(
        json!({"state":"lender-claim-prepared-not-signed","session":id,"scenario":scenario,"broadcastEnabled":false,"publicDepositsEnabled":false,"valuesPrinted":false}),
    )
}
pub(super) fn check_claim(a: &Audit, draft: &lock::LiveDraft, tx: &Transaction) -> Result<()> {
    ensure!(
        draft.custody_key == a.public["escrowKey"],
        "claim escrow changed"
    );
    check_claim_tx(draft, tx, &receiver(a)?, a.minimum)
}
pub(super) fn check_claim_tx(
    draft: &lock::LiveDraft,
    tx: &Transaction,
    destination: &FullViewingKey,
    minimum: u64,
) -> Result<()> {
    lock::verify_client_transaction(tx)?;
    lock::verify_shielded_digest(tx, &draft.digest)?;
    lock::verify_escrow_destination(draft, destination, minimum)?;
    let bundle = tx
        .ironwood_bundle()
        .ok_or_else(|| anyhow!("missing claim bundle"))?;
    let mine = bundle.decrypt_outputs_with_keys(&[destination.to_ivk(Scope::External)]);
    ensure!(
        tx.lock_time() == 0
            && u32::from(tx.expiry_height()) == 0
            && tx.transparent_bundle().is_none()
            && bundle.actions().len() == 2
            && i64::from(*bundle.value_balance()) == 10_000
            && bundle
                .actions()
                .iter()
                .filter(|v| hex::encode(v.nullifier().to_bytes()) == draft.nullifier)
                .count()
                == 1
            && mine.len() == 1
            && mine[0].2.value().inner() == minimum - lock::PRIVATE_RETURN_FEE
            && mine[0].2.recipient() == destination.address_at(0u32, Scope::External),
        "lender claim destination or fee changed"
    );
    Ok(())
}
async fn sign_or_send(id: &str, scenario: &str, token: &str, sending: bool) -> Result<Value> {
    let a = audit(id, scenario)?;
    confirmed_default(&a).await?;
    let proposal = load(&proposal_path(&a, scenario, "claim"))?;
    let action = if sending {
        "unpaid-broadcast"
    } else {
        "unpaid-sign"
    };
    check_admission(&a, id, scenario, action, "claim", token, &proposal)?;
    let draft: lock::LiveDraft = serde_json::from_slice(&fs::read(
        a.directory
            .join(format!("lender/{scenario}-unpaid-claim-draft.json")),
    )?)?;
    ensure!(
        proposal["digest"] == draft.digest
            && proposal["nullifier"] == draft.nullifier
            && proposal["proposalHash"] == hash(hex::decode(&draft.redacted_pczt)?),
        "claim proposal changed"
    );
    lock::verify_escrow_destination(&draft, &receiver(&a)?, a.minimum)?;
    let state = load(
        &a.directory
            .join(format!("lender/{scenario}-unpaid-claim-anchor.json")),
    )?;
    let root = Option::<orchard::Anchor>::from(orchard::Anchor::from_bytes(
        hex::decode(&draft.anchor)?
            .try_into()
            .map_err(|_| anyhow!("bad claim root"))?,
    ))
    .ok_or_else(|| anyhow!("invalid claim root"))?;
    anchor(
        &mut connect().await?,
        state["height"]
            .as_u64()
            .ok_or_else(|| anyhow!("missing claim height"))?,
        &state["blockHash"],
        &root,
    )
    .await?;
    let packet_path = a
        .directory
        .join(format!("lender/{scenario}-unpaid-claim-signed.json"));
    let (raw, tx) = if packet_path.exists() {
        raw_transaction(&load(&packet_path)?)?
    } else {
        ensure!(!sending, "claim must be signed before send");
        let group = PublicKeyPackage::deserialize(&hex::decode(text(&a.public, "escrowGroup")?)?)?;
        let mut keys = Vec::new();
        for role in ["lender", "cosigner"] {
            let private = load(&a.directory.join(format!("{role}/{scenario}.json")))?;
            keys.push(KeyPackage::deserialize(&hex::decode(text(
                &private,
                "escrowKeyPackage",
            )?)?)?);
        }
        check_admission(&a, id, scenario, action, "claim", token, &proposal)?;
        // Same co-signer decision and FROST namespace as the paid refund.
        let tx = lock::sign_live_escrow_claim(
            &draft,
            &keys,
            &group,
            &a.directory.join(format!("{scenario}-backup-signing")),
        )?;
        check_claim(&a, &draft, &tx)?;
        let mut raw = Vec::new();
        tx.write(&mut raw)?;
        save(
            &packet_path,
            &json!({"version":1,"session":id,"scenario":scenario,"network":"zcash-testnet","txid":tx.txid().to_string(),"rawTransaction":hex::encode(&raw)}),
        )?;
        (raw, tx)
    };
    check_claim(&a, &draft, &tx)?;
    check_admission(&a, id, scenario, action, "claim", token, &proposal)?;
    if sending {
        send_exact(&a, id, scenario, "unpaid-claim", &tx, &raw).await
    } else {
        Ok(
            json!({"state":"lender-claim-signed-not-broadcast","session":id,"scenario":scenario,"txid":tx.txid().to_string(),"broadcastEnabled":false,"publicDepositsEnabled":false,"valuesPrinted":false}),
        )
    }
}
async fn confirm_claim(id: &str, scenario: &str) -> Result<Value> {
    let a = audit(id, scenario)?;
    let transition_height = confirmed_default(&a).await?;
    let (raw, tx) = raw_transaction(&load(
        &a.directory
            .join(format!("lender/{scenario}-unpaid-claim-signed.json")),
    )?)?;
    let draft: lock::LiveDraft = serde_json::from_slice(&fs::read(
        a.directory
            .join(format!("lender/{scenario}-unpaid-claim-draft.json")),
    )?)?;
    check_claim(&a, &draft, &tx)?;
    let mut rpc = connect().await?;
    let height = known(&mut rpc, &tx, &raw)
        .await?
        .filter(|h| *h > 0)
        .ok_or_else(|| anyhow!("claim not mined"))?;
    let tip = rpc
        .get_latest_block(ChainSpec {})
        .await?
        .into_inner()
        .height;
    ensure!(height + 9 <= tip, "claim needs ten confirmations");
    scan(id, "lender-recovery").await?;
    scan(id, "funding").await?;
    scan(id, &format!("{scenario}-escrow")).await?;
    let lender = load(&a.directory.join("client/lender-recovery-scan.json"))?;
    let borrower = load(&a.directory.join("client/funding-scan.json"))?;
    let escrow = load(
        &a.directory
            .join(format!("client/{scenario}-escrow-scan.json")),
    )?;
    let matching = |v: &Value, hash: &Value, value: &str| -> bool {
        v["notes"].as_array().is_some_and(|notes| {
            notes
                .iter()
                .filter(|n| &n["txid"] == hash && n["value"] == value)
                .count()
                == 1
        })
    };
    ensure!(
        matching(
            &lender,
            &json!(tx.txid().to_string()),
            &(a.minimum - lock::PRIVATE_RETURN_FEE).to_string(),
        ) && matching(&borrower, &a.packet["txid"], "85000"),
        "lender receipt or borrower surplus missing"
    );
    ensure!(
        escrow["notes"].as_array().is_some_and(|notes| notes
            .iter()
            .filter(|n| n["nullifier"] == draft.nullifier && n["spent"] == true)
            .count()
            == 1),
        "escrow spent note not confirmed"
    );
    let report = json!({"state":"unpaid-lender-recovery-confirmed","session":id,"scenario":scenario,"transitionTxid":a.tx.txid().to_string(),"claimTxid":tx.txid().to_string(),"transitionHeight":transition_height,"claimHeight":height,"confirmations":tip-height+1,"lenderReceiptVerified":true,"borrowerSurplusVerified":true,"escrowSpent":true,"tokenDebtRepaidByRecovery":false,"fairDefaultEconomicsVerified":false,"independentOperators":false,"scope":"one-host-fixed-public-minimum-test-only","broadcastEnabled":false,"publicDepositsEnabled":false,"valuesPrinted":false});
    replace_private(
        &a.directory
            .join(format!("public/{scenario}-unpaid-recovery-confirmed.json")),
        &report,
    )?;
    Ok(report)
}
fn explicit_height_lock(code: i32, message: &str, maturity: u32) -> bool {
    code != 0
        && (message.contains("non-final")
            || message.contains("nonfinal")
            || (code == -25
                && message.contains("transaction did not pass consensus validation: ")
                && message.ends_with(&format!(
                    "transaction is locked until after block height {maturity}"
                ))))
}

async fn review_early_rejection(id: &str, scenario: &str) -> Result<Value> {
    let a = audit(id, scenario)?;
    let attempt = load(
        &a.directory
            .join(format!("client/{scenario}-early-rejection-attempt.json")),
    )?;
    let response = load(
        &a.directory
            .join(format!("client/{scenario}-early-response-0.json")),
    )?;
    ensure!(
        attempt["session"] == id
            && attempt["scenario"] == scenario
            && attempt["txid"] == a.tx.txid().to_string()
            && attempt["packetHash"] == hash(&a.raw)
            && attempt["maturity"] == a.frozen.maturity
            && attempt["tip"]
                .as_u64()
                .is_some_and(|tip| tip < u64::from(a.frozen.maturity)),
        "early response packet binding changed"
    );
    let code = i32::try_from(
        response["errorCode"]
            .as_i64()
            .ok_or_else(|| anyhow!("missing rejection code"))?,
    )?;
    let message = response["errorMessage"]
        .as_str()
        .ok_or_else(|| anyhow!("missing rejection response"))?
        .to_ascii_lowercase();
    ensure!(
        explicit_height_lock(code, &message, a.frozen.maturity),
        "recorded response is not an explicit maturity rejection"
    );
    let report = json!({"state":"funded-default-rejected-before-maturity","session":id,"scenario":scenario,"txid":a.tx.txid().to_string(),"observedTip":attempt["tip"],"maturityHeight":a.frozen.maturity,"rejection":"non-final","scope":"trusted-test-server-mempool-rejection-not-independent-consensus","broadcastEnabled":true,"publicDepositsEnabled":false,"valuesPrinted":false});
    save(
        &a.directory
            .join(format!("public/{scenario}-early-rejection.json")),
        &report,
    )?;
    Ok(
        json!({"state":"recorded-maturity-rejection-verified","session":id,"scenario":scenario,"txid":a.tx.txid().to_string(),"broadcastEnabled":false,"publicDepositsEnabled":false,"valuesPrinted":false}),
    )
}

async fn early_rejection(id: &str, scenario: &str, attempt: u8) -> Result<Value> {
    let a = audit(id, scenario)?;
    let mut rpc = connect().await?;
    let tip = rpc
        .get_latest_block(ChainSpec {})
        .await?
        .into_inner()
        .height;
    ensure!(
        tip < u64::from(a.frozen.maturity),
        "default is already mature; cannot test early rejection"
    );
    ensure!(
        known(&mut rpc, &a.tx, &a.raw).await?.is_none(),
        "default already observed"
    );
    let bundle =
        a.tx.ironwood_bundle()
            .ok_or_else(|| anyhow!("missing default bundle"))?;
    anchor(
        &mut rpc,
        a.packet["anchorHeight"]
            .as_u64()
            .ok_or_else(|| anyhow!("missing default anchor"))?,
        &a.packet["anchorHash"],
        bundle.anchor(),
    )
    .await?;
    if attempt > 0 {
        let previous = load(
            &a.directory
                .join(format!("client/{scenario}-early-rejection-attempt.json")),
        )?;
        ensure!(
            previous["txid"] == a.tx.txid().to_string() && previous["packetHash"] == hash(&a.raw),
            "original early-test packet changed"
        );
    }
    let suffix = match attempt {
        0 => "attempt",
        1 => "reconcile-attempt",
        2 => "diagnose-attempt",
        _ => return Err(anyhow!("invalid early rejection attempt")),
    };
    let intent = a
        .directory
        .join(format!("client/{scenario}-early-rejection-{suffix}.json"));
    ensure!(
        !intent.exists(),
        "early test already attempted; reconcile existing result"
    );
    save(
        &intent,
        &json!({"session":id,"scenario":scenario,"txid":a.tx.txid().to_string(),"tip":tip,"maturity":a.frozen.maturity,"packetHash":hash(&a.raw)}),
    )?;
    let response = rpc
        .send_transaction(zcash_client_backend::proto::service::RawTransaction {
            data: a.raw.clone(),
            height: 0,
        })
        .await;
    let (rejected, explicit_nonfinal, category) = match response {
        Ok(response) => {
            let response = response.into_inner();
            ensure!(
                response.error_message.len() < 8192,
                "oversized rejection diagnostic"
            );
            save(
                &a.directory
                    .join(format!("client/{scenario}-early-response-{attempt}.json")),
                &json!({"errorCode":response.error_code,"errorMessage":response.error_message}),
            )?;
            let message = response.error_message.to_ascii_lowercase();
            (
                response.error_code != 0,
                explicit_height_lock(response.error_code, &message, a.frozen.maturity),
                "rpc-response",
            )
        }
        Err(status) => {
            let message = status.message().to_ascii_lowercase();
            let network_unknown = matches!(
                status.code(),
                tonic::Code::Unavailable | tonic::Code::DeadlineExceeded | tonic::Code::Cancelled
            );
            (
                !network_unknown,
                !network_unknown && (message.contains("non-final") || message.contains("nonfinal")),
                "grpc-error",
            )
        }
    };
    let result = json!({"session":id,"scenario":scenario,"attempt":attempt,"rejected":rejected,"explicitNonFinal":explicit_nonfinal,"responseCategory":category,"txid":a.tx.txid().to_string()});
    save(
        &a.directory.join(format!(
            "public/{scenario}-early-rejection-result-{attempt}.json"
        )),
        &result,
    )?;
    // Preserve the first result as historical evidence. Later exact-packet
    // diagnostics have their own immutable receipts, including failures.
    if attempt == 0 {
        save(
            &a.directory
                .join(format!("public/{scenario}-early-rejection-result.json")),
            &result,
        )?;
    }
    ensure!(
        rejected && explicit_nonfinal,
        "early default did not return explicit non-final rejection; preserve evidence"
    );
    let report = json!({"state":"funded-default-rejected-before-maturity","session":id,"scenario":scenario,"txid":a.tx.txid().to_string(),"observedTip":tip,"maturityHeight":a.frozen.maturity,"rejection":"non-final","scope":"trusted-test-server-mempool-rejection-not-independent-consensus","broadcastEnabled":true,"publicDepositsEnabled":false,"valuesPrinted":false});
    save(
        &a.directory
            .join(format!("public/{scenario}-early-rejection.json")),
        &report,
    )?;
    Ok(report)
}
pub(super) async fn run(r: &Request) -> Result<Value> {
    let id = r
        .session
        .as_deref()
        .ok_or_else(|| anyhow!("unpaid session required"))?;
    let scenario = r
        .scenario
        .as_deref()
        .ok_or_else(|| anyhow!("unpaid scenario required"))?;
    ensure!(
        ["release", "default", "recovery"].contains(&scenario),
        "invalid unpaid scenario"
    );
    let sending = matches!(
        r.action.as_str(),
        "unpaid-prime"
            | "unpaid-transition"
            | "unpaid-broadcast"
            | "unpaid-early"
            | "unpaid-early-reconcile"
            | "unpaid-early-diagnose"
    );
    ensure!(
        sending == std::env::args().any(|v| v == "--send-isolated-test"),
        "unpaid send flag mismatch"
    );
    ensure!(
        ((sending && r.action != "unpaid-prime" && !r.action.starts_with("unpaid-early"))
            || r.action == "unpaid-sign")
            == r.admission.is_some(),
        "unpaid admission mismatch"
    );
    match r.action.as_str() {
        "unpaid-early-review" => review_early_rejection(id, scenario).await,
        "unpaid-prime" => {
            super::super::prepare_lock(id, scenario, true).await?;
            early_rejection(id, scenario, 0).await
        }
        "unpaid-early" => early_rejection(id, scenario, 0).await,
        "unpaid-early-reconcile" => early_rejection(id, scenario, 1).await,
        "unpaid-early-diagnose" => early_rejection(id, scenario, 2).await,
        "unpaid-status" => {
            let a = audit(id, scenario)?;
            let mut rpc = connect().await?;
            let height = known(&mut rpc, &a.tx, &a.raw).await?;
            let tip = rpc
                .get_latest_block(ChainSpec {})
                .await?
                .into_inner()
                .height;
            let claim_path = a
                .directory
                .join(format!("lender/{scenario}-unpaid-claim-signed.json"));
            let claim_height = if claim_path.exists() {
                let (raw, tx) = raw_transaction(&load(&claim_path)?)?;
                known(&mut rpc, &tx, &raw).await?
            } else {
                None
            };
            let claim_confirmations = claim_height
                .filter(|h| *h > 0 && *h <= tip)
                .map_or(0, |h| tip - h + 1);
            Ok(
                json!({"state":"unpaid-default-chain-status","tip":tip,"maturityHeight":a.frozen.maturity,"defaultHeight":height,"claimHeight":claim_height,"claimConfirmations":claim_confirmations,"requiredConfirmations":10,"broadcastEnabled":false,"publicDepositsEnabled":false,"valuesPrinted":false}),
            )
        }
        "unpaid-audit" => audit_unpaid(id, scenario).await,
        "unpaid-transition" => {
            transition_unpaid(
                id,
                scenario,
                r.admission
                    .as_deref()
                    .ok_or_else(|| anyhow!("missing unpaid admission"))?,
            )
            .await
        }
        "unpaid-prepare" => prepare_claim(id, scenario).await,
        "unpaid-sign" | "unpaid-broadcast" => {
            sign_or_send(
                id,
                scenario,
                r.admission
                    .as_deref()
                    .ok_or_else(|| anyhow!("missing unpaid admission"))?,
                sending,
            )
            .await
        }
        "unpaid-confirm" => confirm_claim(id, scenario).await,
        _ => Err(anyhow!("unknown unpaid action")),
    }
}

#[cfg(test)]
mod rejection_tests {
    use super::explicit_height_lock;

    #[test]
    fn only_explicit_consensus_maturity_rejections_pass() {
        let message = "failed to validate tx: WtxId(\"private\"), error: transaction did not pass consensus validation: transaction is locked until after block height 4571461";
        assert!(explicit_height_lock(-25, message, 4_571_461));
        assert!(!explicit_height_lock(-25, message, 4_571_462));
        assert!(!explicit_height_lock(0, message, 4_571_461));
        assert!(!explicit_height_lock(-26, message, 4_571_461));
        assert!(!explicit_height_lock(-25, "insufficient fee", 4_571_461));
        assert!(!explicit_height_lock(
            -25,
            "transaction is locked until after block height 4571461",
            4_571_461
        ));
        assert!(explicit_height_lock(-26, "non-final", 4_571_461));
    }
}
