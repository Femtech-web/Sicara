//! Initialize a client-only live session from already confirmed distributed keys.
//! No DKG, peer share generation, signing, funding or broadcast is allowed here.
use super::*;
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Input {
    session: String,
    context: String,
    client_seed: String,
    group: String,
    escrow_group: String,
    fvk: String,
    escrow_fvk: String,
    lender_public_key: String,
    #[serde(default)]
    minimum_zats: Option<u64>,
}
fn viewing(encoded: &str, group: &PublicKeyPackage) -> Result<FullViewingKey> {
    let raw: [u8; 96] = hex::decode(encoded)?
        .try_into()
        .map_err(|_| anyhow!("invalid viewing size"))?;
    let fvk = FullViewingKey::from_bytes(&raw)
        .ok_or_else(|| anyhow!("invalid private viewing material"))?;
    ensure!(
        fvk.to_bytes()[..32] == crate::ak(group)?,
        "private viewing/group mismatch"
    );
    Ok(fvk)
}
fn initialize(input: Input, tip: u32) -> Result<Value> {
    let minimum_zats = input.minimum_zats.unwrap_or(100_000);
    ensure!(
        crate::lock::ALLOWED_MINIMUMS.contains(&minimum_zats),
        "unsupported collateral policy"
    );
    let directory = session_dir(&input.session)?;
    initialize_directory(input, tip, directory)
}
fn initialize_directory(input: Input, tip: u32, directory: PathBuf) -> Result<Value> {
    ensure!(
        (10..500_000_000).contains(&tip)
            && input.context.len() == 64
            && input.context.bytes().all(|v| v.is_ascii_hexdigit()),
        "invalid enrolled chain context"
    );
    ensure!(
        !directory.exists(),
        "enrolled session already exists; preserve its exact keys"
    );
    let group = PublicKeyPackage::deserialize(&hex::decode(input.group)?)?;
    let escrow = PublicKeyPackage::deserialize(&hex::decode(input.escrow_group)?)?;
    ensure!(
        group.verifying_shares().len() == 3
            && escrow.verifying_shares().len() == 3
            && crate::ak(&group)? != crate::ak(&escrow)?,
        "invalid enrolled groups"
    );
    let fvk = viewing(&input.fvk, &group)?;
    let escrow_fvk = viewing(&input.escrow_fvk, &escrow)?;
    let mut seed = hex::decode(input.client_seed)?;
    ensure!(seed.len() == 64, "client root size");
    let derived = blake2b_simd::Params::new()
        .hash_length(64)
        .personal(b"SicaraFundingV1_")
        .to_state()
        .update(&seed)
        .update(input.context.as_bytes())
        .finalize();
    let account = 0u32.try_into().map_err(|_| anyhow!("invalid account"))?;
    let funding_key = orchard::keys::SpendingKey::from_zip32_seed(derived.as_bytes(), 1, account)?;
    seed.fill(0);
    let funding = FullViewingKey::from(&funding_key);
    let lender = secp256k1::PublicKey::from_slice(&hex::decode(input.lender_public_key)?)?;
    let lender_address =
        zcash_transparent::address::TransparentAddress::from_pubkey(&lender).encode(&TEST_NETWORK);
    dir(&directory)?;
    for role in ["client", "cosigner", "lender", "public"] {
        dir(&directory.join(role))?;
    }
    save(
        &directory.join("client/funding.json"),
        &json!({"version":1,"spendingKey":hex::encode(funding_key.to_bytes()),"fvk":hex::encode(funding.to_bytes()),"sealedEnrollment":true}),
    )?;
    save(
        &directory.join("client/default.json"),
        &json!({"version":1,"scenario":"default","fvk":hex::encode(fvk.to_bytes()),"escrowFvk":hex::encode(escrow_fvk.to_bytes()),"sealedEnrollment":true}),
    )?;
    save(
        &directory.join("public/funding.json"),
        &json!({"version":1,"address":address(&funding)?,"birthday":tip-2}),
    )?;
    save(
        &directory.join("public/default.json"),
        &json!({"version":1,"network":"zcash-testnet","scenario":"default","group":hex::encode(group.serialize()?),"escrowGroup":hex::encode(escrow.serialize()?),"custodyKey":hex::encode(crate::ak(&group)?),"escrowKey":hex::encode(crate::ak(&escrow)?),"address":address(&fvk)?,"escrowAddress":address(&escrow_fvk)?,"birthday":tip-2,"sealedEnrollment":true}),
    )?;
    save(
        &directory.join("public/lender.json"),
        &json!({"publicKey":hex::encode(lender.serialize()),"address":lender_address}),
    )?;
    save(
        &directory.join("public/enrollment.json"),
        &json!({"version":1,"session":input.session,"context":input.context,"independentOperators":false,"publicDepositsEnabled":false}),
    )?;
    let minimum_zats = input.minimum_zats.unwrap_or(100_000);
    let session = Session {
        version: 1,
        id: input.session.clone(),
        birthday: tip - 2,
        trust: if std::env::args().any(|a| a == MINED_ANCHOR_FLAG) {
            MINED_ANCHOR_TRUST.into()
        } else {
            "owner-approved-single-server-isolated-test-only".into()
        },
        collateral_addresses: vec![("default".into(), address(&fvk)?)],
        lender_transparent_address: lender_address,
        sealed_enrollment: true,
        minimum_zats,
    };
    save(&directory.join("session.json"), &session)?;
    audit_client_directory(&directory, &input.session)?;
    Ok(
        json!({"session":input.session,"state":"enrolled-client-created-not-funded","sealedEnrollment":true,"peerSharesCreated":false,"broadcastEnabled":false,"publicDepositsEnabled":false}),
    )
}
pub(super) fn command() -> Result<()> {
    ensure!(
        std::env::args().any(|a| a == "--trusted-test-source" || a == MINED_ANCHOR_FLAG),
        "explicit source policy required"
    );
    let mut bytes = Vec::new();
    std::io::stdin().take(32_769).read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= 32_768, "oversized enrollment setup");
    let input: Input = serde_json::from_slice(&bytes)?;
    bytes.fill(0);
    let result = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(async {
            let mut c = connect().await?;
            let tip = u32::try_from(c.get_latest_block(ChainSpec {}).await?.into_inner().height)?;
            initialize(input, tip)
        })?;
    println!("{result}");
    Ok(())
}

/// Local deposit review; no raw transaction or viewing material leaves this command.
pub(super) fn review_deposit(id: &str) -> Result<Value> {
    use sha2::{Digest, Sha256};
    use zcash_primitives::transaction::Transaction;
    use zcash_protocol::consensus::BranchId;
    audit_client_session(id)?;
    let d = session_dir(id)?;
    let s: Session = serde_json::from_slice(&fs::read(d.join("session.json"))?)?;
    ensure!(s.sealed_enrollment, "enrolled client required");
    let p: Value = serde_json::from_slice(&fs::read(d.join("client/fresh-deposit-packet.json"))?)?;
    let raw = hex::decode(
        p["rawTransaction"]
            .as_str()
            .ok_or_else(|| anyhow!("deposit packet missing"))?,
    )?;
    let hash = hex::encode(Sha256::digest(&raw));
    let tx = Transaction::read(&raw[..], BranchId::Nu7)?;
    ensure!(
        p["session"] == id
            && p["kind"] == "deposit"
            && p["packetHash"] == hash
            && p["txid"] == tx.txid().to_string(),
        "deposit changed"
    );
    crate::lock::verify_client_transaction(&tx)?;
    let bundle = tx
        .ironwood_bundle()
        .ok_or_else(|| anyhow!("deposit shielded bundle missing"))?;
    let custody = read_fvk(&d, "default")?;
    let received = bundle.decrypt_outputs_with_keys(&[custody.to_ivk(Scope::External)]);
    ensure!(
        received.len() == 1
            && received[0].2.value().inner() == s.collateral_zats()
            && received[0].2.recipient() == custody.address_at(0u32, Scope::External),
        "deposit destination changed"
    );
    let funding = read_fvk(&d, "funding")?;
    let change = bundle.decrypt_outputs_with_keys(&[funding.to_ivk(Scope::External)]);
    ensure!(
        change.len() == 1 && change[0].2.recipient() == funding.address_at(0u32, Scope::External),
        "ordinary change changed"
    );
    let lender = zcash_transparent::address::TransparentAddress::decode(
        &TEST_NETWORK,
        &s.lender_transparent_address,
    )?;
    let t = tx
        .transparent_bundle()
        .ok_or_else(|| anyhow!("timelock funding missing"))?;
    ensure!(
        t.vin.is_empty()
            && t.vout.len() == 1
            && t.vout[0].script_pubkey() == &lender.script().into()
            && t.vout[0].value().into_u64() == 10000,
        "timelock funding changed"
    );
    let fee = i64::from(*bundle.value_balance()) - 10000;
    ensure!([15000, 20000].contains(&fee), "deposit fee changed");
    Ok(
        json!({"session":id,"packetHash":hash,"txid":tx.txid().to_string(),"collateralZatoshis":session_policy(&d)?.collateral_zats().to_string(),"feeZatoshis":fee.to_string(),"changeZatoshis":change[0].2.value().inner().to_string(),"recipient":address(&custody)?,"broadcastEnabled":false}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bootstrap_uses_only_confirmed_groups_and_keeps_peer_directories_empty() -> Result<()> {
        let (_, group) = crate::lock::dkg_three()?;
        let (_, escrow) = crate::lock::dkg_three()?;
        let fvk = crate::client_fvk(&group)?;
        let escrow_fvk = crate::client_fvk(&escrow)?;
        let secret = crate::companion_keys::lender_secret(&[21; 64], &"ab".repeat(32))?;
        let input = || Input {
            minimum_zats: None,
            session: "ab".repeat(16),
            context: "ab".repeat(32),
            client_seed: hex::encode([19; 64]),
            group: hex::encode(group.serialize().unwrap()),
            escrow_group: hex::encode(escrow.serialize().unwrap()),
            fvk: hex::encode(fvk.to_bytes()),
            escrow_fvk: hex::encode(escrow_fvk.to_bytes()),
            lender_public_key: hex::encode(
                secp256k1::PublicKey::from_secret_key(&secret).serialize(),
            ),
        };
        let directory =
            std::env::temp_dir().join(format!("sicara-sealed-live-{}", hex::encode(bytes32()?)));
        let result = (|| -> Result<()> {
            let mut wrong = input();
            wrong.fvk = wrong.escrow_fvk.clone();
            ensure!(
                initialize_directory(wrong, 4_000_000, directory.clone()).is_err(),
                "wrong viewing material accepted"
            );
            ensure!(!directory.exists(), "invalid setup wrote private state");
            let report = initialize_directory(input(), 4_000_000, directory.clone())?;
            ensure!(
                report["peerSharesCreated"] == false && report["publicDepositsEnabled"] == false,
                "unsafe initializer result"
            );
            for role in ["cosigner", "lender"] {
                ensure!(
                    fs::read_dir(directory.join(role))?.next().is_none(),
                    "peer material created"
                );
            }
            let own: Value =
                serde_json::from_slice(&fs::read(directory.join("client/default.json"))?)?;
            ensure!(own["keyPackage"].is_null(), "copied threshold share");
            ensure!(
                initialize_directory(input(), 4_000_000, directory.clone()).is_err(),
                "existing wallet overwritten"
            );
            let original = fs::read(directory.join("client/default.json"))?;
            save(
                &directory.join("client/extra-test.json"),
                &json!({"ok":true}),
            )?;
            let mut tampered = own;
            tampered["fvk"] = json!(hex::encode(escrow_fvk.to_bytes()));
            fs::write(
                directory.join("client/default.json"),
                serde_json::to_vec(&tampered)?,
            )?;
            ensure!(
                audit_client_directory(&directory, &"ab".repeat(16)).is_err(),
                "tampered viewing material accepted"
            );
            fs::write(directory.join("client/default.json"), original)?;
            audit_client_directory(&directory, &"ab".repeat(16))
        })();
        if directory.exists() {
            fs::remove_dir_all(&directory)?;
        }
        result
    }
}
