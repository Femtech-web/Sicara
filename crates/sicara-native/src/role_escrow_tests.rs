//! Synthetic cryptographic service tests. Admissions here are fixtures, not chain evidence.
use super::*;
#[test]
fn escrow_role_rounds_bind_paid_and_unpaid_outcomes_and_resume_exact_bytes() -> Result<()> {
    let home = std::env::temp_dir().join(format!(
        "sicara-escrow-roles-{}",
        hex::encode(&bytes32()?[..12])
    ));
    directory(&home)?;
    let result = (|| -> Result<()> {
        let (keys, group) = dkg_three()?;
        let custody = crate::client_fvk(&group)?;
        let receiver = FullViewingKey::from(&spending_key()?);
        let note = note_to(custody.address_at(0u32, Scope::External), 100000)?;
        let other = note_to(custody.address_at(0u32, Scope::External), 1)?;
        let tree = fixture_tree([&note, &other]);
        let draft = prepare_live_escrow_return(ClientExit {
            custody: &custody,
            note,
            path: tree.paths[0].clone(),
            anchor: tree.anchor,
            return_to: receiver.address_at(0u32, Scope::External),
            tip: TIP,
            expected: 100_000,
        })?;
        for unpaid in [false, true] {
            let case = home.join(if unpaid { "unpaid" } else { "paid" });
            let mode = if unpaid {
                "testnet-escrow-unpaid"
            } else {
                "testnet-escrow-paid"
            };
            let primary = if unpaid { "lender" } else { "client" };
            let id = "ab".repeat(16);
            for (i, role) in ["client", "cosigner", "lender"].iter().enumerate() {
                let h = case.join(role);
                directory(&h.join("jobs"))?;
                directory(&h.join("admissions"))?;
                save(
                    &h.join("role.json"),
                    serde_json::to_vec(
                        &json!({"version":1,"role":role,"mode":"testnet-loan","keyPackage":hex::encode(keys[i].serialize()?),"group":hex::encode(group.serialize()?)}),
                    )?,
                )?;
                save(
                    &h.join("jobs").join(format!("{id}.json")),
                    serde_json::to_vec(
                        &json!({"version":1,"id":id,"mode":mode,"pczt":draft.redacted_pczt,"digest":draft.digest,"nullifier":draft.nullifier,"alpha":draft.alpha,"custodyKey":draft.custody_key,"expiry":0,"anchor":draft.anchor}),
                    )?,
                )?;
            }
            save(
                &case.join(primary).join(format!("draft-{id}.json")),
                serde_json::to_vec(&draft)?,
            )?;
            save(
                &case.join(primary).join("receiver.json"),
                serde_json::to_vec(&json!({"fvk":hex::encode(receiver.to_bytes())}))?,
            )?;
            let call = |role: &str, mut request: Value| -> Result<Value> {
                let h = case.join(role);
                let bytes = private(&h.join("jobs").join(format!("{id}.json")))?;
                let token = hex::encode(&bytes32()?[..16]);
                let at = u64::try_from(
                    std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)?
                        .as_millis(),
                )?;
                save(
                    &h.join("admissions").join(format!("{token}.json")),
                    serde_json::to_vec(
                        &json!({"scope":if unpaid{"local-role-escrow-unpaid"}else{"local-role-escrow-paid"},"partner":"cosigner","job":id,"digest":draft.digest,"jobHash":hex::encode(sha2::Sha256::digest(bytes)),"verifiedAt":at,"tipHeight":TIP}),
                    )?,
                )?;
                request["job"] = json!(id);
                request["partner"] = json!("cosigner");
                request["admission"] = json!(token);
                run(&h, serde_json::from_value(request)?)
            };
            let a = call(primary, json!({"action":"commit"}))?;
            let b = call("cosigner", json!({"action":"commit"}))?;
            let commitments = BTreeMap::from([
                (
                    a["signer"]
                        .as_str()
                        .ok_or_else(|| anyhow!("missing signer"))?,
                    a["commitment"].clone(),
                ),
                (
                    b["signer"]
                        .as_str()
                        .ok_or_else(|| anyhow!("missing signer"))?,
                    b["commitment"].clone(),
                ),
            ]);
            let p = call(
                primary,
                json!({"action":"package","commitments":commitments}),
            )?;
            let x = call(primary, json!({"action":"share","package":p["package"]}))?;
            let y = call("cosigner", json!({"action":"share","package":p["package"]}))?;
            let shares = BTreeMap::from([
                (
                    a["signer"]
                        .as_str()
                        .ok_or_else(|| anyhow!("missing signer"))?,
                    x["share"].clone(),
                ),
                (
                    b["signer"]
                        .as_str()
                        .ok_or_else(|| anyhow!("missing signer"))?,
                    y["share"].clone(),
                ),
            ]);
            let request = json!({"action":"finish","package":p["package"],"shares":shares});
            let signed = call(primary, request.clone())?;
            let path = case.join(primary).join(format!("finished-{id}.bin"));
            let bytes = private(&path)?;
            assert_eq!(call(primary, request)?["txid"], signed["txid"]);
            assert_eq!(private(&path)?, bytes);
            assert!(call("cosigner", json!({"action":"share","package":"00"})).is_err());
            let journal = SigningJournal::open(&case.join("cosigner/decisions"))?;
            assert!(
                journal
                    .reserve_or_resume_escrow(
                        &draft.nullifier,
                        if unpaid {
                            "settled-refund"
                        } else {
                            "unsettled-claim"
                        },
                        &draft.digest
                    )
                    .is_err()
            );
            assert!(!case.join("cosigner/receiver.json").exists());
        }
        Ok(())
    })();
    let _ = fs::remove_dir_all(home);
    result
}
