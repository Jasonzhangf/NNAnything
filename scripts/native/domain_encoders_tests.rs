use crate::domain_encoders::*;
use crate::{film, nnbin};
use serde_json::{json, Value};
use std::fs;

fn observation() -> Value {
    json!({"anchor_id":"a","candidates":[
        {"id":"a","role_bits":1,"container_id":"document","legal_ops":["click"],"box":[0.1,0.1,0.2,0.2],"attrs":[1.0,null]},
        {"id":"b","role_bits":2,"container_id":"document","legal_ops":["click"],"box":[0.6,0.2,0.1,0.1],"attrs":[2.0]}
    ]})
}

#[test]
fn three_domains_have_fixed_dimensions_missingness_and_anchor_locality() {
    for domain in [Domain::Cli, Domain::Browser, Domain::ComputerUse] {
        let (x,g)=encode(domain,&observation(),&json!({"goal_roles":1,"intent":"select"})).unwrap();
        assert_eq!(x.len(),nnbin::INPUT_DIM); assert_eq!(g.len(),nnbin::COND_DIM);
        assert_eq!(x[X_MISSING_ANCHOR],0.0);
        assert_eq!(x[X_MISSING_FIELDS],1.0,"unmeasured attribute must raise the explicit missing bit");
    }
    let mut obs = observation();
    for id in ["c", "d", "e"] {
        obs["candidates"].as_array_mut().unwrap().push(json!({"id":id,"box":[0.3,0.3,0.1,0.1]}));
    }
    let features = |obs: &Value| encode(Domain::Cli, obs, &json!({})).unwrap().0;
    let a = features(&obs);
    obs["anchor_id"] = json!("b");
    let b = features(&obs);
    assert_ne!(&a[..16], &b[..16]);
    assert_eq!(&a[16..42], &b[16..42]);
}

#[test]
fn explicit_mask_controls_anchor_and_pool_without_exposing_hidden_values() {
    for domain in [Domain::Cli, Domain::Browser, Domain::ComputerUse] {
        let mut obs = observation();
        obs["candidates"][0]["attrs"] = json!([7, 0]);
        obs["candidates"][0]["missing_mask"] = json!([false, false]);
        let features = |o: &Value| encode(domain, o, &json!({})).unwrap().0;
        let measured = features(&obs);
        assert_eq!((measured[42], measured[53], measured[35]), (7., 0., 0.));
        obs["candidates"][0]["missing_mask"][0] = json!(true);
        let masked = features(&obs);
        assert_eq!((masked[42], masked[53], masked[35]), (0., 1., 1.));
        obs["candidates"][0]["attrs"][0] = Value::Null;
        assert_eq!(features(&obs), masked);
        obs["candidates"][0]["missing_mask"] = json!([true]);
        assert!(encode(domain, &obs, &json!({})).is_err());
    }
}

#[test]
fn request_per_reference_100_permutations() {
    let mut obs = observation();
    for (i, id) in ["c", "d", "e"].iter().enumerate() {
        obs["candidates"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":id,"box":[0.3,0.3,0.1,0.1],"attrs":[3+i]}));
    }
    // Sample nonidentity factoradic ranks without replacement, reproducibly.
    let mut ranks: Vec<usize> = (1..120).collect();
    let mut seed = 0x5eed_1234_abcd_0001u64;
    for i in (1..ranks.len()).rev() {
        seed = seed
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        ranks.swap(i, (seed >> 33) as usize % (i + 1));
    }
    obs["candidates"][1]["attrs"] = json!([2.0, 0.0]);
    for domain in ["cli", "browser", "computer-use"] {
        let make = |o: &Value| {
            let refs: Vec<_> = o["candidates"]
                .as_array()
                .unwrap()
                .iter()
                .map(|r| json!({"candidate_ref":r["id"]}))
                .collect();
            let m = json!({"domain":domain,"groups":[],"parent_manifest_groups":[],"anchor_groups":[{"id":"g","partition":"anchor","source_family":"f","binary_sha256":"a".repeat(64),"evidence_anchor_sha":"b".repeat(if domain=="cli" {40} else {64}),"observation":o,"intent":{"goal_roles":1},"gold":["a"],"candidates":refs}]});
            let req = generate_request(&m, &json!({})).unwrap();
            req["groups"][0]["candidates"]
                .as_array()
                .unwrap()
                .iter()
                .map(|r| {
                    (
                        r["candidate_ref"].as_str().unwrap().to_owned(),
                        r["x"].clone(),
                    )
                })
                .collect::<std::collections::BTreeMap<_, _>>()
        };
        let baseline = make(&obs);
        assert_eq!(baseline.len(), 5);
        for (k, x) in &baseline {
            assert_eq!(x.as_array().unwrap().len(), 64);
            assert_eq!(
                baseline.values().filter(|v| *v == x).count(),
                1,
                "{domain} {k}"
            );
        }
        assert_ne!(
            baseline["a"].as_array().unwrap()[..16],
            baseline["b"].as_array().unwrap()[..16]
        );
        let mut seen = std::collections::BTreeSet::new();
        assert_eq!(baseline["a"][54], json!(1.0), "null attribute");
        assert_eq!(baseline["b"][54], json!(0.0), "measured zero");
        assert_eq!(baseline["c"][54], json!(1.0), "absent attribute");
        for &rank in ranks.iter().take(100) {
            let mut p = obs.clone();
            let rows = p["candidates"].as_array_mut().unwrap();
            let mut n = rank;
            for i in (2..=rows.len()).rev() {
                rows.swap(i - 1, i - 1 - n % i);
                n /= i;
            }
            assert!(seen.insert(p.to_string()));
            assert_eq!(make(&p), baseline, "{domain} rank {rank}");
        }
    }
}

#[test]
fn own_attributes_distinguish_missing_zero_and_measured_with_pool_missing() {
    let mut obs = observation();
    obs["candidates"][1]["attrs"] = json!([null]);
    let mut own = |value: Value| {
        obs["candidates"][0]["attrs"] = json!([value]);
        encode(Domain::Browser, &obs, &json!({})).unwrap().0[42..].to_vec()
    };
    let zero = own(json!(0));
    assert_ne!(zero, own(Value::Null));
    assert_ne!(zero, own(json!(1)));
    assert_eq!(zero[11], 0.0);
    assert_eq!(&zero[12..], &[1.0; 10]);
}

#[test]
fn same_attrs_distinguish_role_bits_and_norm_box_independently() {
    let base = observation();
    let mut role = base.clone();
    role["candidates"][0]["role_bits"] = json!(2);
    let mut geometry = base.clone();
    geometry["candidates"][0]["box"][0] = json!(0.3);
    for domain in [Domain::Cli, Domain::Browser, Domain::ComputerUse] {
        let features = |obs: &Value| encode(domain, obs, &json!({"goal_roles":1})).unwrap().0;
        let x = features(&base);
        let r = features(&role);
        let b = features(&geometry);
        assert_ne!(x[crate::reason_ir::SLOT_SCHEMA_COVERAGE], r[crate::reason_ir::SLOT_SCHEMA_COVERAGE]);
        assert_ne!(x[crate::reason_ir::SLOT_RIGHT_DISTANCE], b[crate::reason_ir::SLOT_RIGHT_DISTANCE]);
        assert_eq!(&x[42..], &r[42..]);
        assert_eq!(&x[42..], &b[42..]);
    }
}

// Contract property: a different raw Goal must give a different 16-dim FiLM condition built only
// from the caller's original intent. The paired-training behaviour "Goal flip turns Top-1 with
// 100% rate on trained FiLM weights" is a stage-two training gate that is NOT evaluated here
// (currently unassessed); this test never fabricates that pass.
#[test]
fn goal_flip_changes_condition_and_film_decision() {
    let (x,g0)=encode(Domain::Cli,&observation(),&json!({"goal_roles":1,"intent":"select"})).unwrap();
    let (_,g1)=encode(Domain::Cli,&observation(),&json!({"goal_roles":2,"intent":"select"})).unwrap();
    assert_eq!(g0.len(),nnbin::COND_DIM); assert_eq!(g1.len(),nnbin::COND_DIM);
    assert_ne!(g0,g1);
    assert_eq!(g0[0],1.0); assert_eq!(g1[1],1.0);
    // Zero leakage: gold / allowed / candidate_ref in the intent cannot move g.
    let (_,leak)=encode(Domain::Cli,&observation(),&json!({"goal_roles":1,"intent":"select","gold":["a"],"allowed":true,"candidate_ref":"a"})).unwrap();
    assert_eq!(g0,leak);
    // Necessary condition for FiLM to act: with goal-conditioned weights, g must move the score.
    let mut m=nnbin::create_xavier_model(4,"test","v2");
    m.format_version=nnbin::FORMAT_VERSION_V2; m.cond_dim=16; m.film_flags=nnbin::FILM_FLAG_L1|nnbin::FILM_FLAG_L2;
    m.wg1=vec![0.0;1024]; m.wb1=vec![0.0;1024]; m.bg1=vec![0.0;64]; m.bb1=vec![0.0;64];
    m.wg2=vec![0.0;1024]; m.wb2=vec![0.0;1024]; m.bg2=vec![0.0;64]; m.bb2=vec![0.0;64];
    m.w1=vec![0.0;4096]; m.b1=vec![0.0;64]; m.w2=vec![0.0;4096]; m.b2=vec![0.0;64]; m.wout=vec![0.0;64]; m.bout=0.0;
    m.w1[0]=1.0; m.wg1[0]=2.0; m.w2[0]=1.0; m.wg2[0]=2.0; m.wout[0]=1.0;
    let mut xa=x; xa[0]=1.0;
    let score=|v:&[f64;64],g:&[f64;16]| film::forward_raw(&m,v,g).unwrap();
    assert_ne!(score(&xa,&g0),score(&xa,&g1));
}

#[test]
fn digest_is_computed_from_implementation_bytes_and_changes_with_bytes() {
    // The encoder id hashes the encoder implementation file, never this test file.
    let bytes=fs::read(concat!(env!("CARGO_MANIFEST_DIR"),"/domain_encoders.rs")).unwrap();
    let id=encoder_id(Domain::Cli);
    assert_eq!(id.implementation_sha256,crate::sha256::sha256_hex(&bytes));
    assert_ne!(crate::sha256::sha256_hex(&bytes),crate::sha256::sha256_hex(&[bytes.as_slice(),b"change"].concat()));
}

#[test]
fn evidence_anchor_sha_follows_domain_at_both_consumers() {
    for (domain, len, wrong_len) in [("browser", 64, 40), ("computer-use", 64, 40), ("cli", 40, 64)] {
        let anchor = "Ab".repeat(len / 2);
        let mut manifest = json!({
            "domain": domain, "groups": [], "parent_manifest_groups": [],
            "anchor_groups": [{
                "id": "a", "partition": "anchor", "source_family": "f",
                "binary_sha256": "a".repeat(64), "evidence_anchor_sha": anchor,
                "observation": observation(), "intent": {"goal_roles": 1}, "gold": ["a"],
                "candidates": [{"candidate_ref":"a"}, {"candidate_ref":"b"}]
            }]
        });
        let mut request = generate_request(&manifest, &json!({})).unwrap();
        let rows = &request["groups"][0]["candidates"];
        assert_ne!(rows[0]["x"], rows[1]["x"]);
        assert_eq!(request["groups"][0]["evidence_anchor_sha"], anchor);
        crate::train_entry::groups(&request).unwrap();
        for bad in ["a".repeat(wrong_len), "z".repeat(len)] {
            manifest["anchor_groups"][0]["evidence_anchor_sha"] = json!(bad);
            request["groups"][0]["evidence_anchor_sha"] = json!(bad);
            assert_eq!(generate_request(&manifest, &json!({})).unwrap_err(), "INVALID_MANIFEST_SHA");
            assert_eq!(crate::train_entry::groups(&request).err().unwrap(), "MISSING_OR_INVALID_evidence_anchor_sha");
        }
        manifest["anchor_groups"][0]["evidence_anchor_sha"] = json!(anchor);
        request["groups"][0]["evidence_anchor_sha"] = json!(anchor);
        manifest["anchor_groups"][0]["binary_sha256"] = json!("a".repeat(40));
        request["groups"][0]["binary_sha256"] = json!("a".repeat(40));
        assert_eq!(generate_request(&manifest, &json!({})).unwrap_err(), "INVALID_MANIFEST_SHA");
        assert_eq!(crate::train_entry::groups(&request).err().unwrap(), "MISSING_OR_INVALID_binary_sha256");
    }
}

#[test]
fn encoder_has_no_gold_or_allowed_input_and_manifest_builder_rejects_forgery() {
    let (x,_)=encode(Domain::Cli,&json!({"gold":["a"],"allowed":true,"candidates":[]}),&json!({"intent":"x"})).unwrap();
    assert_eq!(x[X_MISSING_ANCHOR],1.0);
    let manifest=json!({"groups":[],"anchor_groups":[],"parent_manifest_groups":[],"domain":"cli"});
    assert_eq!(generate_request(&manifest,&json!({"is_replay":true})).unwrap_err(),"CALLER_DERIVED_FIELDS_FORBIDDEN");
    assert_eq!(generate_request(&manifest,&json!({})).unwrap_err(),"EMPTY_ANCHOR");
    let mut empty=manifest.clone(); empty["anchor_groups"]=json!([{"id":"a","partition":"anchor","source_family":"f","binary_sha256":"a","evidence_anchor_sha":"b","gold":[],"candidates":[{"candidate_ref":"x","gold":[]}]}]);
    assert_eq!(generate_request(&empty,&json!({})).unwrap_err(),"EMPTY_GOLD");
    let mut missing=manifest.clone(); missing["anchor_groups"]=json!([{"id":"a","partition":"anchor","source_family":"f","binary_sha256":"a","evidence_anchor_sha":"b","candidates":[{"candidate_ref":"x","gold":[]}]}]);
    assert_eq!(generate_request(&missing,&json!({})).unwrap_err(),"MISSING_GOLD");
}

#[test]
fn manifest_lineage_emits_both_family_granularities() {
    // A Browser family that keeps several groups and states under one family: the request must
    // carry the family as the partition granularity and the group as the group granularity.
    for key in ["group_family", "partition_family"] {
        let manifest=json!({"groups":[],"anchor_groups":[],"parent_manifest_groups":[],"domain":"cli"});
        assert_eq!(generate_request(&manifest,&json!({key:"forged"})).unwrap_err(),"CALLER_DERIVED_FIELDS_FORBIDDEN","key {key}");
    }
    let manifest=json!({
        "domain":"cli","groups":[],"parent_manifest_groups":[],
        "anchor_groups":[{
            "id":"f__6a","group_id":"f__6a","family_id":"f","partition":"anchor","source_family":"f",
            "binary_sha256":"a".repeat(64),"evidence_anchor_sha":"b".repeat(40),
            "observation":observation(),"intent":{"goal_roles":1},"gold":["a"],
            "candidates":[{"candidate_ref":"a"},{"candidate_ref":"b"}]
        }]
    });
    let request=generate_request(&manifest,&json!({})).unwrap();
    assert_eq!(request["groups"][0]["partition_family"],json!("f"));
    assert_eq!(request["groups"][0]["group_family"],json!("f__6a"));
    crate::train_entry::groups(&request).unwrap();
}

#[test]
fn browser_scope_separates_schema_from_intent_without_reinterpreting_legacy_bits() {
    let mut obs = observation();
    obs["candidates"][0]["role_bits"] = json!(4);
    let mut intent = json!({"version":"browser-search-scope-v1", "scope":"site",
        "goal_roles":16432, "schema_role_bits":4});
    let (x, g) = encode(Domain::Browser, &obs, &intent).unwrap();
    assert_eq!(x[0], 1.0);
    assert_eq!(g, std::array::from_fn(|i| f64::from([4, 5, 14].contains(&i))));
    intent.as_object_mut().unwrap().remove("schema_role_bits");
    assert!(encode(Domain::Browser, &obs, &intent).is_err());
    intent.as_object_mut().unwrap().remove("version");
    for domain in [Domain::Browser, Domain::Cli, Domain::ComputerUse] {
        let legacy = encode(domain, &obs, &intent).unwrap();
        assert_eq!(legacy.0[0], 0.0);
        let mut extra = intent.clone();
        extra["schema_role_bits"] = json!(4);
        assert_eq!(encode(domain, &obs, &extra).unwrap(), legacy);
    }
}

#[test]
#[ignore = "requires STATIC38_RAW pointing to the archived capture"]
fn browser_scope_static38_actual_states() {
    let path = std::env::var_os("STATIC38_RAW").expect("set STATIC38_RAW to archived static38/raw.json");
    let raw: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    let rows = raw["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 32);
    let mut pairs = std::collections::BTreeMap::new();
    for row in rows {
        let mut intent = row["request"].clone();
        intent["version"] = row["version"].clone();
        intent["goal_roles"] = row["goal_roles"].clone();
        intent["schema_role_bits"] = row["input"]["goal"]["schema_role_bits"].clone();
        let scope_bit = [("site", 14), ("document", 15)].into_iter()
            .find(|(s, _)| intent["scope"] == *s).unwrap().1;
        let mut obs = json!({"candidates":row["input"]["candidates"]});
        assert_eq!(obs["candidates"].as_array().unwrap().len(), 2);
        for c in obs["candidates"].as_array_mut().unwrap() {
            for (from, to) in [("cand_id", "id"), ("norm_box", "box"), ("attr_vec", "attrs")] {
                c[to] = c.as_object_mut().unwrap().remove(from).unwrap();
            }
        }
        let mut xs = std::collections::BTreeMap::new();
        for i in 0..2 {
            let id = obs["candidates"][i]["id"].clone();
            obs["anchor_id"] = id.clone();
            let (x, g) = encode(Domain::Browser, &obs, &intent).unwrap();
            assert_eq!(x[0], 1.0, "{} {id}", row["id"]);
            let candidate = &obs["candidates"][i];
            for j in 0..11 {
                let missing = candidate["missing_mask"][j].as_bool().unwrap();
                assert_eq!(x[53 + j], f64::from(missing));
                assert_eq!(x[42 + j], if missing { 0.0 } else { candidate["attrs"][j].as_f64().unwrap() });
            }
            assert_eq!(g, std::array::from_fn(|j| f64::from([4, 5, scope_bit].contains(&j))));
            for _ in 0..100 {
                obs["candidates"].as_array_mut().unwrap().reverse();
                assert_eq!(encode(Domain::Browser, &obs, &intent).unwrap(), (x, g));
            }
            xs.insert(id.as_str().unwrap().to_owned(), x);
        }
        assert_ne!(xs["a"], xs["b"]);
        let pair = pairs.entry(row["pair_id"].as_str().unwrap()).or_insert_with(std::collections::BTreeMap::new);
        assert!(pair.insert(scope_bit, xs).is_none());
    }
    assert_eq!(pairs.len(), 16);
    for pair in pairs.values() {
        assert_eq!(pair[&14], pair[&15]);
    }
}

#[test]
fn browser_reveal_slot_v1_goal_flip_and_permutation() {
    let obs = json!({
        "anchor_id": "el-search",
        "candidates": [
            {
                "id": "el-search",
                "role_bits": 1 << 8,
                "container_id": "header",
                "legal_ops": ["MOUSE_CLICK_AT"],
                "box": [0.70, 0.04, 0.05, 0.05],
                "attrs": [1.0, 0.0, 1.0, 1.0, 1.0],
                "missing_mask": [false, false, false, false, false]
            },
            {
                "id": "el-filter",
                "role_bits": 1 << 8,
                "container_id": "header",
                "legal_ops": ["MOUSE_CLICK_AT"],
                "box": [0.76, 0.04, 0.05, 0.05],
                "attrs": [0.0, 1.0, 1.0, 0.0, 1.0],
                "missing_mask": [false, false, false, false, false]
            }
        ]
    });
    let search_intent = json!({"version":"browser-reveal-slot-v1","schema_role_bits":1<<8,"goal_roles":1});
    let filter_intent = json!({"version":"browser-reveal-slot-v1","schema_role_bits":1<<8,"goal_roles":2});
    let (xs, gs) = encode(Domain::Browser, &obs, &search_intent).unwrap();
    let (xf, gf) = encode(Domain::Browser, &obs, &filter_intent).unwrap();
    assert_eq!(xs, xf);
    assert_ne!(gs, gf);
    assert_eq!(gs[0], 1.0);
    assert_eq!(gf[1], 1.0);
    let mut permuted = obs.clone();
    permuted["candidates"].as_array_mut().unwrap().reverse();
    assert_eq!(encode(Domain::Browser, &permuted, &search_intent).unwrap(), (xs, gs));
}
