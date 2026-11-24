//! One party's own exit from escrow on a sealed loan: the lender's claim after an unpaid
//! default, or the borrower's refund after a repaid one. It reads only that participant's
//! directory. The chain, not the coordinator, says whether the named default paid escrow.
use super::*;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Input {
    action: String,
    birthday: u32,
    minimum_zats: u64,
    escrow_fvk: String,
    default_digest: String,
    maturity: u32,
    transition_txid: String,
    lender_public_key: String,
    #[serde(default)]
    lender_seed: Option<String>,
    #[serde(default)]
    lender_context: Option<String>,
    #[serde(default)]
    receiver_fvk: Option<String>,
    #[serde(default)]
    signed_transaction: Option<String>,
}

fn receiver(i: &Input) -> Result<FullViewingKey> {
    if let Some(fvk) = &i.receiver_fvk {
        return viewing(fvk);
    }
    let mut seed = hex::decode(
        i.lender_seed
            .as_deref()
            .ok_or_else(|| anyhow!("missing receiver"))?,
    )?;
    let key = crate::companion_keys::lender_receiver(
        &seed,
        i.lender_context
            .as_deref()
            .ok_or_else(|| anyhow!("missing lender context"))?,
    );
    seed.fill(0);
    Ok(FullViewingKey::from(&key?))
}
fn viewing(value: &str) -> Result<FullViewingKey> {
    let raw: [u8; 96] = hex::decode(value)?
        .try_into()
        .map_err(|_| anyhow!("invalid escrow viewing material"))?;
    FullViewingKey::from_bytes(&raw).ok_or_else(|| anyhow!("invalid escrow viewing material"))
}
/// A coordinator-named txid only counts if it carries the digest this lender froze.
async fn confirmed_transition(i: &Input) -> Result<()> {
    let mut rpc = connect().await?;
    let mut id = hex::decode(&i.transition_txid)?;
    ensure!(id.len() == 32, "invalid default transaction id");
    id.reverse();
    let found = rpc
        .get_transaction(zcash_client_backend::proto::service::TxFilter {
            block: None,
            index: 0,
            hash: id,
        })
        .await?
        .into_inner();
    let tx = Transaction::read(&found.data[..], zcash_protocol::consensus::BranchId::Nu7)?;
    let tip = rpc
        .get_latest_block(ChainSpec {})
        .await?
        .into_inner()
        .height;
    ensure!(
        tx.txid().to_string() == i.transition_txid
            && lock::default_digest(&tx, &i.lender_public_key)? == i.default_digest
            && tx.lock_time() == i.maturity
            && found.height > 0
            && found.height + 9 <= tip,
        "default into escrow is not confirmed"
    );
    Ok(())
}
/// What the second operator must confirm: the note exists and nobody spent it.
fn escrow_note(notes: &Value, i: &Input) -> Result<Value> {
    let found: Vec<_> = notes
        .as_array()
        .ok_or_else(|| anyhow!("missing escrow scan"))?
        .iter()
        .filter(|n| n["txid"] == i.transition_txid && n["spent"] == false)
        .collect();
    ensure!(found.len() == 1, "one confirmed unpaid escrow required");
    Ok(json!({"cmx":found[0]["cmx"],"height":found[0]["height"],"nullifier":found[0]["nullifier"]}))
}
/// Pins the anchor before signers are asked to confirm it with a second operator.
async fn scan_escrow(i: &Input, dir: &Path) -> Result<Value> {
    // A built draft is pinned to its anchor: reuse it rather than move the proposal.
    if dir.join("draft.json").exists() {
        let record = load(&dir.join("scan.json"))?;
        return Ok(
            json!({"state":"lender-claim-anchor-found","anchorHeight":record["anchorHeight"],"blockHash":record["blockHash"],"root":record["root"],"note":escrow_note(&record["notes"],i)?,"broadcastEnabled":false,"publicDepositsEnabled":false,"valuesPrinted":false}),
        );
    }
    confirmed_transition(i).await?;
    let found = scan_chain(&viewing(&i.escrow_fvk)?, i.birthday)
        .await?
        .ok_or_else(|| anyhow!("escrow scan window not ready"))?;
    let note = found
        .notes
        .iter()
        .filter(|n| {
            n["txid"] == i.transition_txid
                && n["spent"] == false
                && n["value"].as_str() == Some(i.minimum_zats.to_string().as_str())
        })
        .count();
    ensure!(note == 1, "one confirmed unpaid escrow required");
    replace_private(
        &dir.join("scan.json"),
        &json!({"version":1,"tip":found.tip,"anchorHeight":found.end,"blockHash":found.hash,"root":hex::encode(found.root),"notes":found.notes}),
    )?;
    let notes = json!(found.notes);
    Ok(
        json!({"state":"lender-claim-anchor-found","anchorHeight":found.end,"blockHash":found.hash,"root":hex::encode(found.root),"note":escrow_note(&notes,i)?,"broadcastEnabled":false,"publicDepositsEnabled":false,"valuesPrinted":false}),
    )
}
async fn build(i: &Input, dir: &Path) -> Result<Value> {
    let path = dir.join("draft.json");
    let destination = receiver(i)?;
    if !path.exists() {
        confirmed_transition(i).await?;
        let record = load(&dir.join("scan.json"))?;
        let notes: Vec<_> = record["notes"]
            .as_array()
            .ok_or_else(|| anyhow!("missing escrow scan"))?
            .iter()
            .filter(|n| {
                n["txid"] == i.transition_txid
                    && n["spent"] == false
                    && n["value"].as_str() == Some(i.minimum_zats.to_string().as_str())
            })
            .collect();
        ensure!(notes.len() == 1, "one confirmed unpaid escrow required");
        let height = record["anchorHeight"]
            .as_u64()
            .ok_or_else(|| anyhow!("missing claim anchor"))?;
        let mut rpc = connect().await?;
        let root = Option::<orchard::Anchor>::from(orchard::Anchor::from_bytes(
            hex::decode(text(&record, "root")?)?
                .try_into()
                .map_err(|_| anyhow!("bad claim root"))?,
        ))
        .ok_or_else(|| anyhow!("invalid claim root"))?;
        anchor(&mut rpc, height, &record["blockHash"], &root).await?;
        let escrow = viewing(&i.escrow_fvk)?;
        let (note, note_path) = crate::live_transfer::scanned_note(notes[0], &escrow, root)?;
        let tip = u32::try_from(
            rpc.get_latest_block(ChainSpec {})
                .await?
                .into_inner()
                .height,
        )?;
        let draft = lock::prepare_live_escrow_return(lock::ClientExit {
            custody: &escrow,
            note,
            path: note_path,
            anchor: root,
            return_to: destination.address_at(0u32, Scope::External),
            tip,
            expected: i.minimum_zats,
        })?;
        lock::verify_escrow_destination(&draft, &destination, i.minimum_zats)?;
        anchor(&mut rpc, height, &record["blockHash"], &root).await?;
        save(&path, &draft)?;
    }
    let draft: lock::LiveDraft = serde_json::from_slice(&fs::read(&path)?)?;
    lock::verify_escrow_destination(&draft, &destination, i.minimum_zats)?;
    let record = load(&dir.join("scan.json"))?;
    Ok(
        json!({"state":"lender-claim-prepared-not-signed","draft":draft,"receiverFvk":hex::encode(destination.to_bytes()),"anchorHeight":record["anchorHeight"],"blockHash":record["blockHash"],"broadcastEnabled":false,"publicDepositsEnabled":false,"valuesPrinted":false}),
    )
}
fn signed(i: &Input, dir: &Path) -> Result<(Vec<u8>, Transaction)> {
    let raw = hex::decode(
        i.signed_transaction
            .as_deref()
            .ok_or_else(|| anyhow!("missing signed claim"))?,
    )?;
    let tx = Transaction::read(&raw[..], zcash_protocol::consensus::BranchId::Nu7)?;
    let draft: lock::LiveDraft = serde_json::from_slice(&fs::read(dir.join("draft.json"))?)?;
    unpaid::check_claim_tx(&draft, &tx, &receiver(i)?, i.minimum_zats)?;
    Ok((raw, tx))
}
/// A recorded intent with no visible transaction means the outcome is unknown: never resend.
async fn send(i: &Input, dir: &Path) -> Result<Value> {
    ensure!(
        std::env::args().any(|v| v == "--send-isolated-test"),
        "explicit claim send flag required"
    );
    let (raw, tx) = signed(i, dir)?;
    let mut rpc = connect().await?;
    let intent = dir.join("send-intent.json");
    let status = known(&mut rpc, &tx, &raw).await?;
    if status.is_none() {
        ensure!(
            !intent.exists(),
            "claim send outcome unknown; reconcile exact hash"
        );
        save(
            &intent,
            &json!({"version":1,"txid":tx.txid().to_string(),"packetHash":hash(&raw)}),
        )?;
        let sent = rpc
            .send_transaction(zcash_client_backend::proto::service::RawTransaction {
                data: raw.clone(),
                height: 0,
            })
            .await?
            .into_inner();
        ensure!(sent.error_code == 0, "claim rejected; preserve intent");
    }
    Ok(
        json!({"state":"lender-claim-sent","txid":tx.txid().to_string(),"broadcastEnabled":true,"publicDepositsEnabled":false,"valuesPrinted":false}),
    )
}
async fn confirm(i: &Input, dir: &Path) -> Result<Value> {
    let (raw, tx) = signed(i, dir)?;
    let mut rpc = connect().await?;
    let height = known(&mut rpc, &tx, &raw).await?.filter(|h| *h > 0);
    let tip = rpc
        .get_latest_block(ChainSpec {})
        .await?
        .into_inner()
        .height;
    let confirmations = height.map_or(0, |h| tip.saturating_sub(h) + 1);
    if confirmations < 10 {
        return Ok(
            json!({"state":"lender-claim-awaiting-confirmations","txid":tx.txid().to_string(),"confirmations":confirmations,"broadcastEnabled":false,"publicDepositsEnabled":false,"valuesPrinted":false}),
        );
    }
    let txid = tx.txid().to_string();
    let received = scan_chain(&receiver(i)?, i.birthday)
        .await?
        .ok_or_else(|| anyhow!("receiver scan window not ready"))?;
    let expected = (i.minimum_zats - lock::PRIVATE_RETURN_FEE).to_string();
    ensure!(
        received
            .notes
            .iter()
            .filter(|n| n["txid"] == txid && n["value"] == expected && n["spent"] == false)
            .count()
            == 1,
        "lender receipt missing"
    );
    Ok(
        json!({"state":"lender-claim-confirmed","txid":txid,"confirmations":confirmations,"lenderReceiptVerified":true,"broadcastEnabled":false,"publicDepositsEnabled":false,"valuesPrinted":false}),
    )
}
pub(in crate::live_session) fn command() -> Result<()> {
    let dir = PathBuf::from(
        std::env::args()
            .nth(2)
            .ok_or_else(|| anyhow!("claim directory required"))?,
    );
    let mut bytes = Vec::new();
    std::io::stdin().take(400_001).read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= 400_000, "oversized claim");
    let input: Input = serde_json::from_slice(&bytes)?;
    bytes.fill(0);
    ensure!(
        input.minimum_zats > lock::PRIVATE_RETURN_FEE
            && lock::ALLOWED_MINIMUMS.contains(&input.minimum_zats),
        "unsupported claim minimum"
    );
    let result = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(async {
            tokio::time::timeout(Duration::from_secs(120), async {
                match input.action.as_str() {
                    "scan" => scan_escrow(&input, &dir).await,
                    "build" => build(&input, &dir).await,
                    "send" => send(&input, &dir).await,
                    "confirm" => confirm(&input, &dir).await,
                    _ => Err(anyhow!("unknown claim action")),
                }
            })
            .await
            .map_err(|_| anyhow!("claim timed out"))?
        })?;
    println!("{result}");
    Ok(())
}
