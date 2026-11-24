//! Reads a raw block and reports only what can be checked locally: its hash, whether the
//! transactions match the header's merkle root, and the Ironwood anchors of spend-enabled
//! bundles. Consensus rejects such a transaction unless its anchor was a real tree root, so
//! an anchor found here needs no server's word for it. Commitments and nullifiers let a
//! note's existence and unspent status be checked the same way. No wallet, keys or network.
use anyhow::{Result, ensure};
use sha2::{Digest, Sha256};
use std::io::Read;
use zcash_primitives::{block::BlockHeader, transaction::Transaction};
use zcash_protocol::consensus::BranchId;

fn compact_size(r: &mut impl Read) -> Result<u64> {
    let mut b = [0u8; 1];
    r.read_exact(&mut b)?;
    let bytes = match b[0] {
        n @ 0..=252 => return Ok(u64::from(n)),
        253 => 2,
        254 => 4,
        _ => 8,
    };
    let mut v = [0u8; 8];
    r.read_exact(&mut v[..bytes])?;
    Ok(u64::from_le_bytes(v))
}
fn pair(a: &[u8; 32], b: &[u8; 32]) -> [u8; 32] {
    let first = Sha256::new().chain_update(a).chain_update(b).finalize();
    Sha256::digest(first).into()
}
fn merkle_root(mut level: Vec<[u8; 32]>) -> [u8; 32] {
    while level.len() > 1 {
        if level.len() % 2 == 1 {
            level.push(level[level.len() - 1]);
        }
        level = level.chunks(2).map(|c| pair(&c[0], &c[1])).collect();
    }
    level[0]
}
pub fn inspect(raw: &[u8]) -> Result<serde_json::Value> {
    let mut reader = raw;
    let header = BlockHeader::read(&mut reader)?;
    let count = compact_size(&mut reader)?;
    ensure!(
        (1..=100_000).contains(&count),
        "implausible transaction count"
    );
    let (mut txids, mut anchors, mut commitments, mut nullifiers) =
        (Vec::new(), Vec::new(), Vec::new(), Vec::new());
    for _ in 0..count {
        let tx = Transaction::read(&mut reader, BranchId::Nu7)?;
        txids.push(*tx.txid().as_ref());
        if let Some(bundle) = tx.ironwood_bundle() {
            for action in bundle.actions() {
                commitments.push(hex::encode(action.cmx().to_bytes()));
                nullifiers.push(hex::encode(action.nullifier().to_bytes()));
            }
            if bundle.flags().spends_enabled() {
                anchors.push(hex::encode(bundle.anchor().to_bytes()));
            }
        }
    }
    ensure!(reader.is_empty(), "trailing block bytes");
    Ok(serde_json::json!({
        "hash": header.hash().to_string(),
        "previous": header.prev_block.to_string(),
        "merkleVerified": merkle_root(txids) == header.merkle_root,
        "transactions": count,
        "ironwoodCommitments": commitments,
        "ironwoodNullifiers": nullifiers,
        "ironwoodSpendAnchors": anchors,
    }))
}
pub fn command() -> Result<()> {
    let mut text = String::new();
    std::io::stdin()
        .take(16_000_000)
        .read_to_string(&mut text)?;
    println!("{}", inspect(&hex::decode(text.trim())?)?);
    Ok(())
}
