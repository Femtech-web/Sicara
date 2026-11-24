//! Imports externally aggregated role-local signatures; never loads peer shares.
use super::*;
use crate::{
    lock,
    signing_journal::{FrozenDefault, SigningJournal},
};
use sha2::{Digest, Sha256};
use zcash_primitives::transaction::Transaction;
use zcash_protocol::consensus::BranchId;
async fn check_anchor(d: &Path, s: &str) -> Result<(u64, String)> {
    let p: Value = serde_json::from_slice(&fs::read(d.join(format!("client/{s}-scan.json")))?)?;
    Ok((
        p["anchorHeight"]
            .as_u64()
            .ok_or_else(|| anyhow!("missing height"))?,
        p["blockHash"]
            .as_str()
            .ok_or_else(|| anyhow!("missing hash"))?
            .to_owned(),
    ))
}
fn put(path: &Path, v: &Value) -> Result<()> {
    if path.exists() {
        ensure!(
            serde_json::from_slice::<Value>(&fs::read(path)?)? == *v,
            "saved service packet changed"
        );
        Ok(())
    } else {
        save(path, v)
    }
}
pub(super) async fn run(r: &Request) -> Result<Value> {
    let id = r
        .session
        .as_deref()
        .ok_or_else(|| anyhow!("session required"))?;
    let s = r
        .scenario
        .as_deref()
        .ok_or_else(|| anyhow!("scenario required"))?;
    let name = r
        .source
        .as_deref()
        .ok_or_else(|| anyhow!("service name required"))?;
    ensure!(
        ["default", "release", "recovery"].contains(&s)
            && name.len() <= 48
            && !name.is_empty()
            && name
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-'),
        "invalid service identity"
    );
    audit_client_session(id)?;
    let d = session_dir(id)?;
    let home = PathBuf::from(".local/private-loans").join(name);
    let identity: Value = serde_json::from_slice(&fs::read(home.join("identity.json"))?)?;
    ensure!(
        identity["session"] == id
            && identity["scenario"] == s
            && identity["mode"] == "testnet-loan",
        "service loan mismatch"
    );
    let default = r.action == "service-freeze";
    let purpose = if default { "default" } else { "return" };
    let j: Value = serde_json::from_slice(&fs::read(home.join(format!("{purpose}-job.json")))?)?;
    let job = j["job"]
        .as_str()
        .ok_or_else(|| anyhow!("missing service job"))?;
    ensure!(
        job.len() == 32 && job.bytes().all(|b| b.is_ascii_hexdigit()),
        "invalid service job"
    );
    let raw = fs::read(home.join(format!("client/finished-{job}.bin")))?;
    let tx = Transaction::read(&raw[..], BranchId::Nu7)?;
    let draft: lock::LiveDraft = serde_json::from_slice(&fs::read(d.join(format!(
        "client/{s}-{}-draft.json",
        if default { "default" } else { "release" }
    )))?)?;
    let public: Value = serde_json::from_slice(&fs::read(d.join(format!("public/{s}.json")))?)?;
    let role_job: Value =
        serde_json::from_slice(&fs::read(home.join(format!("client/jobs/{job}.json")))?)?;
    ensure!(
        role_job["digest"] == draft.digest && role_job["pczt"] == draft.redacted_pczt,
        "service proposal changed"
    );
    let frozen: FrozenDefault = serde_json::from_value(role_job["frozen"].clone())?;
    let (height, hash) = if default {
        check_anchor(&d, s).await?
    } else {
        let f: Value = serde_json::from_slice(&fs::read(
            d.join(format!("client/{s}-signed-default.json")),
        )?)?;
        (
            f["anchorHeight"]
                .as_u64()
                .ok_or_else(|| anyhow!("missing frozen height"))?,
            f["anchorHash"]
                .as_str()
                .ok_or_else(|| anyhow!("missing frozen hash"))?
                .to_owned(),
        )
    };
    let root = Option::<orchard::Anchor>::from(orchard::Anchor::from_bytes(
        hex::decode(&draft.anchor)?
            .try_into()
            .map_err(|_| anyhow!("invalid service root"))?,
    ))
    .ok_or_else(|| anyhow!("invalid root"))?;
    let mut rpc = connect().await?;
    recovery::anchor(&mut rpc, height, &json!(hash), &root).await?;
    let tip = rpc
        .get_latest_block(ChainSpec {})
        .await?
        .into_inner()
        .height;
    if default {
        ensure!(
            tip + 30 < u64::from(frozen.release_cutoff),
            "service default window closed"
        );
        let group = PublicKeyPackage::deserialize(&hex::decode(
            public["group"]
                .as_str()
                .ok_or_else(|| anyhow!("missing group"))?,
        )?)?;
        let session: Session = serde_json::from_slice(&fs::read(d.join("session.json"))?)?;
        let lender = zcash_transparent::address::TransparentAddress::decode(
            &TEST_NETWORK,
            &session.lender_transparent_address,
        )?;
        lock::verify_recovery_default(
            &tx,
            &frozen,
            &group,
            &lender,
            &read_fvk(&d, &format!("{s}-escrow"))?,
            &read_fvk(&d, "funding")?,
            session.minimum_zats,
        )?;
        for role in ["client", "cosigner", "lender"] {
            put(
                &d.join(format!("{role}/{s}-decision.json")),
                &json!({"session":id,"scenario":s,"kind":"frozen-common-ceiling-default","nullifier":frozen.nullifier,"digest":frozen.digest}),
            )?;
        }
        // Compatibility mirror contains public decisions only; real nonce/key state is role-local.
        for role in ["cosigner", "lender"] {
            let journal = SigningJournal::open(&d.join(format!("{s}-signing/{role}")))?;
            match journal.frozen(&frozen.custody_key) {
                Ok(old) => ensure!(old == frozen, "changed service mirror"),
                Err(_) => journal.reserve_default(&frozen)?,
            }
        }
        put(
            &d.join(format!("client/{s}-signed-default.json")),
            &json!({"version":1,"session":id,"scenario":s,"network":"zcash-testnet","txid":tx.txid().to_string(),"rawTransaction":hex::encode(&raw),"frozen":frozen,"anchorHeight":height,"anchorHash":hash,"root":draft.anchor}),
        )?;
        let report = json!({"session":id,"scenario":s,"state":"live-default-frozen-not-borrowed","defaultTxid":tx.txid().to_string(),"defaultDigest":frozen.digest,"anchorHeight":height,"anchorHash":hash,"root":draft.anchor,"custodyKey":frozen.custody_key,"nullifier":frozen.nullifier,"lenderOutpointHash":frozen.lender_outpoint,"maturityHeight":frozen.maturity,"releaseExpiryHeight":frozen.release_cutoff,"commonMinimumVerified":true,"roleLocalSignatures":true,"independentOperators":false,"broadcastEnabled":false,"valuesPrinted":false});
        put(&d.join(format!("public/{s}-frozen-default.json")), &report)?;
        return Ok(report);
    }
    lock::verify_client_transaction(&tx)?;
    lock::verify_shielded_digest(&tx, &draft.digest)?;
    lock::verify_release_destination(
        &draft,
        &read_fvk(&d, "funding")?,
        session_policy(&d)?.collateral_zats(),
    )?;
    let binding: Value =
        serde_json::from_slice(&fs::read(d.join(format!("public/{s}-loan-binding.json")))?)?;
    ensure!(
        binding["settlementTx"]
            .as_str()
            .is_some_and(|v| v.len() == 66)
            && binding["custodyKey"] == format!("0x{}", frozen.custody_key),
        "missing repaid binding"
    );
    let envelope = json!({"version":1,"session":id,"scenario":s,"kind":"settled-release","network":"zcash-testnet","txid":tx.txid().to_string(),"rawTransaction":hex::encode(&raw),"expiryHeight":u32::from(tx.expiry_height()),"anchorHeight":height,"anchorHash":hash,"settlementTx":binding["settlementTx"]});
    put(
        &d.join(format!("client/{s}-settled-release.json")),
        &envelope,
    )?;
    if r.action == "service-send-return" {
        ensure!(
            std::env::args().any(|v| v == "--send-isolated-test"),
            "explicit service broadcast required"
        );
        if let Some(h) = recovery::known(&mut rpc, &tx, &raw).await? {
            return Ok(
                json!({"state":"service-return-already-observed","txid":tx.txid().to_string(),"height":h,"broadcastEnabled":true,"publicDepositsEnabled":false}),
            );
        }
        ensure!(
            tip + 20 < u64::from(u32::from(tx.expiry_height())),
            "service release window closed"
        );
        let intent = d.join(format!("client/{s}-service-return-send-intent.json"));
        ensure!(
            !intent.exists(),
            "service send outcome unknown; preserve exact packet"
        );
        save(
            &intent,
            &json!({"txid":tx.txid().to_string(),"packetHash":hex::encode(Sha256::digest(&raw))}),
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
            "service return rejected; preserve intent"
        );
    }
    Ok(
        json!({"state":if r.action=="service-send-return"{"service-return-broadcast"}else{"service-return-imported"},"txid":tx.txid().to_string(),"broadcastEnabled":r.action=="service-send-return","publicDepositsEnabled":false,"valuesPrinted":false}),
    )
}
