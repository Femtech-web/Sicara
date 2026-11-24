//! One participant per invocation. Secret packages are returned only to its local
//! encrypted-state adapter; messages must use authenticated confidential transport.
use crate::frost::{
    self,
    keys::{EvenY, KeyPackage, PublicKeyPackage, dkg},
};
use anyhow::{Result, anyhow, ensure};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, io::Read};

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Request {
    stage: String,
    role: u16,
    state: Option<State>,
    round_one: Option<BTreeMap<u16, String>>,
    round_two: Option<BTreeMap<u16, String>>,
    client_seed: Option<String>,
    context: String,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct State {
    role: u16,
    stage: u8,
    secret: String,
    own_round_one: String,
    round_one: BTreeMap<u16, String>,
}
fn peers<T>(values: &BTreeMap<u16, T>, me: u16) -> Result<()> {
    ensure!(
        values.keys().copied().collect::<Vec<_>>()
            == (1..=3u16).filter(|x| *x != me).collect::<Vec<_>>(),
        "wrong DKG participants"
    );
    Ok(())
}
fn execute(r: Request) -> Result<serde_json::Value> {
    ensure!((1..=3).contains(&r.role), "invalid DKG role");
    ensure!(
        r.context.len() == 64 && r.context.bytes().all(|b| b.is_ascii_hexdigit()),
        "invalid enrollment context"
    );
    ensure!(
        r.client_seed.is_none() || r.role == 1 && r.stage == "finish",
        "client root sent to wrong role/phase"
    );
    let me = frost::Identifier::try_from(r.role)?;
    match r.stage.as_str() {
        "start" => {
            ensure!(
                r.state.is_none() && r.round_one.is_none() && r.round_two.is_none(),
                "unexpected DKG input"
            );
            let (secret, public) = dkg::part1(me, 3, 2, rand_core06::OsRng)?;
            let public = hex::encode(public.serialize()?);
            Ok(
                serde_json::json!({"state":State{role:r.role,stage:1,secret:hex::encode(secret.serialize()?),own_round_one:public.clone(),round_one:BTreeMap::new()},"roundOne":public}),
            )
        }
        "exchange" => {
            let s = r.state.ok_or_else(|| anyhow!("missing DKG state"))?;
            ensure!(
                s.stage == 1 && s.role == r.role && s.round_one.is_empty() && r.round_two.is_none(),
                "wrong DKG phase"
            );
            let round_one = r.round_one.ok_or_else(|| anyhow!("missing round one"))?;
            peers(&round_one, r.role)?;
            let packages = round_one
                .iter()
                .map(|(id, p)| {
                    Ok((
                        frost::Identifier::try_from(*id)?,
                        dkg::round1::Package::deserialize(&hex::decode(p)?)?,
                    ))
                })
                .collect::<Result<BTreeMap<_, _>>>()?;
            let secret = dkg::round1::SecretPackage::deserialize(&hex::decode(s.secret)?)?;
            let (next, outgoing) = dkg::part2(secret, &packages)?;
            let outgoing = outgoing
                .into_iter()
                .map(|(id, p)| {
                    let role = (1..=3u16)
                        .find(|n| frost::Identifier::try_from(*n).is_ok_and(|v| v == id))
                        .ok_or_else(|| anyhow!("unknown DKG recipient"))?;
                    Ok((role, hex::encode(p.serialize()?)))
                })
                .collect::<Result<BTreeMap<_, _>>>()?;
            Ok(
                serde_json::json!({"state":State{role:r.role,stage:2,secret:hex::encode(next.serialize()?),own_round_one:s.own_round_one,round_one},"roundTwo":outgoing}),
            )
        }
        "finish" => {
            let s = r.state.ok_or_else(|| anyhow!("missing DKG state"))?;
            ensure!(
                s.stage == 2 && s.role == r.role && r.round_one.is_none(),
                "wrong DKG phase"
            );
            peers(&s.round_one, r.role)?;
            let incoming = r.round_two.ok_or_else(|| anyhow!("missing round two"))?;
            peers(&incoming, r.role)?;
            let first = s
                .round_one
                .iter()
                .map(|(id, p)| {
                    Ok((
                        frost::Identifier::try_from(*id)?,
                        dkg::round1::Package::deserialize(&hex::decode(p)?)?,
                    ))
                })
                .collect::<Result<BTreeMap<_, _>>>()?;
            let second = incoming
                .iter()
                .map(|(id, p)| {
                    Ok((
                        frost::Identifier::try_from(*id)?,
                        dkg::round2::Package::deserialize(&hex::decode(p)?)?,
                    ))
                })
                .collect::<Result<BTreeMap<_, _>>>()?;
            let secret = dkg::round2::SecretPackage::deserialize(&hex::decode(s.secret)?)?;
            let (key, group) = dkg::part3(&secret, &first, &second)?;
            let even = group.has_even_y();
            let key: KeyPackage = key.into_even_y(Some(even));
            let group: PublicKeyPackage = group.into_even_y(Some(even));
            ensure!(
                key.identifier() == &me
                    && group.verifying_shares().get(&me) == Some(key.verifying_share()),
                "DKG result identity mismatch"
            );
            let mut result = serde_json::json!({"keyPackage":hex::encode(key.serialize()?),"group":hex::encode(group.serialize()?),"custodyKey":hex::encode(crate::ak(&group)?)});
            if r.role == 1 {
                let mut seed = hex::decode(
                    r.client_seed
                        .ok_or_else(|| anyhow!("client seed required"))?,
                )?;
                ensure!(seed.len() == 64, "invalid client seed");
                let mut derived = blake2b_simd::Params::new()
                    .hash_length(64)
                    .personal(b"SicaraLoanFvkV1_")
                    .to_state()
                    .update(&seed)
                    .update(r.context.as_bytes())
                    .finalize()
                    .as_bytes()
                    .to_vec();
                let account = 0u32.try_into().map_err(|_| anyhow!("invalid account"))?;
                let sk = orchard::keys::SpendingKey::from_zip32_seed(&derived, 1, account)?;
                let mut raw = orchard::keys::FullViewingKey::from(&sk).to_bytes();
                raw[..32].copy_from_slice(&crate::ak(&group)?);
                let viewing = orchard::keys::FullViewingKey::from_bytes(&raw)
                    .ok_or_else(|| anyhow!("viewing derivation rejected"))?;
                result["fvk"] = serde_json::json!(hex::encode(viewing.to_bytes()));
                seed.fill(0);
                derived.fill(0);
                raw.fill(0);
            }
            Ok(result)
        }
        _ => Err(anyhow!("unknown DKG stage")),
    }
}
pub(crate) fn command() -> Result<()> {
    let mut bytes = Vec::new();
    std::io::stdin().take(100_001).read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= 100_000, "oversized DKG input");
    let r = serde_json::from_slice(&bytes)?;
    let output = execute(r)?;
    bytes.fill(0);
    println!("{output}");
    Ok(())
}
