//! Role-local checks for the public-minimum default. Only its escrow IVK is shared.
use super::*;
pub(super) fn frozen(j: &Job) -> Result<&FrozenDefault> {
    j.frozen
        .as_ref()
        .ok_or_else(|| anyhow!("missing frozen default"))
}
pub(super) fn coin(j: &Job) -> Result<TxOut> {
    let key = secp256k1::PublicKey::from_slice(&hex::decode(
        j.lender_public_key
            .as_deref()
            .ok_or_else(|| anyhow!("missing lender public key"))?,
    )?)?;
    Ok(TxOut::new(
        Zatoshis::from_u64(LENDER_DUST)?,
        TransparentAddress::from_pubkey(&key).script().into(),
    ))
}
pub(super) fn check(j: &Job, pczt: &Pczt, e: &Effects) -> Result<()> {
    let f = frozen(j)?;
    ensure!(
        f.custody_key == j.custody_key
            && f.nullifier == j.nullifier
            && f.digest == j.digest
            && f.version == 1
            && f.release_cutoff
                .checked_add(10)
                .is_some_and(|h| h < f.maturity)
            && e.lock_time == f.maturity
            && e.expiry == 0
            && e.fee == 15000
            && e.actions == 2
            && e.custody_spends.len() == 1
            && hex::encode(e.custody_spends[0].to_bytes()) == j.nullifier,
        "wrong default policy"
    );
    ensure!(
        e.sequences.len() == 1 && e.sequences[0].1 == NON_FINAL,
        "default not height locked"
    );
    let p = &e.sequences[0].0;
    let mut bytes = p.hash().to_vec();
    bytes.extend_from_slice(&p.n().to_le_bytes());
    ensure!(
        hex::encode(sha2::Sha256::digest(bytes)) == f.lender_outpoint,
        "wrong lender input"
    );
    let data = pczt
        .clone()
        .into_effects()
        .map_err(|_| anyhow!("invalid default effects"))?;
    let public = data
        .transparent_bundle()
        .ok_or_else(|| anyhow!("missing default public input"))?;
    let expected = coin(j)?;
    ensure!(
        public.vin.len() == 1
            && public.vout.len() == 1
            && public.vout[0] == expected
            && data.sapling_bundle().is_none()
            && data.orchard_bundle().is_none(),
        "wrong lender refund"
    );
    let raw: [u8; 96] = hex::decode(
        j.escrow_viewing
            .as_deref()
            .ok_or_else(|| anyhow!("missing public-minimum escrow viewing"))?,
    )?
    .try_into()
    .map_err(|_| anyhow!("invalid escrow viewing"))?;
    let fvk = FullViewingKey::from_bytes(&raw).ok_or_else(|| anyhow!("invalid escrow viewing"))?;
    let escrow = PublicKeyPackage::deserialize(&hex::decode(
        j.escrow_group
            .as_deref()
            .ok_or_else(|| anyhow!("missing escrow group"))?,
    )?)?;
    ensure!(
        raw[..32] == crate::ak(&escrow)?,
        "escrow viewing belongs to another spend key"
    );
    let ivk = fvk.to_ivk(Scope::External);
    let bundle = data
        .ironwood_bundle()
        .ok_or_else(|| anyhow!("missing default bundle"))?;
    let mine = bundle.decrypt_outputs_with_keys(&[ivk]);
    ensure!(
        mine.len() == 1 && mine[0].2.value().inner() == j.minimum_zats.unwrap_or(100_000),
        "default underpays public minimum"
    );
    Ok(())
}
pub(super) fn verify_tx(j: &Job, tx: &Transaction) -> Result<()> {
    let f = frozen(j)?;
    ensure!(
        tx.lock_time() == f.maturity && u32::from(tx.expiry_height()) == 0,
        "default schedule changed"
    );
    let digest = shielded_sighash(tx, vec![coin(j)?])?;
    ensure!(hex::encode(digest) == j.digest, "default digest changed");
    let bundle = tx
        .ironwood_bundle()
        .ok_or_else(|| anyhow!("default bundle missing"))?;
    let vk = VerifyingKey::build(OrchardCircuitVersion::PostNu6_3);
    let mut v = orchard::bundle::BatchValidator::new(&vk);
    v.add_bundle(bundle, digest)
        .map_err(|_| anyhow!("invalid default authorization"))?;
    ensure!(v.validate(rng()), "invalid default proof/signature");
    Ok(())
}
pub(super) fn transparent(home: &Path, role: &Role, j: &Job, pczt: Pczt) -> Result<Value> {
    transparent_sealed(home, role, j, pczt, None)
}
pub(super) fn transparent_sealed(
    home: &Path,
    role: &Role,
    j: &Job,
    pczt: Pczt,
    provided: Option<secp256k1::SecretKey>,
) -> Result<Value> {
    ensure!(
        role.role == "lender" && j.mode == "testnet-default",
        "wrong transparent signer"
    );
    let sk = if let Some(key) = provided {
        key
    } else {
        let v: Value = serde_json::from_slice(&private(&home.join("transparent.json"))?)?;
        secp256k1::SecretKey::from_secret_bytes(hex32(
            v["secretKey"]
                .as_str()
                .ok_or_else(|| anyhow!("missing timelock key"))?,
        )?)?
    };
    ensure!(
        hex::encode(secp256k1::PublicKey::from_secret_key(&sk).serialize())
            == j.lender_public_key.as_deref().unwrap_or(""),
        "timelock signer changed"
    );
    let mut signer = Signer::new(pczt).map_err(|_| anyhow!("invalid lender job"))?;
    signer
        .sign_transparent(0, &sk)
        .map_err(|_| anyhow!("lender authorization rejected"))?;
    Ok(
        json!({"job":j.id,"authorization":hex::encode(signer.finish().serialize().map_err(|_|anyhow!("authorization encoding"))?)}),
    )
}
