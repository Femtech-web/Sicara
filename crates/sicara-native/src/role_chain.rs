//! Pinned historical anchor admission. No wallet, key or transaction broadcast.
use anyhow::{Result, bail, ensure};
use serde::Deserialize;
use std::{
    io::Read,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tonic::transport::{ClientTlsConfig, Endpoint};
use zcash_client_backend::proto::service::{
    BlockId, ChainSpec, Empty, compact_tx_streamer_client::CompactTxStreamerClient,
};
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    height: u64,
    block_hash: String,
    root: String,
    expiry: u64,
    #[serde(default)]
    utxo: Option<Utxo>,
    #[serde(default)]
    escrow: Option<Escrow>,
}
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Escrow {
    txid: String,
    fvk: String,
    nullifier: String,
    maturity: u64,
    minimum: u64,
}
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Utxo {
    address: String,
    txid: String,
    index: u32,
    script: String,
    birthday: u64,
}
fn check(r: &Request, tip: u64) -> Result<()> {
    ensure!(
        r.height > 0 && r.height.checked_add(9).is_some_and(|h| h <= tip),
        "anchor lacks confirmations"
    );
    ensure!(
        r.expiry == 0 || tip.checked_add(20).is_some_and(|h| h < r.expiry),
        "release window closed"
    );
    for s in [&r.block_hash, &r.root] {
        ensure!(
            s.len() == 64 && hex::decode(s)?.len() == 32,
            "invalid anchor encoding"
        );
    }
    Ok(())
}
#[derive(Clone)]
struct Observation {
    height: u64,
    block_hash: String,
    root: String,
    tip: u64,
    observed_at: u64,
}
enum Outcome {
    Verified {
        source: &'static str,
        operator: &'static str,
        observation: Observation,
    },
    Unavailable(&'static str),
    Invalid,
}
#[derive(Debug)]
struct UnavailableSource;
impl std::fmt::Display for UnavailableSource {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "source is unavailable or behind")
    }
}
impl std::error::Error for UnavailableSource {}
fn now_ms() -> Result<u64> {
    Ok(u64::try_from(
        SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis(),
    )?)
}
async fn observe(server: &'static str, r: &Request, strict: bool) -> Result<Observation> {
    let channel = Endpoint::from_static(server)
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(15))
        .tls_config(ClientTlsConfig::new().with_webpki_roots())?
        .connect()
        .await?;
    let mut c = CompactTxStreamerClient::new(channel);
    let info = c.get_lightd_info(Empty {}).await?.into_inner();
    ensure!(info.chain_name == "test", "wrong anchor network");
    if strict
        && (info.block_height < 10 || info.estimated_height.saturating_sub(info.block_height) >= 10)
    {
        return Err(UnavailableSource.into());
    }
    let tip = c.get_latest_block(ChainSpec {}).await?.into_inner().height;
    if r.height.checked_add(9).is_none_or(|h| h > tip) {
        return Err(UnavailableSource.into());
    }
    check(r, tip)?;
    for _ in 0..2 {
        let tree = c
            .get_tree_state(BlockId {
                height: r.height,
                hash: vec![],
            })
            .await?
            .into_inner();
        if tree.ironwood_tree.is_empty() {
            return Err(UnavailableSource.into());
        }
        ensure!(
            tree.network == "test"
                && tree.height == r.height
                && tree.hash.eq_ignore_ascii_case(&r.block_hash)
                && hex::encode(tree.ironwood_tree()?.root().to_bytes()) == r.root,
            "historical anchor changed"
        );
    }
    if let Some(u) = &r.utxo {
        ensure!(
            u.birthday > 0 && u.birthday <= r.height && u.txid.len() == 64,
            "invalid UTXO policy"
        );
        let mut expected = hex::decode(&u.txid)?;
        expected.reverse();
        let found = c
            .get_address_utxos(zcash_client_backend::proto::service::GetAddressUtxosArg {
                addresses: vec![u.address.clone()],
                start_height: u.birthday,
                max_entries: 100,
            })
            .await?
            .into_inner()
            .address_utxos;
        let matches: Vec<_> = found
            .iter()
            .filter(|v| v.txid == expected && v.index == u.index as i32)
            .collect();
        ensure!(
            matches.len() == 1
                && matches[0].value_zat == 10000
                && matches[0].height > 0
                && matches[0].height.checked_add(9).is_some_and(|h| h <= tip)
                && hex::encode(&matches[0].script) == u.script,
            "dedicated lender UTXO unavailable"
        );
    }
    if let Some(e) = &r.escrow {
        use orchard::keys::{FullViewingKey, Scope};
        use zcash_primitives::transaction::Transaction;
        use zcash_protocol::consensus::BranchId;
        ensure!(
            r.utxo.is_none()
                && e.txid.len() == 64
                && e.nullifier.len() == 64
                && e.maturity > 0
                && e.minimum > 0,
            "invalid escrow policy"
        );
        let fvk = FullViewingKey::from_bytes(
            &hex::decode(&e.fvk)?
                .try_into()
                .map_err(|_| anyhow::anyhow!("bad escrow key"))?,
        )
        .ok_or_else(|| anyhow::anyhow!("bad escrow key"))?;
        let mut id = hex::decode(&e.txid)?;
        id.reverse();
        let found = c
            .get_transaction(zcash_client_backend::proto::service::TxFilter {
                block: None,
                index: 0,
                hash: id,
            })
            .await?
            .into_inner();
        ensure!(
            found.height >= e.maturity && found.height <= r.height,
            "escrow transition unconfirmed or early"
        );
        let tx = Transaction::read(&found.data[..], BranchId::Nu7)?;
        ensure!(
            tx.txid().to_string() == e.txid && u64::from(tx.lock_time()) == e.maturity,
            "escrow transition changed"
        );
        let b = tx
            .ironwood_bundle()
            .ok_or_else(|| anyhow::anyhow!("escrow bundle missing"))?;
        let received = b.decrypt_outputs_with_keys(&[fvk.to_ivk(Scope::External)]);
        ensure!(
            received.len() == 1
                && received[0].2.value().inner() == e.minimum
                && hex::encode(received[0].2.nullifier(&fvk).to_bytes()) == e.nullifier,
            "escrow note binding changed"
        );
        ensure!(
            tip >= found.height && tip - found.height < 10000,
            "escrow observation window exceeded"
        );
        let initial = c
            .get_tree_state(BlockId {
                height: found.height - 1,
                hash: vec![],
            })
            .await?
            .into_inner();
        let mut previous = hex::decode(&initial.hash)?;
        previous.reverse();
        let mut next = found.height;
        let mut transition_seen = false;
        let mut tx_hash = hex::decode(&e.txid)?;
        tx_hash.reverse();
        let nf = hex::decode(&e.nullifier)?;
        while next <= tip {
            let end = (next + 999).min(tip);
            let mut stream = c
                .get_block_range(zcash_client_backend::proto::service::BlockRange {
                    start: Some(BlockId {
                        height: next,
                        hash: vec![],
                    }),
                    end: Some(BlockId {
                        height: end,
                        hash: vec![],
                    }),
                    pool_types: vec![],
                })
                .await?
                .into_inner();
            while let Some(block) = stream.message().await? {
                ensure!(
                    block.height == next && block.prev_hash == previous && block.hash.len() == 32,
                    "escrow observation discontinuity"
                );
                previous = block.hash;
                next += 1;
                for compact in block.vtx {
                    if compact.txid == tx_hash && block.height == found.height {
                        transition_seen = true;
                    }
                    for action in compact.ironwood_actions {
                        ensure!(action.nullifier != nf, "escrow already spent");
                    }
                }
            }
            ensure!(next == end + 1, "incomplete escrow observation");
        }
        let last = c
            .get_tree_state(BlockId {
                height: tip,
                hash: vec![],
            })
            .await?
            .into_inner();
        previous.reverse();
        ensure!(
            transition_seen
                && last.hash.eq_ignore_ascii_case(&hex::encode(previous))
                && (c
                    .get_tree_state(BlockId {
                        height: initial.height,
                        hash: vec![]
                    })
                    .await?
                    .into_inner())
                .hash
                    == initial.hash,
            "escrow chain reorganized"
        );
        // The shared co-signer's durable outcome journal prevents contradictory
        // spends. This check binds that decision to the real confirmed escrow note.
    }
    let final_tip = c.get_latest_block(ChainSpec {}).await?.into_inner().height;
    check(r, final_tip)?;
    ensure!(
        r.escrow.is_none() || final_tip == tip,
        "escrow tip changed; observe again before signing"
    );

    // Re-read the exact historical anchor after every UTXO/escrow observation.
    let again = c
        .get_tree_state(BlockId {
            height: r.height,
            hash: vec![],
        })
        .await?
        .into_inner();
    ensure!(
        again.network == "test"
            && again.height == r.height
            && again.hash.eq_ignore_ascii_case(&r.block_hash)
            && hex::encode(again.ironwood_tree()?.root().to_bytes()) == r.root,
        "anchor reorganized during observation"
    );
    Ok(Observation {
        height: r.height,
        block_hash: r.block_hash.clone(),
        root: r.root.clone(),
        tip: final_tip,
        observed_at: now_ms()?,
    })
}
fn aggregate(
    r: &Request,
    outcomes: Vec<Outcome>,
    trusted_test: bool,
    now: u64,
) -> Result<serde_json::Value> {
    let mut sources = Vec::new();
    let mut unavailable = Vec::new();
    let mut observations = Vec::new();
    let mut operators = std::collections::BTreeSet::new();
    for result in outcomes {
        match result {
            Outcome::Invalid => bail!("pinned source contradicted the verification request"),
            Outcome::Unavailable(source) => unavailable.push(source),
            Outcome::Verified {
                source,
                operator,
                observation,
            } => {
                ensure!(
                    observation.height == r.height
                        && observation.block_hash == r.block_hash
                        && observation.root == r.root,
                    "source binding changed"
                );
                ensure!(
                    observation.observed_at <= now && now - observation.observed_at <= 30000,
                    "source observation stale"
                );
                check(r, observation.tip)?;
                if sources
                    .iter()
                    .any(|v: &serde_json::Value| v["source"] == source)
                {
                    bail!("duplicate source observation");
                }
                sources.push(serde_json::json!({"source":source,"operator":operator}));
                operators.insert(operator);
                observations.push(observation);
            }
        }
    }
    let kind = if trusted_test {
        if std::env::args().any(|a| a == "--mined-anchor-route") {
            "mined-anchor-second-operator"
        } else {
            "trusted-single-server-test-only"
        }
    } else {
        "cross-checked-trusted-rpc"
    };
    if operators.len() < if trusted_test { 1 } else { 2 } {
        return Ok(
            serde_json::json!({"state":"verification-unavailable","kind":kind,"network":"zcash-testnet","sources":sources,"unavailable":unavailable,"independentSources":operators.len(),"observedAt":now,"broadcastEnabled":false,"canonicalConsensusProven":false}),
        );
    }
    let low = observations
        .iter()
        .map(|o| o.tip)
        .min()
        .ok_or_else(|| anyhow::anyhow!("no observations"))?;
    let high = observations.iter().map(|o| o.tip).max().unwrap_or(low);
    ensure!(high - low <= 10, "pinned source tips disagree");
    let observed = observations
        .iter()
        .map(|o| o.observed_at)
        .min()
        .ok_or_else(|| anyhow::anyhow!("no timestamps"))?;
    Ok(
        serde_json::json!({"state":"verified","kind":kind,"network":"zcash-testnet","height":r.height,"blockHash":r.block_hash,"root":r.root,"tipHeight":low,"observedAt":observed,"broadcastEnabled":false,"utxoVerified":r.utxo.is_some(),"escrowVerified":r.escrow.is_some(),"sources":sources,"unavailable":unavailable,"independentSources":operators.len(),"canonicalConsensusProven":false}),
    )
}
pub(crate) fn command() -> Result<()> {
    // The mined-anchor route reads one source here; each signer's own second-operator
    // check supplies the other, so this observation alone is never sufficient.
    let trusted_test =
        std::env::args().any(|a| a == "--trusted-test-source" || a == "--mined-anchor-route");
    let mut bytes = Vec::new();
    std::io::stdin().take(2049).read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= 2048, "oversized anchor request");
    let r: Request = serde_json::from_slice(&bytes)?;
    let result = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(async {
            let mut tasks = tokio::task::JoinSet::new();
            for (source, operator, _) in super::chain_snapshot::SERVERS {
                if trusted_test && source != "https://testnet.zec.rocks:443" {
                    continue;
                }
                let request = r.clone();
                tasks.spawn(async move {
                    match tokio::time::timeout(
                        Duration::from_secs(if trusted_test { 55 } else { 35 }),
                        observe(source, &request, !trusted_test),
                    )
                    .await
                    {
                        Ok(Ok(observation)) => Outcome::Verified {
                            source,
                            operator,
                            observation,
                        },
                        Ok(Err(e))
                            if e.is::<tonic::Status>()
                                || e.is::<tonic::transport::Error>()
                                || e.is::<UnavailableSource>() =>
                        {
                            Outcome::Unavailable(source)
                        }
                        Err(_) => Outcome::Unavailable(source),
                        Ok(Err(_)) => Outcome::Invalid,
                    }
                });
            }
            let mut outcomes = Vec::new();
            while let Some(result) = tasks.join_next().await {
                outcomes.push(result?);
            }
            aggregate(&r, outcomes, trusted_test, now_ms()?)
        })?;
    println!("{}", result);
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    fn request() -> Request {
        Request {
            height: 100,
            block_hash: "11".repeat(32),
            root: "22".repeat(32),
            expiry: 200,
            utxo: None,
            escrow: None,
        }
    }
    fn source(source: &'static str, operator: &'static str, tip: u64, at: u64) -> Outcome {
        let r = request();
        Outcome::Verified {
            source,
            operator,
            observation: Observation {
                height: r.height,
                block_hash: r.block_hash,
                root: r.root,
                tip,
                observed_at: at,
            },
        }
    }
    #[test]
    fn source_failover_preserves_quorum_and_rejects_conflict_staleness_and_same_operator()
    -> Result<()> {
        let r = request();
        let now = 100000;
        let healthy = aggregate(
            &r,
            vec![
                source("a", "first", 150, now),
                Outcome::Unavailable("down"),
                source("b", "second", 151, now),
            ],
            false,
            now,
        )?;
        assert_eq!(healthy["state"], "verified");
        assert_eq!(healthy["independentSources"], 2);
        for outcomes in [
            vec![source("a", "first", 150, now)],
            vec![
                source("a", "first", 150, now),
                source("b", "first", 150, now),
            ],
        ] {
            assert_eq!(
                aggregate(&r, outcomes, false, now)?["state"],
                "verification-unavailable"
            );
        }
        assert!(
            aggregate(
                &r,
                vec![
                    source("a", "first", 150, now),
                    source("b", "second", 150, now),
                    Outcome::Invalid
                ],
                false,
                now
            )
            .is_err()
        );
        assert!(
            aggregate(
                &r,
                vec![
                    source("a", "first", 150, now),
                    source("b", "second", 161, now)
                ],
                false,
                now
            )
            .is_err()
        );
        assert!(
            aggregate(
                &r,
                vec![
                    source("a", "first", 150, now - 30001),
                    source("b", "second", 150, now)
                ],
                false,
                now
            )
            .is_err()
        );
        assert!(
            aggregate(
                &r,
                vec![
                    source("a", "first", 150, now + 1),
                    source("b", "second", 150, now)
                ],
                false,
                now
            )
            .is_err()
        );
        assert!(
            aggregate(
                &r,
                vec![
                    source("a", "first", 150, now),
                    source("a", "second", 150, now)
                ],
                false,
                now
            )
            .is_err()
        );
        let mut changed = r.clone();
        changed.root = "33".repeat(32);
        assert!(
            aggregate(
                &changed,
                vec![
                    source("a", "first", 150, now),
                    source("b", "second", 150, now)
                ],
                false,
                now
            )
            .is_err()
        );
        assert_eq!(
            aggregate(&r, vec![source("a", "first", 150, now)], true, now)?["kind"],
            "trusted-single-server-test-only"
        );
        Ok(())
    }
    #[test]
    fn old_confirmed_anchors_are_admitted_but_unsafe_windows_are_not() {
        let mut r = Request {
            height: 100,
            block_hash: "11".repeat(32),
            root: "22".repeat(32),
            expiry: 200,
            utxo: None,
            escrow: None,
        };
        assert!(check(&r, 150).is_ok());
        assert!(check(&r, 108).is_err());
        assert!(check(&r, 180).is_err());
        r.expiry = 0;
        assert!(check(&r, 1000).is_ok());
        r.root = "bad".into();
        assert!(check(&r, 1000).is_err());
    }
}
