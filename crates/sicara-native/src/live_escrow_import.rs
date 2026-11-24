//! Verify a role-local aggregate before importing exact recovery bytes. No keys.
use super::*;
pub(super) async fn run(r: &Request) -> Result<Value> {
    ensure!(
        !std::env::args().any(|v| v == "--send-isolated-test") && r.admission.is_none(),
        "import cannot send"
    );
    let id = r
        .session
        .as_deref()
        .ok_or_else(|| anyhow!("missing session"))?;
    let scenario = r
        .scenario
        .as_deref()
        .ok_or_else(|| anyhow!("missing scenario"))?;
    let name = r
        .source
        .as_deref()
        .ok_or_else(|| anyhow!("missing service name"))?;
    ensure!(
        !name.is_empty()
            && name.len() <= 48
            && name
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-'),
        "invalid service name"
    );
    let unpaid = r.action == "unpaid-service-import";
    let a = audit(id, scenario)?;
    confirmed_default(&a).await?;
    let home = PathBuf::from(".local/private-loans")
        .join(name)
        .join("escrow");
    let manifest = load(&home.join(if unpaid {
        "unpaid-job.json"
    } else {
        "paid-job.json"
    }))?;
    let job = text(&manifest, "job")?;
    ensure!(
        job.len() == 32
            && job.bytes().all(|b| b.is_ascii_hexdigit())
            && manifest["session"] == id
            && manifest["scenario"] == scenario
            && manifest["mode"]
                == if unpaid {
                    "testnet-escrow-unpaid"
                } else {
                    "testnet-escrow-paid"
                },
        "escrow manifest changed"
    );
    let role = if unpaid { "lender" } else { "client" };
    let suffix = if unpaid {
        "unpaid-claim"
    } else {
        "backup-refund"
    };
    let draft: lock::LiveDraft = serde_json::from_slice(&fs::read(
        a.directory
            .join(format!("{role}/{scenario}-{suffix}-draft.json")),
    )?)?;
    let j = load(&home.join(format!("{role}/jobs/{job}.json")))?;
    ensure!(
        j["digest"] == draft.digest
            && j["pczt"] == draft.redacted_pczt
            && j["nullifier"] == draft.nullifier,
        "escrow signed proposal changed"
    );
    let raw = fs::read(home.join(format!("{role}/finished-{job}.bin")))?;
    let tx = Transaction::read(&raw[..], zcash_protocol::consensus::BranchId::Nu7)?;
    if unpaid {
        unpaid::check_claim(&a, &draft, &tx)?;
    } else {
        check_refund(&a, &draft, &tx)?;
    }
    let packet = json!({"version":1,"session":id,"scenario":scenario,"network":"zcash-testnet","txid":tx.txid().to_string(),"rawTransaction":hex::encode(raw)});
    let target = a
        .directory
        .join(format!("{role}/{scenario}-{suffix}-signed.json"));
    if target.exists() {
        ensure!(load(&target)? == packet, "existing recovery packet changed");
    } else {
        save(&target, &packet)?;
    }
    Ok(
        json!({"session":id,"scenario":scenario,"state":"role-local-recovery-imported-not-broadcast","txid":tx.txid().to_string(),"roleLocalSignatures":true,"broadcastEnabled":false,"publicDepositsEnabled":false}),
    )
}
