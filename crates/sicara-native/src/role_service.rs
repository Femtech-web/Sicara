//! Role-local native signing. No network or broadcast; only its own key is read.
#[path = "role_default.rs"]
mod default_role;
#[cfg(test)]
#[path = "role_escrow_tests.rs"]
mod escrow_tests;
use super::*;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    fs,
    io::{Read, Write},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
};

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Role {
    version: u8,
    role: String,
    mode: String,
    key_package: String,
    group: String,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Job {
    version: u8,
    id: String,
    mode: String,
    pczt: String,
    digest: String,
    nullifier: String,
    alpha: String,
    custody_key: String,
    expiry: u32,
    anchor: String,
    #[serde(default)]
    frozen: Option<FrozenDefault>,
    #[serde(default)]
    escrow_viewing: Option<String>,
    #[serde(default)]
    escrow_group: Option<String>,
    #[serde(default)]
    lender_public_key: Option<String>,
    #[serde(default)]
    minimum_zats: Option<u64>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    action: String,
    job: String,
    package: Option<String>,
    commitments: Option<BTreeMap<String, String>>,
    shares: Option<BTreeMap<String, String>>,
    admission: Option<String>,
    partner: Option<String>,
    authorization: Option<String>,
}
fn private(path: &Path) -> Result<Vec<u8>> {
    let m = fs::symlink_metadata(path)?;
    ensure!(
        m.is_file() && m.permissions().mode() & 0o077 == 0 && m.len() < 2_000_000,
        "unsafe role file"
    );
    Ok(fs::read(path)?)
}
fn save(path: &Path, value: impl AsRef<[u8]>) -> Result<()> {
    let mut f = fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(path)?;
    f.write_all(value.as_ref())?;
    f.sync_all()?;
    fs::File::open(
        path.parent()
            .ok_or_else(|| anyhow!("missing role directory"))?,
    )?
    .sync_all()?;
    Ok(())
}
fn directory(path: &Path) -> Result<()> {
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(path)?;
    Ok(())
}
fn load(
    home: &Path,
    job: &str,
    supplied: Option<Role>,
) -> Result<(Role, Job, KeyPackage, PublicKeyPackage, Pczt)> {
    ensure!(
        job.len() == 32 && job.bytes().all(|v| v.is_ascii_hexdigit()),
        "invalid role job"
    );
    let role: Role = match supplied {
        Some(role) => role,
        None => serde_json::from_slice(&private(&home.join("role.json"))?)?,
    };
    let j: Job = serde_json::from_slice(&private(&home.join("jobs").join(format!("{job}.json")))?)?;
    ensure!(
        role.version == 1
            && j.version == 1
            && j.id == job
            && (role.mode == j.mode
                || role.mode == "testnet-loan"
                    && [
                        "testnet-default",
                        "testnet-paid-return",
                        "testnet-escrow-paid",
                        "testnet-escrow-unpaid"
                    ]
                    .contains(&j.mode.as_str()))
            && [
                "offline-fixture",
                "testnet-default",
                "testnet-paid-return",
                "testnet-escrow-paid",
                "testnet-escrow-unpaid"
            ]
            .contains(&j.mode.as_str()),
        "role job mode mismatch"
    );
    let key = KeyPackage::deserialize(&hex::decode(&role.key_package)?)?;
    let group = PublicKeyPackage::deserialize(&hex::decode(&role.group)?)?;
    let expected = match role.role.as_str() {
        "client" => 1u16,
        "cosigner" => 2,
        "lender" => 3,
        _ => return Err(anyhow!("unknown signing role")),
    };
    ensure!(
        key.identifier() == &frost::Identifier::try_from(expected)?,
        "role key mismatch"
    );
    let pczt = Pczt::parse(&hex::decode(&j.pczt)?).map_err(|_| anyhow!("invalid role PCZT"))?;
    let e = effects(&pczt, &ak_from_key(crate::ak(&group)?)?)?;
    let nf = Option::<Nullifier>::from(Nullifier::from_bytes(&hex32(&j.nullifier)?))
        .ok_or_else(|| anyhow!("invalid job nullifier"))?;
    ensure!(
        (j.mode == "testnet-default" || e.returns_only(&nf))
            && j.custody_key == hex::encode(crate::ak(&group)?)
            && !e.plaintext_values_present
            && hex::encode(e.sighash) == j.digest
            && e.expiry == j.expiry
            && j.anchor == hex::encode(e.anchor.to_bytes()),
        "role effects rejected"
    );
    if j.mode == "testnet-default" {
        default_role::check(&j, &pczt, &e)?;
    }
    let mut correct_alpha = false;
    let mut valid_proof = false;
    inspect(&pczt, |b| {
        correct_alpha = b
            .actions()
            .iter()
            .filter(|a| {
                a.spend()
                    .alpha()
                    .is_some_and(|v| hex::encode(v.to_repr()) == j.alpha)
                    && a.spend().nullifier() == &nf
            })
            .count()
            == 1;
        let instances: Option<Vec<_>> = b
            .actions()
            .iter()
            .map(|a| {
                orchard::circuit::Instance::from_parts(
                    *b.anchor(),
                    a.cv_net().clone(),
                    *a.spend().nullifier(),
                    a.spend().rk().clone(),
                    *a.output().cmx(),
                    *b.flags(),
                )
            })
            .collect();
        valid_proof = instances.is_some_and(|i| {
            b.zkproof().as_ref().is_some_and(|p| {
                p.verify(&VerifyingKey::build(OrchardCircuitVersion::PostNu6_3), &i)
                    .is_ok()
            })
        });
    })?;
    ensure!(
        correct_alpha && valid_proof,
        "role proof/randomizer rejected"
    );
    Ok((role, j, key, group, pczt))
}
fn run(home: &Path, r: Request) -> Result<Value> {
    run_with_role(home, r, None, None)
}
fn run_with_role(
    home: &Path,
    r: Request,
    supplied: Option<Role>,
    lender_secret: Option<secp256k1::SecretKey>,
) -> Result<Value> {
    let (role, j, key, group, pinned_pczt) = load(home, &r.job, supplied)?;
    let partner = r.partner.as_deref().unwrap_or("cosigner");
    let escrow = matches!(
        j.mode.as_str(),
        "testnet-escrow-paid" | "testnet-escrow-unpaid"
    );
    let unpaid = j.mode == "testnet-escrow-unpaid";
    ensure!(
        !escrow || (partner == "cosigner" && j.expiry == 0 && j.frozen.is_none()),
        "escrow role or schedule mismatch"
    );
    ensure!(
        ["cosigner", "lender"].contains(&partner),
        "invalid return partner"
    );
    if j.mode != "offline-fixture" {
        let token = r
            .admission
            .as_deref()
            .ok_or_else(|| anyhow!("fresh live admission required"))?;
        ensure!(
            token.len() == 32 && token.bytes().all(|v| v.is_ascii_hexdigit()),
            "invalid live admission"
        );
        let a: Value = serde_json::from_slice(&private(
            &home.join("admissions").join(format!("{token}.json")),
        )?)?;
        let now = u64::try_from(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)?
                .as_millis(),
        )?;
        let at = a["verifiedAt"]
            .as_u64()
            .ok_or_else(|| anyhow!("missing admission timestamp"))?;
        ensure!(
            a["scope"]
                == if j.mode == "testnet-default" {
                    "local-role-default"
                } else if escrow {
                    if unpaid {
                        "local-role-escrow-unpaid"
                    } else {
                        "local-role-escrow-paid"
                    }
                } else {
                    "local-role-paid-return"
                }
                && a["partner"] == partner
                && a["job"] == j.id
                && a["digest"] == j.digest
                && a["jobHash"]
                    == hex::encode(sha2::Sha256::digest(private(
                        &home.join("jobs").join(format!("{}.json", j.id))
                    )?))
                && at <= now
                && now - at <= 30_000,
            "stale role admission"
        );
    } else {
        ensure!(r.admission.is_none(), "fixture cannot claim live authority");
    }
    if j.mode == "testnet-default" {
        let journal = SigningJournal::open(&home.join("loan-decisions"))?;
        let f = default_role::frozen(&j)?;
        match journal.frozen(&j.custody_key) {
            Ok(old) => ensure!(old == *f, "changed frozen default"),
            Err(_) => journal.reserve_default(f)?,
        }
        if r.action == "transparent" {
            return if lender_secret.is_some() {
                default_role::transparent_sealed(home, &role, &j, pinned_pczt, lender_secret)
            } else {
                default_role::transparent(home, &role, &j, pinned_pczt)
            };
        }
    }
    let ids = [
        frost::Identifier::try_from(if unpaid { 3u16 } else { 1u16 })?,
        frost::Identifier::try_from(if partner == "cosigner" { 2u16 } else { 3u16 })?,
    ];
    // The client selects its normal co-signer or the separately admitted lender
    // backup. Nonces and packages remain bound to the exact participant pair.
    ensure!(
        ids.contains(key.identifier()),
        "lender not permitted for this return route"
    );
    let binding = crate::threshold_session::Binding::new(
        &key,
        &group,
        &hex32(&j.digest)?,
        &hex32(&j.alpha)?,
        &ids,
    )?;
    let rounds = home.join("rounds").join(&j.id).join(partner);
    directory(&rounds)?;
    if j.mode == "testnet-paid-return" && j.expiry > 0 {
        let f = j
            .frozen
            .as_ref()
            .ok_or_else(|| anyhow!("missing live frozen loan"))?;
        ensure!(
            f.custody_key == j.custody_key
                && f.nullifier == j.nullifier
                && f.release_cutoff == j.expiry,
            "release loan changed"
        );
        let token = r
            .admission
            .as_deref()
            .ok_or_else(|| anyhow!("missing release admission"))?;
        let a: Value = serde_json::from_slice(&private(
            &home.join("admissions").join(format!("{token}.json")),
        )?)?;
        let tip = u32::try_from(
            a["tipHeight"]
                .as_u64()
                .ok_or_else(|| anyhow!("missing live signing height"))?,
        )?;
        SigningJournal::open(&home.join("loan-decisions"))?
            .reserve_or_resume_release(f, &j.digest, tip)?;
    }
    if escrow || j.mode == "offline-fixture" || j.mode == "testnet-paid-return" && j.expiry == 0 {
        SigningJournal::open(&home.join("decisions"))?.reserve_or_resume_escrow(
            &j.nullifier,
            if unpaid {
                "unsettled-claim"
            } else {
                "settled-refund"
            },
            &j.digest,
        )?;
    }
    let signer = hex::encode(key.identifier().serialize());
    match r.action.as_str() {
        "commit" => {
            ensure!(
                r.package.is_none() && r.commitments.is_none() && r.shares.is_none(),
                "unexpected commitment fields"
            );
            let c = crate::threshold_session::round_one(&rounds, &key, &binding)?;
            Ok(json!({"job":j.id,"signer":signer,"commitment":hex::encode(c.serialize()?)}))
        }
        "package" => {
            ensure!(
                role.role == if unpaid { "lender" } else { "client" }
                    && r.package.is_none()
                    && r.shares.is_none(),
                "only client builds package"
            );
            let raw = r
                .commitments
                .ok_or_else(|| anyhow!("commitments missing"))?;
            let c = raw
                .into_iter()
                .map(|(id, c)| {
                    Ok((
                        frost::Identifier::deserialize(&hex::decode(id)?)?,
                        frost::round1::SigningCommitments::deserialize(&hex::decode(c)?)?,
                    ))
                })
                .collect::<Result<BTreeMap<_, _>>>()?;
            ensure!(
                c.keys().copied().collect::<BTreeSet<_>>() == ids.into_iter().collect(),
                "wrong commitment participants"
            );
            Ok(
                json!({"job":j.id,"package":hex::encode(frost::SigningPackage::new(c,&hex32(&j.digest)?).serialize()?)}),
            )
        }
        "share" => {
            ensure!(
                r.commitments.is_none() && r.shares.is_none(),
                "unexpected share fields"
            );
            let p = frost::SigningPackage::deserialize(&hex::decode(
                r.package.ok_or_else(|| anyhow!("package missing"))?,
            )?)?;
            let s = crate::threshold_session::round_two(&rounds, &key, &binding, &p)?;
            Ok(json!({"job":j.id,"signer":signer,"share":hex::encode(s.serialize())}))
        }
        "finish" => {
            ensure!(
                role.role == if unpaid { "lender" } else { "client" } && r.commitments.is_none(),
                "only client can finish"
            );
            let package = frost::SigningPackage::deserialize(&hex::decode(
                r.package.ok_or_else(|| anyhow!("package missing"))?,
            )?)?;
            ensure!(
                package.message() == hex32(&j.digest)?.as_slice()
                    && package
                        .signing_commitments()
                        .keys()
                        .copied()
                        .collect::<BTreeSet<_>>()
                        == ids.into_iter().collect(),
                "finish package mismatch"
            );
            let shares = r
                .shares
                .ok_or_else(|| anyhow!("shares missing"))?
                .into_iter()
                .map(|(id, s)| {
                    Ok((
                        frost::Identifier::deserialize(&hex::decode(id)?)?,
                        frost::round2::SignatureShare::deserialize(&hex::decode(s)?)?,
                    ))
                })
                .collect::<Result<BTreeMap<_, _>>>()?;
            let alpha = Option::<pasta_curves::pallas::Scalar>::from(
                pasta_curves::pallas::Scalar::from_repr(hex32(&j.alpha)?),
            )
            .ok_or_else(|| anyhow!("invalid alpha"))?;
            let randomizer = frost::rerandomized::Randomizer::deserialize(&hex32(&j.alpha)?)?;
            let parameters = frost::rerandomized::RandomizedParams::from_randomizer(
                group.verifying_key(),
                randomizer,
            );
            let sig = frost::rerandomized::aggregate(&package, &shares, &group, &parameters)?
                .serialize()?;
            let full: LiveDraft =
                serde_json::from_slice(&private(&home.join(format!("draft-{}.json", j.id)))?)?;
            ensure!(
                full.digest == j.digest
                    && full.nullifier == j.nullifier
                    && full.redacted_pczt == j.pczt,
                "private client draft changed"
            );
            let receiver: Value = serde_json::from_slice(&private(&home.join("receiver.json"))?)?;
            let raw: [u8; 96] = hex::decode(
                receiver["fvk"]
                    .as_str()
                    .ok_or_else(|| anyhow!("missing private receiver"))?,
            )?
            .try_into()
            .map_err(|_| anyhow!("invalid receiver"))?;
            let fvk =
                FullViewingKey::from_bytes(&raw).ok_or_else(|| anyhow!("invalid receiver"))?;
            if j.mode == "testnet-default" {
                default_role::check(
                    &j,
                    &Pczt::parse(&hex::decode(&full.pczt)?)
                        .map_err(|_| anyhow!("invalid private default"))?,
                    &effects(&pinned_pczt, &ak_from_key(crate::ak(&group)?)?)?,
                )?;
            } else if full.release_cutoff > 0 {
                ensure!(j.expiry == full.release_cutoff, "release expiry changed");
                verify_release_destination(
                    &full,
                    &fvk,
                    j.minimum_zats.unwrap_or(100_000) + COLLATERAL_MARGIN,
                )?;
            } else {
                verify_escrow_destination(&full, &fvk, j.minimum_zats.unwrap_or(100_000))?;
            }
            let cached = home.join(format!("finished-{}.bin", j.id));
            let tx = if cached.exists() {
                let raw = private(&cached)?;
                let tx = Transaction::read(&raw[..], BranchId::Nu7)?;
                if j.mode == "testnet-default" {
                    default_role::verify_tx(&j, &tx)?;
                } else {
                    verify_client_transaction(&tx)?;
                    verify_shielded_digest(&tx, &j.digest)?;
                }
                tx
            } else {
                let pczt = Pczt::parse(&hex::decode(&full.pczt)?)
                    .map_err(|_| anyhow!("invalid private PCZT"))?;
                let pczt = if j.mode == "testnet-default" {
                    let t = Pczt::parse(&hex::decode(
                        r.authorization
                            .as_deref()
                            .ok_or_else(|| anyhow!("missing lender authorization"))?,
                    )?)
                    .map_err(|_| anyhow!("invalid lender authorization"))?;
                    ensure!(
                        effects(&t, &ak_from_key(crate::ak(&group)?)?)?.sighash
                            == hex32(&j.digest)?,
                        "lender effects changed"
                    );
                    pczt::roles::combiner::Combiner::new(vec![pczt, t])
                        .combine()
                        .map_err(|_| anyhow!("lender authorization merge rejected"))?
                } else {
                    pczt
                };
                let signed = low_level_signer::Signer::new(pczt)
                    .sign_ironwood_with::<SignError, _>(|_, b, modifiable| {
                        for a in b.actions_mut() {
                            if *a.spend().alpha() == Some(alpha) {
                                a.apply_signature(
                                    hex32(&j.digest).map_err(|_| SignError::NotUnderRk)?,
                                    redpallas::Signature::from(
                                        <[u8; 64]>::try_from(sig.clone())
                                            .map_err(|_| SignError::NotUnderRk)?,
                                    ),
                                )
                                .map_err(|_| SignError::NotUnderRk)?;
                            }
                        }
                        *modifiable &= !(0b0000_0001 | 0b0000_0010 | 0b1000_0000);
                        Ok(())
                    })
                    .map_err(|_| anyhow!("signature application rejected"))?
                    .finish();
                let tx = if j.mode == "testnet-default" {
                    let finalized = SpendFinalizer::new(signed)
                        .finalize_spends()
                        .map_err(|_| anyhow!("default finalization rejected"))?;
                    TransactionExtractor::new(finalized)
                        .with_orchard(&VerifyingKey::build(OrchardCircuitVersion::PostNu6_3))
                        .extract(rng())
                        .map_err(|_| anyhow!("default extraction rejected"))?
                } else {
                    finish(
                        signed,
                        None,
                        &VerifyingKey::build(OrchardCircuitVersion::PostNu6_3),
                    )?
                };
                if j.mode == "testnet-default" {
                    default_role::verify_tx(&j, &tx)?;
                } else {
                    verify_client_transaction(&tx)?;
                }
                save(&cached, serialize(&tx)?)?;
                tx
            };
            Ok(
                json!({"job":j.id,"txid":tx.txid().to_string(),"transactionVerified":true,"broadcastEnabled":false,"scope":j.mode}),
            )
        }
        _ => Err(anyhow!("unsupported role action")),
    }
}
pub(crate) fn command() -> Result<()> {
    let home = PathBuf::from(
        std::env::args()
            .nth(2)
            .ok_or_else(|| anyhow!("role home required"))?,
    );
    let mut bytes = Vec::new();
    std::io::stdin().take(200_001).read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= 200_000, "oversized role request");
    let request: Request = serde_json::from_slice(&bytes)?;
    println!("{}", run(&home, request)?);
    Ok(())
}
/// The sealed companion supplies only its own decrypted role over stdin.
/// Its journal remains on disk; this command cannot mint keys or broadcast.
pub(crate) fn sealed_command() -> Result<()> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Input {
        role: Role,
        request: Request,
        #[serde(default)]
        lender_seed: Option<String>,
        #[serde(default)]
        lender_context: Option<String>,
    }
    let home = PathBuf::from(
        std::env::args()
            .nth(2)
            .ok_or_else(|| anyhow!("role home required"))?,
    );
    let mut bytes = Vec::new();
    std::io::stdin().take(220_001).read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= 220_000, "oversized sealed round");
    let input: Input = serde_json::from_slice(&bytes)?;
    let lender_secret = if let Some(seed) = input.lender_seed {
        ensure!(
            input.role.role == "lender" && input.request.action == "transparent",
            "wrong sealed transparent role"
        );
        let mut decoded = hex::decode(seed)?;
        let secret = crate::companion_keys::lender_secret(
            &decoded,
            &input
                .lender_context
                .ok_or_else(|| anyhow!("missing lender context"))?,
        )?;
        decoded.fill(0);
        Some(secret)
    } else {
        ensure!(input.lender_context.is_none(), "unexpected lender context");
        None
    };
    let result = run_with_role(&home, input.request, Some(input.role), lender_secret)?;
    bytes.fill(0);
    println!("{result}");
    Ok(())
}

/// Prepare a synthetic note for independently enrolled keys. No key generation
/// or signing occurs here. Private draft/receiver stay in the client's directory.
pub(crate) fn enrolled_fixture_command() -> Result<()> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Input {
        group: String,
        fvk: String,
    }
    let home = PathBuf::from(
        std::env::args()
            .nth(2)
            .ok_or_else(|| anyhow!("client home required"))?,
    );
    let mut bytes = Vec::new();
    std::io::stdin().take(16_385).read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= 16_384, "oversized fixture input");
    let input: Input = serde_json::from_slice(&bytes)?;
    let group = PublicKeyPackage::deserialize(&hex::decode(input.group)?)?;
    let raw: [u8; 96] = hex::decode(input.fvk)?
        .try_into()
        .map_err(|_| anyhow!("wrong viewing material"))?;
    let custody =
        FullViewingKey::from_bytes(&raw).ok_or_else(|| anyhow!("invalid viewing material"))?;
    ensure!(
        custody.to_bytes()[..32] == crate::ak(&group)?,
        "viewing/group mismatch"
    );
    let note = note_to(custody.address_at(0u32, Scope::External), 100_000)?;
    let other = note_to(custody.address_at(0u32, Scope::External), 1)?;
    let tree = fixture_tree([&note, &other]);
    let d = prepare_live_escrow_return(ClientExit {
        custody: &custody,
        note,
        path: tree.paths[0].clone(),
        anchor: tree.anchor,
        return_to: custody.address_at(0u32, Scope::External),
        tip: TIP,
        expected: 100_000,
    })?;
    let id = hex::encode(&bytes32()?[..16]);
    let job = Job {
        minimum_zats: None,
        version: 1,
        id: id.clone(),
        mode: "offline-fixture".into(),
        pczt: d.redacted_pczt.clone(),
        digest: d.digest.clone(),
        nullifier: d.nullifier.clone(),
        alpha: d.alpha.clone(),
        custody_key: d.custody_key.clone(),
        expiry: 0,
        anchor: d.anchor.clone(),
        frozen: None,
        escrow_viewing: None,
        escrow_group: None,
        lender_public_key: None,
    };
    directory(&home.join("jobs"))?;
    save(
        &home.join("jobs").join(format!("{id}.json")),
        serde_json::to_vec(&job)?,
    )?;
    save(
        &home.join(format!("draft-{id}.json")),
        serde_json::to_vec(&d)?,
    )?;
    save(
        &home.join("receiver.json"),
        serde_json::to_vec(&json!({"fvk":hex::encode(custody.to_bytes())}))?,
    )?;
    bytes.fill(0);
    println!(
        "{}",
        json!({"job":job,"publicDepositsEnabled":false,"broadcastEnabled":false})
    );
    Ok(())
}

pub(crate) fn fixture_command() -> Result<()> {
    let home = PathBuf::from(
        std::env::args()
            .nth(2)
            .ok_or_else(|| anyhow!("fixture home required"))?,
    );
    ensure!(!home.exists(), "fixture directory exists");
    directory(&home)?;
    let (keys, group) = dkg_three()?;
    let custody = crate::client_fvk(&group)?;
    let receiver = FullViewingKey::from(&spending_key()?);
    let note = note_to(custody.address_at(0u32, Scope::External), 100_000)?;
    let other = note_to(custody.address_at(0u32, Scope::External), 1)?;
    let tree = fixture_tree([&note, &other]);
    let d = prepare_live_escrow_return(ClientExit {
        custody: &custody,
        note,
        path: tree.paths[0].clone(),
        anchor: tree.anchor,
        return_to: receiver.address_at(0u32, Scope::External),
        tip: TIP,
        expected: 100_000,
    })?;
    let id = hex::encode(&bytes32()?[..16]);
    for (i, name) in ["client", "cosigner", "lender"].into_iter().enumerate() {
        let p = home.join(name);
        directory(&p.join("jobs"))?;
        save(
            &p.join("role.json"),
            serde_json::to_vec(&Role {
                version: 1,
                role: name.into(),
                mode: "offline-fixture".into(),
                key_package: hex::encode(keys[i].serialize()?),
                group: hex::encode(group.serialize()?),
            })?,
        )?;
        save(
            &p.join("jobs").join(format!("{id}.json")),
            serde_json::to_vec(&Job {
                minimum_zats: None,
                version: 1,
                id: id.clone(),
                mode: "offline-fixture".into(),
                pczt: d.redacted_pczt.clone(),
                digest: d.digest.clone(),
                nullifier: d.nullifier.clone(),
                alpha: d.alpha.clone(),
                custody_key: d.custody_key.clone(),
                frozen: None,
                escrow_viewing: None,
                escrow_group: None,
                lender_public_key: None,
                expiry: 0,
                anchor: d.anchor.clone(),
            })?,
        )?;
    }
    save(
        &home.join(format!("client/draft-{id}.json")),
        serde_json::to_vec(&d)?,
    )?;
    save(
        &home.join("client/receiver.json"),
        serde_json::to_vec(&json!({"fvk":hex::encode(receiver.to_bytes())}))?,
    )?;
    save(
        &home.join("manifest.json"),
        serde_json::to_vec(
            &json!({"version":1,"job":id,"mode":"offline-fixture","independentOperators":false,"publicDepositsEnabled":false}),
        )?,
    )?;
    println!(
        "{}",
        json!({"state":"local-role-fixture-prepared","job":id,"broadcastEnabled":false,"publicDepositsEnabled":false})
    );
    Ok(())
}

#[cfg(test)]
mod live_round_tests {
    use super::*;
    #[test]
    fn default_and_paid_return_use_only_each_roles_share_and_resume_exact_bytes() -> Result<()> {
        let home = std::env::temp_dir().join(format!(
            "sicara-live-role-{}",
            hex::encode(&bytes32()?[..12])
        ));
        directory(&home)?;
        let result = (|| -> Result<()> {
            let (keys, group) = dkg_three()?;
            let (_, escrow_group) = dkg_three()?;
            let custody = crate::client_fvk(&group)?;
            let escrow = crate::client_fvk(&escrow_group)?;
            let receiver = FullViewingKey::from(&spending_key()?);
            let note = note_to(custody.address_at(0u32, Scope::External), 200000)?;
            let other = note_to(custody.address_at(0u32, Scope::External), 1)?;
            let tree = fixture_tree([&note, &other]);
            let secret = secp256k1::SecretKey::from_secret_bytes([3; 32])?;
            let public = secp256k1::PublicKey::from_secret_key(&secret);
            let outpoint = OutPoint::new([7; 32], 0);
            let (default, release) = prepare_live_lock(LiveLock {
                custody: &custody,
                note,
                path: tree.paths[0].clone(),
                anchor: tree.anchor,
                return_to: receiver.address_at(0u32, Scope::External),
                escrow_to: escrow.address_at(0u32, Scope::External),
                lender_public_key: public,
                lender_outpoint: outpoint.clone(),
                tip: TIP,
                maturity: TIP + 80,
                release_cutoff: TIP + 60,
                minimum: 100000,
            })?;
            let mut point = outpoint.hash().to_vec();
            point.extend_from_slice(&outpoint.n().to_le_bytes());
            let frozen = FrozenDefault {
                version: 1,
                custody_key: default.custody_key.clone(),
                nullifier: default.nullifier.clone(),
                digest: default.digest.clone(),
                lender_outpoint: hex::encode(sha2::Sha256::digest(point)),
                maturity: TIP + 80,
                release_cutoff: TIP + 60,
            };
            let names = ["client", "cosigner", "lender"];
            for (i, name) in names.iter().enumerate() {
                let h = home.join(name);
                directory(&h.join("jobs"))?;
                directory(&h.join("admissions"))?;
                save(
                    &h.join("role.json"),
                    serde_json::to_vec(&Role {
                        version: 1,
                        role: (*name).into(),
                        mode: "testnet-loan".into(),
                        key_package: hex::encode(keys[i].serialize()?),
                        group: hex::encode(group.serialize()?),
                    })?,
                )?;
            }
            save(
                &home.join("lender/transparent.json"),
                serde_json::to_vec(&json!({"secretKey":hex::encode(secret.to_secret_bytes())}))?,
            )?;
            save(
                &home.join("client/receiver.json"),
                serde_json::to_vec(&json!({"fvk":hex::encode(receiver.to_bytes())}))?,
            )?;
            for (label, draft) in [("default", default), ("return", release)] {
                let id = if label == "default" {
                    "11".repeat(16)
                } else {
                    "22".repeat(16)
                };
                let mode = if label == "default" {
                    "testnet-default"
                } else {
                    "testnet-paid-return"
                };
                for name in names {
                    let h = home.join(name);
                    let j = Job {
                        minimum_zats: None,
                        version: 1,
                        id: id.clone(),
                        mode: mode.into(),
                        pczt: draft.redacted_pczt.clone(),
                        digest: draft.digest.clone(),
                        nullifier: draft.nullifier.clone(),
                        alpha: draft.alpha.clone(),
                        custody_key: draft.custody_key.clone(),
                        expiry: if label == "default" { 0 } else { TIP + 60 },
                        anchor: draft.anchor.clone(),
                        frozen: Some(frozen.clone()),
                        escrow_viewing: Some(hex::encode(escrow.to_bytes())),
                        escrow_group: Some(hex::encode(escrow_group.serialize()?)),
                        lender_public_key: Some(hex::encode(public.serialize())),
                    };
                    let bytes = serde_json::to_vec(&j)?;
                    save(&h.join("jobs").join(format!("{id}.json")), &bytes)?;
                    // Unit-test admission only; production HTTP independently verifies both chains.
                    let at = u64::try_from(
                        std::time::SystemTime::now()
                            .duration_since(std::time::UNIX_EPOCH)?
                            .as_millis(),
                    )?;
                    let partner = if name == "lender" {
                        "lender"
                    } else {
                        "cosigner"
                    };
                    save(
                        &h.join("admissions").join(format!("{}.json", id.clone())),
                        serde_json::to_vec(
                            &json!({"scope":if label=="default"{"local-role-default"}else{"local-role-paid-return"},"partner":partner,"job":id,"digest":draft.digest,"jobHash":hex::encode(sha2::Sha256::digest(bytes)),"verifiedAt":at,"tipHeight":TIP}),
                        )?,
                    )?;
                }
                save(
                    &home.join(format!("client/draft-{id}.json")),
                    serde_json::to_vec(&draft)?,
                )?;
                let call = |name: &str, mut r: Value| -> Result<Value> {
                    r["job"] = json!(id);
                    let token = hex::encode(&bytes32()?[..16]);
                    let h = home.join(name);
                    let mut admission: Value = serde_json::from_slice(&private(
                        &h.join("admissions").join(format!("{}.json", id.clone())),
                    )?)?;
                    admission["verifiedAt"] = json!(u64::try_from(
                        std::time::SystemTime::now()
                            .duration_since(std::time::UNIX_EPOCH)?
                            .as_millis()
                    )?);
                    save(
                        &h.join("admissions").join(format!("{token}.json")),
                        serde_json::to_vec(&admission)?,
                    )?;
                    r["admission"] = json!(token);
                    r["partner"] = json!(if name == "lender" {
                        "lender"
                    } else {
                        "cosigner"
                    });
                    run(&home.join(name), serde_json::from_value(r)?)
                };
                let a = call("client", json!({"action":"commit"}))?;
                let b = call("cosigner", json!({"action":"commit"}))?;
                let ai = a["signer"]
                    .as_str()
                    .ok_or_else(|| anyhow!("missing client"))?;
                let bi = b["signer"]
                    .as_str()
                    .ok_or_else(|| anyhow!("missing cosigner"))?;
                let p = call(
                    "client",
                    json!({"action":"package","commitments":{ai:a["commitment"],bi:b["commitment"]}}),
                )?;
                let left = call("client", json!({"action":"share","package":p["package"]}))?;
                let right = call("cosigner", json!({"action":"share","package":p["package"]}))?;
                assert!(call("cosigner", json!({"action":"share","package":"00"})).is_err());
                let authorization = if label == "default" {
                    call("lender", json!({"action":"transparent"}))?["authorization"].clone()
                } else {
                    Value::Null
                };
                let request = json!({"action":"finish","package":p["package"],"shares":{ai:left["share"],bi:right["share"]},"authorization":authorization});
                let first = call("client", request.clone())?;
                let packet = private(&home.join(format!("client/finished-{id}.bin")))?;
                let resumed = call("client", request)?;
                assert_eq!(first, resumed);
                assert_eq!(
                    packet,
                    private(&home.join(format!("client/finished-{id}.bin")))?
                );
                assert_eq!(first["scope"], mode);
                assert_eq!(first["transactionVerified"], true);
                for name in ["cosigner", "lender"] {
                    assert!(!home.join(name).join("receiver.json").exists());
                    assert!(!home.join(name).join(format!("draft-{id}.json")).exists());
                }
            }
            Ok(())
        })();
        std::fs::remove_dir_all(home)?;
        result
    }
}
