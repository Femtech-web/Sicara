//! Moves a participant's own ordinary funds to an address they choose: a lender's claim
//! receipt, a borrower's returned funds, or a bounded transfer between test wallets.
//! It reads and writes only the directory it is given. The same saved transaction is
//! rechecked on retry, and an unknown outcome is never resent.
use super::*;
use crate::live_transfer::{scanned_note, spend_notes};

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Payment {
    to: String,
    amount_zats: u64,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Input {
    action: String,
    birthday: u32,
    #[serde(default)]
    to: Option<String>,
    #[serde(default)]
    amount_zats: Option<u64>,
    /// More destinations in the same transaction: a wallet cannot see its own unconfirmed
    /// spend, so separate transfers in a row would try to spend one note twice.
    #[serde(default)]
    also: Vec<Payment>,
    #[serde(default)]
    spending_key: Option<String>,
    #[serde(default)]
    lender_seed: Option<String>,
    #[serde(default)]
    lender_context: Option<String>,
}
fn key(i: &Input) -> Result<orchard::keys::SpendingKey> {
    if let Some(value) = &i.spending_key {
        let raw: [u8; 32] = hex::decode(value)?
            .try_into()
            .map_err(|_| anyhow!("invalid spending key"))?;
        return Option::from(orchard::keys::SpendingKey::from_bytes(raw))
            .ok_or_else(|| anyhow!("invalid spending key"));
    }
    let mut seed = hex::decode(
        i.lender_seed
            .as_deref()
            .ok_or_else(|| anyhow!("missing wallet key"))?,
    )?;
    let key = crate::companion_keys::lender_receiver(
        &seed,
        i.lender_context
            .as_deref()
            .ok_or_else(|| anyhow!("missing lender context"))?,
    );
    seed.fill(0);
    key
}
fn raw_tx(packet: &Value) -> Result<(Vec<u8>, zcash_primitives::transaction::Transaction)> {
    let raw = hex::decode(
        packet["rawTransaction"]
            .as_str()
            .ok_or_else(|| anyhow!("missing saved transaction"))?,
    )?;
    let tx = zcash_primitives::transaction::Transaction::read(
        &raw[..],
        zcash_protocol::consensus::BranchId::Nu7,
    )?;
    Ok((raw, tx))
}
/// ZIP-317: one action per input or output, never fewer than two.
fn fee(inputs: usize, outputs: usize) -> u64 {
    5_000 * inputs.max(outputs).max(2) as u64
}
fn select(values: &[u64], amount: u64, payments: usize) -> Result<(Vec<usize>, u64, u64)> {
    let mut order: Vec<usize> = (0..values.len()).collect();
    order.sort_by_key(|i| std::cmp::Reverse(values[*i]));
    let (mut chosen, mut total) = (Vec::new(), 0u64);
    for index in order.into_iter().take(3) {
        chosen.push(index);
        total += values[index];
        let exact = amount + fee(chosen.len(), payments);
        if total == exact {
            return Ok((chosen, exact - amount, 0));
        }
        let with_change = amount + fee(chosen.len(), payments + 1);
        if total > with_change {
            return Ok((chosen, with_change - amount, total - with_change));
        }
    }
    Err(anyhow!("insufficient spendable balance"))
}
async fn balance(i: &Input) -> Result<Value> {
    let fvk = FullViewingKey::from(&key(i)?);
    let found = scan_chain(&fvk, i.birthday)
        .await?
        .ok_or_else(|| anyhow!("scan window not ready"))?;
    let spendable: u64 = found
        .notes
        .iter()
        .filter(|n| n["spent"] == false)
        .filter_map(|n| n["value"].as_str()?.parse::<u64>().ok())
        .sum();
    Ok(
        json!({"state":"wallet-balance","address":address(&fvk)?,"spendableZats":spendable.to_string(),"broadcastEnabled":false}),
    )
}
async fn send(i: &Input, dir: &Path) -> Result<Value> {
    ensure!(
        std::env::args().any(|v| v == "--send-isolated-test"),
        "explicit send flag required"
    );
    let path = dir.join("sweep.json");
    let sk = key(i)?;
    let to =
        i.to.as_deref()
            .ok_or_else(|| anyhow!("destination required"))?;
    let amount = i.amount_zats.ok_or_else(|| anyhow!("amount required"))?;
    let mut rpc = connect().await?;
    if !path.exists() {
        let receiver = |to: &str| {
            UnifiedAddress::decode(&TEST_NETWORK, to)
                .map_err(|_| anyhow!("testnet unified address required"))?
                .orchard()
                .copied()
                .ok_or_else(|| anyhow!("destination has no shielded receiver"))
        };
        let mut outputs = vec![(receiver(to)?, amount)];
        for p in &i.also {
            outputs.push((receiver(&p.to)?, p.amount_zats));
        }
        let total: u64 = outputs.iter().map(|(_, v)| *v).sum();
        let fvk = FullViewingKey::from(&sk);
        let found = scan_chain(&fvk, i.birthday)
            .await?
            .ok_or_else(|| anyhow!("scan window not ready"))?;
        let unspent: Vec<_> = found.notes.iter().filter(|n| n["spent"] == false).collect();
        let values = unspent
            .iter()
            .map(|n| {
                Ok(n["value"]
                    .as_str()
                    .ok_or_else(|| anyhow!("bad note"))?
                    .parse::<u64>()?)
            })
            .collect::<Result<Vec<_>>>()?;
        let (chosen, paid_fee, change) = select(&values, total, outputs.len())?;
        let root = Option::<orchard::Anchor>::from(orchard::Anchor::from_bytes(found.root))
            .ok_or_else(|| anyhow!("invalid root"))?;
        let inputs = chosen
            .iter()
            .map(|index| scanned_note(unspent[*index], &fvk, root))
            .collect::<Result<Vec<_>>>()?;
        if change > 0 {
            outputs.push((fvk.address_at(0u32, Scope::External), change));
        }
        let tx = spend_notes(
            &sk,
            inputs,
            root,
            &outputs,
            None,
            u32::try_from(found.tip)?,
            paid_fee,
        )?;
        let mut raw = Vec::new();
        tx.write(&mut raw)?;
        save(
            &path,
            &json!({"version":1,"to":to,"amountZats":amount.to_string(),"feeZats":paid_fee.to_string(),"txid":tx.txid().to_string(),"rawTransaction":hex::encode(&raw)}),
        )?;
    }
    let packet: Value = serde_json::from_slice(&fs::read(&path)?)?;
    ensure!(
        packet["to"] == to && packet["amountZats"].as_str() == Some(amount.to_string().as_str()),
        "a different transfer is already saved here"
    );
    let (raw, tx) = raw_tx(&packet)?;
    let intent = dir.join("sweep-intent.json");
    let status = recovery::known(&mut rpc, &tx, &raw).await?;
    if status.is_none() {
        ensure!(
            !intent.exists(),
            "send outcome unknown; reconcile this exact transaction"
        );
        save(&intent, &json!({"version":1,"txid":tx.txid().to_string()}))?;
        let sent = rpc
            .send_transaction(zcash_client_backend::proto::service::RawTransaction {
                data: raw.clone(),
                height: 0,
            })
            .await?
            .into_inner();
        ensure!(sent.error_code == 0, "transfer rejected; preserve intent");
    }
    Ok(
        json!({"state":"wallet-sweep-sent","txid":tx.txid().to_string(),"feeZats":packet["feeZats"],"alreadyKnown":status.is_some(),"broadcastEnabled":true,"publicDepositsEnabled":false}),
    )
}
async fn confirm(dir: &Path) -> Result<Value> {
    let packet: Value = serde_json::from_slice(&fs::read(dir.join("sweep.json"))?)?;
    let (raw, tx) = raw_tx(&packet)?;
    let mut rpc = connect().await?;
    let height = recovery::known(&mut rpc, &tx, &raw)
        .await?
        .filter(|h| *h > 0);
    let tip = rpc
        .get_latest_block(ChainSpec {})
        .await?
        .into_inner()
        .height;
    Ok(
        json!({"state":"wallet-sweep-status","txid":tx.txid().to_string(),"confirmations":height.map_or(0, |h| tip.saturating_sub(h) + 1),"broadcastEnabled":false}),
    )
}
pub(super) fn command() -> Result<()> {
    let dir = PathBuf::from(
        std::env::args()
            .nth(2)
            .ok_or_else(|| anyhow!("sweep directory required"))?,
    );
    let mut bytes = Vec::new();
    std::io::stdin().take(8_193).read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= 8_192, "oversized sweep request");
    let input: Input = serde_json::from_slice(&bytes)?;
    bytes.fill(0);
    let result = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(async {
            // Each action rescans from the wallet's birthday, up to the 100,000-block window.
            tokio::time::timeout(Duration::from_secs(900), async {
                match input.action.as_str() {
                    "balance" => balance(&input).await,
                    "send" => send(&input, &dir).await,
                    "confirm" => confirm(&dir).await,
                    _ => Err(anyhow!("unknown sweep action")),
                }
            })
            .await
            .map_err(|_| anyhow!("sweep timed out"))?
        })?;
    println!("{result}");
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::{fee, select};
    #[test]
    fn selection_pays_the_exact_fee_and_refuses_to_overspend() {
        assert_eq!(
            select(&[100_000], 30_000, 3).unwrap(),
            (vec![0], 20_000, 50_000)
        );
        assert_eq!(
            select(&[50_000], 30_000, 1).unwrap(),
            (vec![0], 10_000, 10_000)
        );
        assert_eq!(select(&[40_000], 30_000, 1).unwrap(), (vec![0], 10_000, 0));
        assert_eq!(
            select(&[20_000, 25_000], 30_000, 1).unwrap(),
            (vec![1, 0], 10_000, 5_000)
        );
        assert!(select(&[10_000, 10_000, 10_000, 40_000], 100_000, 1).is_err());
        assert!(
            select(&[39_999], 30_000, 1).is_err(),
            "no change note below the fee"
        );
        assert_eq!(fee(3, 2), 15_000);
    }
}
