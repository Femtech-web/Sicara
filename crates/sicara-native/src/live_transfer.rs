//! Client-only ordinary-key transaction builder for the isolated funding wallet.
//! Never accepts a threshold custody key. Does not broadcast or open the old wallet.
use anyhow::{Result, anyhow, ensure};
use orchard::{
    Address, Anchor, Note,
    circuit::{OrchardCircuitVersion, VerifyingKey},
    keys::{FullViewingKey, SpendAuthorizingKey, SpendValidatingKey, SpendingKey},
    note::{NoteVersion, RandomSeed, Rho},
    tree::{MerkleHashOrchard, MerklePath},
    value::NoteValue,
};
use pczt::roles::{
    creator::Creator, io_finalizer::IoFinalizer, prover::Prover, signer::Signer,
    spend_finalizer::SpendFinalizer, tx_extractor::TransactionExtractor,
};
use rand::rngs::SysRng;
use rand_core::UnwrapErr;
use serde_json::Value;
use zcash_primitives::transaction::{
    Transaction,
    builder::{BuildConfig, Builder, BundlePadding, cached_orchard_proving_key},
    fees::zip317::FeeRule,
};
use zcash_protocol::{
    consensus::{BlockHeight, TEST_NETWORK},
    memo::MemoBytes,
    value::Zatoshis,
};

fn array<const N: usize>(value: &Value) -> Result<[u8; N]> {
    hex::decode(
        value
            .as_str()
            .ok_or_else(|| anyhow!("missing encoded bytes"))?,
    )?
    .try_into()
    .map_err(|_| anyhow!("invalid encoded length"))
}
/// Reconstruct only a scanned V3 Ironwood note, checking owner, commitment path and nullifier.
pub(super) fn scanned_note(
    n: &Value,
    fvk: &FullViewingKey,
    anchor: Anchor,
) -> Result<(Note, MerklePath)> {
    ensure!(n["spent"] == false, "note already spent");
    let recipient =
        Option::<Address>::from(Address::from_raw_address_bytes(&array(&n["recipient"])?))
            .ok_or_else(|| anyhow!("invalid recipient"))?;
    let rho = Option::<Rho>::from(Rho::from_bytes(&array(&n["rho"])?))
        .ok_or_else(|| anyhow!("invalid rho"))?;
    let seed = Option::<RandomSeed>::from(RandomSeed::from_bytes(array(&n["rseed"])?, &rho))
        .ok_or_else(|| anyhow!("invalid random seed"))?;
    let amount = n["value"]
        .as_str()
        .ok_or_else(|| anyhow!("missing note value"))?
        .parse::<u64>()?;
    let note = Option::<Note>::from(Note::from_parts(
        recipient,
        NoteValue::from_raw(amount),
        rho,
        seed,
        NoteVersion::V3,
    ))
    .ok_or_else(|| anyhow!("invalid note"))?;
    ensure!(
        note.nullifier(fvk).to_bytes() == array::<32>(&n["nullifier"])?,
        "nullifier mismatch"
    );
    ensure!(
        fvk.scope_for_address(&recipient).is_some(),
        "note is not owned by client"
    );
    let position = u32::try_from(
        n["position"]
            .as_u64()
            .ok_or_else(|| anyhow!("missing position"))?,
    )?;
    let nodes = n["path"]
        .as_array()
        .ok_or_else(|| anyhow!("missing witness"))?;
    ensure!(nodes.len() == 32, "wrong witness length");
    let mut path = Vec::new();
    for node in nodes {
        path.push(
            Option::<MerkleHashOrchard>::from(MerkleHashOrchard::from_bytes(&array(node)?))
                .ok_or_else(|| anyhow!("invalid witness node"))?,
        );
    }
    let path = MerklePath::from_parts(
        position,
        path.try_into().map_err(|_| anyhow!("wrong path length"))?,
    );
    ensure!(
        path.root(orchard::note::ExtractedNoteCommitment::from(
            note.commitment()
        )) == anchor,
        "witness is not under scanned root"
    );
    Ok((note, path))
}
/// A full shielded return pays the entire ordinary funding note less ZIP317 fee.
/// Target/expiry are live heights, never the offline lock fixture's fixed heights.
pub(super) fn return_note(
    sk: &SpendingKey,
    note: Note,
    path: MerklePath,
    anchor: Anchor,
    to: Address,
    tip: u32,
) -> Result<Transaction> {
    let amount = note
        .value()
        .inner()
        .checked_sub(10_000)
        .filter(|v| *v > 0)
        .ok_or_else(|| anyhow!("insufficient return fee reserve"))?;
    spend_note(sk, note, path, anchor, &[(to, amount)], None, tip, 10_000)
}

/// Prepares three threshold test deposits plus distinct timelock UTXOs and client
/// change. All destinations come from the audited local session. No broadcast.
pub(super) fn split_note(
    sk: &SpendingKey,
    note: Note,
    path: MerklePath,
    anchor: Anchor,
    receivers: [Address; 3],
    lender: &zcash_transparent::address::TransparentAddress,
    tip: u32,
) -> Result<Transaction> {
    // Four shielded outputs and three transparent outputs: seven ZIP317 actions.
    const FEE: u64 = 35_000;
    const COLLATERAL: u64 = 200_000;
    const DUST: u64 = 10_000;
    let change = note
        .value()
        .inner()
        .checked_sub(3 * COLLATERAL + 3 * DUST + FEE)
        .filter(|v| *v >= 10_000)
        .ok_or_else(|| anyhow!("insufficient isolated test budget"))?;
    let mut outputs: Vec<_> = receivers.into_iter().map(|to| (to, COLLATERAL)).collect();
    outputs.push((
        FullViewingKey::from(sk).address_at(0u32, orchard::keys::Scope::External),
        change,
    ));
    spend_note(
        sk,
        note,
        path,
        anchor,
        &outputs,
        Some((lender, &[DUST; 3])),
        tip,
        FEE,
    )
}

/// Reuse ONLY the ordinary, unpledged change from the original isolated split.
/// Fresh collateral and lender keys belong to a different audited session.
pub(super) fn single_default_note(
    sk: &SpendingKey,
    note: Note,
    path: MerklePath,
    anchor: Anchor,
    receiver: Address,
    lender: &zcash_transparent::address::TransparentAddress,
    tip: u32,
) -> Result<Transaction> {
    ensure!(
        note.value().inner() == 235_000,
        "only original ordinary funding change may fund retry"
    );
    let change = FullViewingKey::from(sk).address_at(0u32, orchard::keys::Scope::External);
    spend_note(
        sk,
        note,
        path,
        anchor,
        &[(receiver, 200_000), (change, 10_000)],
        Some((lender, &[10_000])),
        tip,
        15_000,
    )
}

/// Recycle two already-returned ordinary notes, never another custody note.
pub(super) fn recycled_default_notes(
    sk: &SpendingKey,
    inputs: Vec<(Note, MerklePath)>,
    anchor: Anchor,
    receiver: Address,
    lender: &zcash_transparent::address::TransparentAddress,
    tip: u32,
) -> Result<Transaction> {
    ensure!(
        inputs.len() == 2 && inputs.iter().map(|(n, _)| n.value().inner()).sum::<u64>() == 280_000,
        "unexpected completed-return budget"
    );
    let change = FullViewingKey::from(sk).address_at(0u32, orchard::keys::Scope::External);
    spend_notes(
        sk,
        inputs,
        anchor,
        &[(receiver, 200_000), (change, 55_000)],
        Some((lender, &[10_000])),
        tip,
        15_000,
    )
}

/// A bounded fresh test uses only two explicitly verified ordinary return notes.
pub(super) fn fresh_default_notes(
    sk: &SpendingKey,
    inputs: Vec<(Note, MerklePath)>,
    anchor: Anchor,
    receiver: Address,
    lender: &zcash_transparent::address::TransparentAddress,
    tip: u32,
) -> Result<Transaction> {
    let total = inputs.iter().map(|(n, _)| n.value().inner()).sum::<u64>();
    ensure!(
        (inputs.len() == 2 && [255000, 260000].contains(&total))
            || (inputs.len() == 3 && total == 265000),
        "fresh ordinary budget changed"
    );
    let change = FullViewingKey::from(sk).address_at(0u32, orchard::keys::Scope::External);
    spend_notes(
        sk,
        inputs,
        anchor,
        &[
            (receiver, 200000),
            (
                change,
                total - 210000 - if total == 265000 { 20000 } else { 15000 },
            ),
        ],
        Some((lender, &[10000])),
        tip,
        if total == 265000 { 20000 } else { 15000 },
    )
}

/// Fresh enrolled client: only its ordinary wallet funds the fixed test collateral.
/// Excess returns to that same wallet, and fees remain explicitly bounded.
#[allow(clippy::too_many_arguments)]
pub(super) fn enrolled_default_notes(
    sk: &SpendingKey,
    inputs: Vec<(Note, MerklePath)>,
    anchor: Anchor,
    receiver: Address,
    lender: &zcash_transparent::address::TransparentAddress,
    tip: u32,
    collateral: u64,
) -> Result<Transaction> {
    ensure!(
        (1..=3).contains(&inputs.len()),
        "one to three ordinary notes required"
    );
    let total = inputs.iter().try_fold(0u64, |v, (n, _)| {
        v.checked_add(n.value().inner())
            .ok_or_else(|| anyhow!("ordinary total overflow"))
    })?;
    let fee = if inputs.len() == 3 { 20000 } else { 15000 };
    ensure!(
        total >= collateral + 11000 + fee && total <= 100_000_000,
        "isolated enrolled funding budget"
    );
    let change = FullViewingKey::from(sk).address_at(0u32, orchard::keys::Scope::External);
    spend_notes(
        sk,
        inputs,
        anchor,
        &[
            (receiver, collateral),
            (change, total - collateral - 10000 - fee),
        ],
        Some((lender, &[10000])),
        tip,
        fee,
    )
}

/// Exactly the ordinary change, surplus and refund of a completed paid test.
pub(super) fn completed_paid_notes(
    sk: &SpendingKey,
    inputs: Vec<(Note, MerklePath)>,
    anchor: Anchor,
    receiver: Address,
    tip: u32,
) -> Result<Transaction> {
    ensure!(
        inputs.len() == 3
            && inputs
                .iter()
                .try_fold(0u64, |v, (n, _)| v.checked_add(n.value().inner()))
                .is_some_and(|total| total == 210000),
        "completed paid budget changed"
    );
    spend_notes(sk, inputs, anchor, &[(receiver, 195000)], None, tip, 15000)
}

/// Consolidate only the two verified ordinary notes of a completed unpaid test.
pub(super) fn recovered_client_notes(
    sk: &SpendingKey,
    inputs: Vec<(Note, MerklePath)>,
    anchor: Anchor,
    receiver: Address,
    tip: u32,
) -> Result<Transaction> {
    ensure!(
        inputs.len() == 2 && inputs.iter().map(|(n, _)| n.value().inner()).sum::<u64>() == 120000,
        "completed client return budget changed"
    );
    spend_notes(sk, inputs, anchor, &[(receiver, 110000)], None, tip, 10000)
}

#[expect(
    clippy::too_many_arguments,
    reason = "explicit client-only transaction inputs"
)]
fn spend_note(
    sk: &SpendingKey,
    note: Note,
    path: MerklePath,
    anchor: Anchor,
    outputs: &[(Address, u64)],
    transparent: Option<(&zcash_transparent::address::TransparentAddress, &[u64])>,
    tip: u32,
    fee: u64,
) -> Result<Transaction> {
    spend_notes(
        sk,
        vec![(note, path)],
        anchor,
        outputs,
        transparent,
        tip,
        fee,
    )
}

pub(super) fn spend_notes(
    sk: &SpendingKey,
    inputs: Vec<(Note, MerklePath)>,
    anchor: Anchor,
    outputs: &[(Address, u64)],
    transparent: Option<(&zcash_transparent::address::TransparentAddress, &[u64])>,
    tip: u32,
    fee: u64,
) -> Result<Transaction> {
    ensure!(
        !inputs.is_empty() && inputs.len() <= 3,
        "invalid ordinary funding input count"
    );
    let input_count = inputs.len();
    ensure!(
        outputs.iter().all(|(_, value)| *value > 0),
        "zero-valued destination"
    );
    let fvk = FullViewingKey::from(sk);
    let mut builder = Builder::new(
        TEST_NETWORK,
        BlockHeight::from_u32(
            tip.checked_add(1)
                .ok_or_else(|| anyhow!("height overflow"))?,
        ),
        BuildConfig::Standard {
            sapling_anchor: None,
            orchard_anchor: None,
            ironwood_anchor: Some(anchor),
            orchard_padding: BundlePadding::DEFAULT,
            ironwood_padding: BundlePadding::DEFAULT,
        },
    );
    for (note, path) in inputs {
        builder
            .add_ironwood_spend::<std::convert::Infallible>(fvk.clone(), note, path)
            .map_err(|e| anyhow!("return spend: {e}"))?;
    }
    for (to, amount) in outputs {
        builder
            .add_ironwood_output::<std::convert::Infallible>(
                None,
                *to,
                Zatoshis::from_u64(*amount)?,
                MemoBytes::empty(),
            )
            .map_err(|e| anyhow!("funding output: {e}"))?;
    }
    if let Some((to, amounts)) = transparent {
        for amount in amounts {
            builder
                .add_transparent_output(to, Zatoshis::from_u64(*amount)?)
                .map_err(|e| anyhow!("timelock input funding: {e}"))?;
        }
    }
    let mut parts = builder
        .build_for_pczt(UnwrapErr(SysRng), &FeeRule::standard())
        .map_err(|e| anyhow!("return proposal: {e}"))?
        .pczt_parts;
    parts.expiry_height = BlockHeight::from_u32(
        tip.checked_add(40)
            .ok_or_else(|| anyhow!("height overflow"))?,
    );
    let pczt = Creator::build_from_parts(parts).ok_or_else(|| anyhow!("return PCZT"))?;
    let pczt = IoFinalizer::new(pczt)
        .finalize_io(UnwrapErr(SysRng))
        .map_err(|e| anyhow!("return IO: {e:?}"))?;
    let pczt = Prover::new(pczt)
        .create_ironwood_proof(
            UnwrapErr(SysRng),
            cached_orchard_proving_key(OrchardCircuitVersion::PostNu6_3),
        )
        .map_err(|e| anyhow!("return proof: {e:?}"))?
        .finish();
    let ak = SpendValidatingKey::from(fvk);
    let mut indices = Vec::new();
    pczt::roles::low_level_signer::Signer::new(pczt.clone())
        .sign_ironwood_with::<pczt::roles::low_level_signer::OrchardParseError, _>(|_, b, _| {
            for (i, a) in b.actions().iter().enumerate() {
                if let Some(alpha) = a.spend().alpha()
                    && ak.randomize(alpha) == *a.spend().rk()
                    && a.spend().spend_auth_sig().is_none()
                {
                    indices.push(i);
                }
            }
            Ok(())
        })
        .map_err(|e| anyhow!("return inspection: {e:?}"))?;
    ensure!(
        indices.len() == input_count,
        "ordinary funding authorization count changed"
    );
    let mut signer = Signer::new(pczt).map_err(|e| anyhow!("return signer: {e:?}"))?;
    for index in indices {
        signer
            .sign_ironwood(UnwrapErr(SysRng), index, &SpendAuthorizingKey::from(sk))
            .map_err(|e| anyhow!("return signature: {e:?}"))?;
    }
    let pczt = SpendFinalizer::new(signer.finish())
        .finalize_spends()
        .map_err(|e| anyhow!("return finalization: {e:?}"))?;
    let vk = VerifyingKey::build(OrchardCircuitVersion::PostNu6_3);
    let tx = TransactionExtractor::new(pczt)
        .with_orchard(&vk)
        .extract(UnwrapErr(SysRng))
        .map_err(|e| anyhow!("return verification: {e:?}"))?;
    ensure!(
        (transparent.is_some() == tx.transparent_bundle().is_some())
            && tx.orchard_bundle().is_none()
            && tx.sapling_bundle().is_none(),
        "unexpected public or legacy pool"
    );
    let bundle = tx
        .ironwood_bundle()
        .ok_or_else(|| anyhow!("missing private return"))?;
    ensure!(
        i64::from(*bundle.value_balance())
            == i64::try_from(
                fee + transparent.map_or(0, |(_, values)| values.iter().sum::<u64>())
            )?
            && bundle.actions().len() == outputs.len().max(input_count).max(2),
        "unexpected return fee"
    );
    if let Some((to, amounts)) = transparent {
        let public = tx
            .transparent_bundle()
            .ok_or_else(|| anyhow!("missing timelock funding"))?;
        ensure!(
            public.vin.is_empty() && public.vout.len() == amounts.len(),
            "unexpected public inputs/outputs"
        );
        for (output, amount) in public.vout.iter().zip(amounts) {
            ensure!(
                output.value() == Zatoshis::from_u64(*amount)?
                    && output.script_pubkey() == &to.script().into(),
                "timelock funding changed"
            );
        }
    }
    Ok(tx)
}

#[cfg(test)]
mod tests {
    use super::*;
    use incrementalmerkletree::{frontier::CommitmentTree, witness::IncrementalWitness};
    use orchard::{keys::Scope, note::ExtractedNoteCommitment};
    use rand::TryRng;
    use serde_json::json;
    fn random() -> [u8; 32] {
        let mut b = [0; 32];
        SysRng.try_fill_bytes(&mut b).unwrap();
        b
    }
    fn ordinary_fixture(sk: &SpendingKey, values: &[u64]) -> Vec<(Note, MerklePath)> {
        let owner = FullViewingKey::from(sk);
        let mut tree = CommitmentTree::<MerkleHashOrchard, 32>::empty();
        let mut witnesses: Vec<IncrementalWitness<MerkleHashOrchard, 32>> = Vec::new();
        let mut notes = Vec::new();
        for value in values {
            let rho = loop {
                if let Some(v) = Option::<Rho>::from(Rho::from_bytes(&random())) {
                    break v;
                }
            };
            let seed = loop {
                if let Some(v) = Option::<RandomSeed>::from(RandomSeed::from_bytes(random(), &rho))
                {
                    break v;
                }
            };
            let note = Option::<Note>::from(Note::from_parts(
                owner.address_at(0u32, Scope::External),
                NoteValue::from_raw(*value),
                rho,
                seed,
                NoteVersion::V3,
            ))
            .unwrap();
            let leaf =
                MerkleHashOrchard::from_cmx(&ExtractedNoteCommitment::from(note.commitment()));
            tree.append(leaf).unwrap();
            for witness in &mut witnesses {
                witness.append(leaf).unwrap();
            }
            witnesses.push(IncrementalWitness::from_tree(tree.clone()).unwrap());
            notes.push(note);
        }
        notes
            .into_iter()
            .zip(witnesses)
            .map(|(n, w)| (n, w.path().unwrap().into()))
            .collect()
    }
    fn ordinary_key() -> SpendingKey {
        loop {
            if let Some(v) = Option::<SpendingKey>::from(SpendingKey::from_bytes(random())) {
                return v;
            }
        }
    }
    #[test]
    fn completed_paid_return_spends_only_exact_ordinary_budget() -> Result<()> {
        let sk = ordinary_key();
        let target = FullViewingKey::from(&ordinary_key());
        let inputs = ordinary_fixture(&sk, &[90000, 85000, 35000]);
        let anchor = inputs[0]
            .1
            .root(ExtractedNoteCommitment::from(inputs[0].0.commitment()));
        let tx = completed_paid_notes(
            &sk,
            inputs,
            anchor,
            target.address_at(0u32, Scope::External),
            4_552_000,
        )?;
        crate::lock::verify_client_transaction(&tx)?;
        assert!(tx.transparent_bundle().is_none());
        let b = tx.ironwood_bundle().unwrap();
        assert_eq!(i64::from(*b.value_balance()), 15000);
        assert_eq!(b.actions().len(), 3);
        assert_eq!(
            b.decrypt_outputs_with_keys(&[target.to_ivk(Scope::External)])[0]
                .2
                .value()
                .inner(),
            195000
        );
        assert!(
            completed_paid_notes(
                &sk,
                ordinary_fixture(&sk, &[90000, 85000, 35001]),
                anchor,
                target.address_at(0u32, Scope::External),
                4_552_000,
            )
            .is_err()
        );
        Ok(())
    }
    #[test]
    fn paid_backup_recycled_funding_keeps_exact_collateral_destinations_and_fees() -> Result<()> {
        let sk = ordinary_key();
        let owner = FullViewingKey::from(&sk);
        let target = FullViewingKey::from(&ordinary_key());
        let inputs = ordinary_fixture(&sk, &[110000, 80000, 75000]);
        let anchor = inputs[0]
            .1
            .root(ExtractedNoteCommitment::from(inputs[0].0.commitment()));
        let expected: Vec<_> = inputs.iter().map(|(n, _)| n.nullifier(&owner)).collect();
        let lender = zcash_transparent::address::TransparentAddress::PublicKeyHash([7; 20]);
        let tx = fresh_default_notes(
            &sk,
            inputs,
            anchor,
            target.address_at(0u32, Scope::External),
            &lender,
            4_552_000,
        )?;
        crate::lock::verify_client_transaction(&tx)?;
        let b = tx.ironwood_bundle().unwrap();
        for nullifier in expected {
            assert_eq!(
                b.actions()
                    .iter()
                    .filter(|a| a.nullifier() == &nullifier)
                    .count(),
                1
            );
        }
        assert_eq!(b.actions().len(), 3);
        assert_eq!(i64::from(*b.value_balance()), 30000);
        assert_eq!(
            b.decrypt_outputs_with_keys(&[target.to_ivk(Scope::External)])[0]
                .2
                .value()
                .inner(),
            200000
        );
        assert_eq!(
            b.decrypt_outputs_with_keys(&[owner.to_ivk(Scope::External)])[0]
                .2
                .value()
                .inner(),
            35000
        );
        assert_eq!(
            tx.transparent_bundle().unwrap().vout[0].value().into_u64(),
            10000
        );
        assert!(
            fresh_default_notes(
                &sk,
                ordinary_fixture(&sk, &[110000, 80000]),
                anchor,
                target.address_at(0u32, Scope::External),
                &lender,
                4_552_000,
            )
            .is_err()
        );
        Ok(())
    }
    #[test]
    fn completed_client_change_and_surplus_consolidate_without_touching_custody() -> Result<()> {
        let sk = ordinary_key();
        let target = FullViewingKey::from(&ordinary_key());
        let inputs = ordinary_fixture(&sk, &[85000, 35000]);
        let anchor = inputs[0]
            .1
            .root(ExtractedNoteCommitment::from(inputs[0].0.commitment()));
        let tx = recovered_client_notes(
            &sk,
            inputs,
            anchor,
            target.address_at(0u32, Scope::External),
            4_552_000,
        )?;
        crate::lock::verify_client_transaction(&tx)?;
        let b = tx.ironwood_bundle().unwrap();
        assert!(tx.transparent_bundle().is_none());
        assert_eq!(i64::from(*b.value_balance()), 10000);
        assert_eq!(
            b.decrypt_outputs_with_keys(&[target.to_ivk(Scope::External)])[0]
                .2
                .value()
                .inner(),
            110000
        );
        Ok(())
    }
    #[test]
    fn recycled_returns_require_both_ordinary_authorizations_and_exact_outputs() -> Result<()> {
        let key = || loop {
            if let Some(k) = Option::<SpendingKey>::from(SpendingKey::from_bytes(random())) {
                break k;
            }
        };
        let sk = key();
        let owner = FullViewingKey::from(&sk);
        let target = FullViewingKey::from(&key());
        let make = |value| {
            let rho = loop {
                if let Some(r) = Option::<Rho>::from(Rho::from_bytes(&random())) {
                    break r;
                }
            };
            let seed = loop {
                if let Some(s) = Option::<RandomSeed>::from(RandomSeed::from_bytes(random(), &rho))
                {
                    break s;
                }
            };
            Option::<Note>::from(Note::from_parts(
                owner.address_at(0u32, Scope::External),
                NoteValue::from_raw(value),
                rho,
                seed,
                NoteVersion::V3,
            ))
            .unwrap()
        };
        let notes = [make(190_000), make(90_000)];
        let leaf =
            |n: Note| MerkleHashOrchard::from_cmx(&ExtractedNoteCommitment::from(n.commitment()));
        let mut tree = CommitmentTree::<MerkleHashOrchard, 32>::empty();
        tree.append(leaf(notes[0])).unwrap();
        let mut first = IncrementalWitness::from_tree(tree.clone()).unwrap();
        tree.append(leaf(notes[1])).unwrap();
        first.append(leaf(notes[1])).unwrap();
        let second = IncrementalWitness::from_tree(tree.clone()).unwrap();
        let anchor: Anchor = tree.root().into();
        let lender = zcash_transparent::address::TransparentAddress::PublicKeyHash([7; 20]);
        let tx = recycled_default_notes(
            &sk,
            vec![
                (notes[0], first.path().unwrap().into()),
                (notes[1], second.path().unwrap().into()),
            ],
            anchor,
            target.address_at(0u32, Scope::External),
            &lender,
            4_552_000,
        )?;
        crate::lock::verify_client_transaction(&tx)?;
        let b = tx.ironwood_bundle().unwrap();
        for n in notes {
            assert_eq!(
                b.actions()
                    .iter()
                    .filter(|a| a.nullifier() == &n.nullifier(&owner))
                    .count(),
                1
            );
        }
        assert_eq!(
            b.decrypt_outputs_with_keys(&[owner.to_ivk(Scope::External)])[0]
                .2
                .value()
                .inner(),
            55_000
        );
        assert_eq!(
            b.decrypt_outputs_with_keys(&[target.to_ivk(Scope::External)])[0]
                .2
                .value()
                .inner(),
            200_000
        );
        assert_eq!(i64::from(*b.value_balance()), 25_000);
        assert_eq!(
            tx.transparent_bundle().unwrap().vout[0].value().into_u64(),
            10_000
        );
        assert!(
            recycled_default_notes(
                &sk,
                vec![(notes[0], first.path().unwrap().into())],
                anchor,
                target.address_at(0u32, Scope::External),
                &lender,
                4_552_000,
            )
            .is_err()
        );
        Ok(())
    }

    #[test]
    fn fresh_default_uses_only_ordinary_change_and_exact_fee() -> Result<()> {
        let sk = loop {
            if let Some(sk) = Option::<SpendingKey>::from(SpendingKey::from_bytes(random())) {
                break sk;
            }
        };
        let fvk = FullViewingKey::from(&sk);
        let rho = loop {
            if let Some(r) = Option::<Rho>::from(Rho::from_bytes(&random())) {
                break r;
            }
        };
        let seed = loop {
            if let Some(s) = Option::<RandomSeed>::from(RandomSeed::from_bytes(random(), &rho)) {
                break s;
            }
        };
        let recipient = fvk.address_at(0u32, Scope::External);
        let note = Option::<Note>::from(Note::from_parts(
            recipient,
            NoteValue::from_raw(235_000),
            rho,
            seed,
            NoteVersion::V3,
        ))
        .unwrap();
        let leaf = MerkleHashOrchard::from_cmx(&ExtractedNoteCommitment::from(note.commitment()));
        let mut tree = CommitmentTree::<MerkleHashOrchard, 32>::empty();
        tree.append(leaf).unwrap();
        let witness = IncrementalWitness::from_tree(tree.clone()).unwrap();
        let path = witness.path().unwrap();
        let anchor: Anchor = tree.root().into();
        let target_key = loop {
            if let Some(key) = Option::<SpendingKey>::from(SpendingKey::from_bytes(random())) {
                break key;
            }
        };
        let target = FullViewingKey::from(&target_key);
        let lender = zcash_transparent::address::TransparentAddress::PublicKeyHash([7; 20]);
        let tx = single_default_note(
            &sk,
            note,
            path.into(),
            anchor,
            target.address_at(0u32, Scope::External),
            &lender,
            4_552_000,
        )?;
        crate::lock::verify_client_transaction(&tx)?;
        let public = tx.transparent_bundle().unwrap();
        assert!(public.vin.is_empty());
        assert_eq!(public.vout.len(), 1);
        assert_eq!(public.vout[0].value().into_u64(), 10_000);
        let bundle = tx.ironwood_bundle().unwrap();
        assert_eq!(i64::from(*bundle.value_balance()), 25_000);
        assert_eq!(bundle.actions().len(), 2);
        let mine = bundle.decrypt_outputs_with_keys(&[fvk.to_ivk(Scope::External)]);
        let received = bundle.decrypt_outputs_with_keys(&[target.to_ivk(Scope::External)]);
        assert_eq!(mine.len(), 1);
        assert_eq!(mine[0].2.value().inner(), 10_000);
        assert_eq!(received.len(), 1);
        assert_eq!(received[0].2.value().inner(), 200_000);
        let enrolled = enrolled_default_notes(
            &sk,
            vec![(note, witness.path().unwrap().into())],
            anchor,
            target.address_at(0u32, Scope::External),
            &lender,
            4_552_000,
            200_000,
        )?;
        crate::lock::verify_client_transaction(&enrolled)?;
        let b = enrolled.ironwood_bundle().unwrap();
        assert_eq!(i64::from(*b.value_balance()), 25000);
        assert_eq!(
            b.decrypt_outputs_with_keys(&[fvk.to_ivk(Scope::External)])[0]
                .2
                .value()
                .inner(),
            10000
        );
        assert_eq!(
            b.decrypt_outputs_with_keys(&[target.to_ivk(Scope::External)])[0]
                .2
                .value()
                .inner(),
            200000
        );
        assert!(
            enrolled_default_notes(
                &sk,
                vec![],
                anchor,
                target.address_at(0u32, Scope::External),
                &lender,
                4_552_000,
                200_000,
            )
            .is_err()
        );
        Ok(())
    }

    #[test]
    fn ordinary_client_can_return_a_scanned_note_and_reject_wrong_witness() -> Result<()> {
        // Synthetic tree ONLY: verifies the client exit builder, not live collateral.
        let sk = loop {
            if let Some(sk) = Option::<SpendingKey>::from(SpendingKey::from_bytes(random())) {
                break sk;
            }
        };
        let fvk = FullViewingKey::from(&sk);
        let rho = loop {
            if let Some(r) = Option::<Rho>::from(Rho::from_bytes(&random())) {
                break r;
            }
        };
        let seed = loop {
            if let Some(s) = Option::<RandomSeed>::from(RandomSeed::from_bytes(random(), &rho)) {
                break s;
            }
        };
        let recipient = fvk.address_at(0u32, Scope::External);
        let note = Option::<Note>::from(Note::from_parts(
            recipient,
            NoteValue::from_raw(900_000),
            rho,
            seed,
            NoteVersion::V3,
        ))
        .unwrap();
        let leaf = MerkleHashOrchard::from_cmx(&ExtractedNoteCommitment::from(note.commitment()));
        let mut tree = CommitmentTree::<MerkleHashOrchard, 32>::empty();
        tree.append(leaf).unwrap();
        let witness = IncrementalWitness::from_tree(tree.clone()).unwrap();
        let path = witness.path().unwrap();
        let anchor: Anchor = tree.root().into();
        let record = json!({"value":"900000","recipient":hex::encode(recipient.to_raw_address_bytes()),"rho":hex::encode(rho.to_bytes()),"rseed":hex::encode(seed.as_bytes()),"nullifier":hex::encode(note.nullifier(&fvk).to_bytes()),"position":0,"path":path.path_elems().iter().map(|h|hex::encode(h.to_bytes())).collect::<Vec<_>>(),"spent":false});
        let (recovered, path) = scanned_note(&record, &fvk, anchor)?;
        let lender = zcash_transparent::address::TransparentAddress::PublicKeyHash([7; 20]);
        let split = split_note(
            &sk,
            recovered,
            path.clone(),
            anchor,
            [recipient; 3],
            &lender,
            4_552_000,
        )?;
        assert_eq!(split.transparent_bundle().unwrap().vout.len(), 3);
        assert_eq!(split.ironwood_bundle().unwrap().actions().len(), 4);
        let received = split
            .ironwood_bundle()
            .unwrap()
            .decrypt_outputs_with_keys(&[fvk.to_ivk(Scope::External)]);
        assert_eq!(received.len(), 4);
        let mut amounts: Vec<_> = received.iter().map(|n| n.2.value().inner()).collect();
        amounts.sort();
        assert_eq!(amounts, [200_000, 200_000, 200_000, 235_000]);
        let lender_key = secp256k1::SecretKey::from_secret_bytes([1; 32])?;
        let lock_input = || super::super::lock::LiveLock {
            custody: &fvk,
            note: recovered,
            path: path.clone(),
            anchor,
            return_to: recipient,
            escrow_to: recipient,
            lender_public_key: secp256k1::PublicKey::from_secret_key(&lender_key),
            lender_outpoint: zcash_transparent::bundle::OutPoint::new([9; 32], 0),
            tip: 4_552_000,
            maturity: 4_552_080,
            release_cutoff: 4_552_060,
            minimum: 100_000,
        };
        let (default, release) = super::super::lock::prepare_live_lock(lock_input())?;
        assert_eq!(default.maturity, 4_552_080);
        assert_eq!(release.release_cutoff, 4_552_060);
        assert_eq!(default.nullifier, release.nullifier);
        assert_ne!(default.digest, release.digest);
        let mut unsafe_schedule = lock_input();
        unsafe_schedule.release_cutoff = unsafe_schedule.tip + 1;
        assert!(super::super::lock::prepare_live_lock(unsafe_schedule).is_err());
        let tx = return_note(&sk, recovered, path, anchor, recipient, 4_552_000)?;
        assert_eq!(u32::from(tx.expiry_height()), 4_552_040);
        assert!(
            tx.ironwood_bundle()
                .unwrap()
                .actions()
                .iter()
                .any(|a| a.nullifier() == &note.nullifier(&fvk))
        );
        let mut wrong = record.clone();
        wrong["value"] = json!("900001");
        assert!(scanned_note(&wrong, &fvk, anchor).is_err());
        wrong = record.clone();
        wrong["position"] = json!(1);
        assert!(scanned_note(&wrong, &fvk, anchor).is_err());
        wrong = record;
        wrong["spent"] = json!(true);
        assert!(scanned_note(&wrong, &fvk, anchor).is_err());
        Ok(())
    }
}
