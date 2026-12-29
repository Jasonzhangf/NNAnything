// Signed semantic contracts per domain (spec: `R/r1r2-0005/spec.md` §2.1-§2.4, §3.4).
//
// This table is the only place that declares the expected semantic contract of a domain. The
// signature columns are filled by the semantic-contract owner; an empty string means unsigned,
// which is reported as a named missing key (`contract_version_unavailable` /
// `graph_topology_unavailable` in `flywheel_core::COMPATIBILITY_RULES`), never as a value, never
// as a sentinel and never as a pass.
//
// The digest material is the raw byte content of table files that already exist in this repo,
// taken with `include_bytes!` so it is fixed at compile time and reads nothing at run time. The
// canonical token is `contract_id@contract_version#digest`; any empty field yields the empty
// expected token (no half token).
//
// No consumer is wired in this module: `flywheel.rs`, `browser_flywheel.rs` and `train_entry.rs`
// compatibility wiring is a separate authorized block.

use crate::sha256::sha256_hex;

/// Separator used inside `digest_material` for a multi-file contract (spec §2.2).
pub const MATERIAL_SEPARATOR: char = '\x1e';
/// Record separator used by the multi-file digest form (spec §2.2).
const RECORD_SEPARATOR: char = '\x1f';

pub struct SemanticContractRow {
    pub contract_domain: &'static str,
    pub request_domain: &'static str,
    pub contract_id: &'static str,
    pub contract_version: &'static str,
    pub digest: &'static str,
    pub digest_material: &'static str,
    pub signed_by: &'static str,
    pub topology_digest: &'static str,
    pub topology_signed_by: &'static str,
}

/// Fixed three rows, order `nn-code`, `nn-browser`, `nn-computer`.
///
/// `contract_id`/`contract_version`/`digest`/`signed_by` and the two topology columns stay empty
/// until the owner signs them: no encoder version, format version, graph file version or package
/// version is an authority for these fields (ruling §0.2). `digest_material` lists the candidate
/// material files pending owner sign-off (spec §2.2).
pub const SEMANTIC_CONTRACTS: &[SemanticContractRow] = &[
    SemanticContractRow {
        contract_domain: "nn-code",
        request_domain: "cli",
        contract_id: "",
        contract_version: "",
        digest: "",
        digest_material: "scripts/native/table_policy.rs",
        signed_by: "",
        topology_digest: "",
        topology_signed_by: "",
    },
    SemanticContractRow {
        contract_domain: "nn-browser",
        request_domain: "browser",
        contract_id: "",
        contract_version: "",
        digest: "",
        digest_material: "scripts/native/browser_tables.rs",
        signed_by: "",
        topology_digest: "",
        topology_signed_by: "",
    },
    SemanticContractRow {
        contract_domain: "nn-computer",
        request_domain: "computer-use",
        contract_id: "",
        contract_version: "",
        digest: "",
        digest_material: "lib/adapters/computer-use/operations.json\x1escripts/native/computer_ir.rs",
        signed_by: "",
        topology_digest: "",
        topology_signed_by: "",
    },
];

/// Linear lookup over the table, same shape as `domain_encoders::domain_of`.
pub fn contract_for(request_domain: &str) -> Option<&'static SemanticContractRow> {
    SEMANTIC_CONTRACTS
        .iter()
        .find(|row| row.request_domain == request_domain)
}

/// Byte source for one `digest_material` entry. Paths are repo-relative and fixed literals.
struct MaterialFile {
    rel_path: &'static str,
    bytes: &'static [u8],
}

const MATERIAL_FILES: &[MaterialFile] = &[
    MaterialFile {
        rel_path: "scripts/native/table_policy.rs",
        bytes: include_bytes!("table_policy.rs"),
    },
    MaterialFile {
        rel_path: "scripts/native/browser_tables.rs",
        bytes: include_bytes!("browser_tables.rs"),
    },
    MaterialFile {
        rel_path: "lib/adapters/computer-use/operations.json",
        bytes: include_bytes!("../../lib/adapters/computer-use/operations.json"),
    },
    MaterialFile {
        rel_path: "scripts/native/computer_ir.rs",
        bytes: include_bytes!("computer_ir.rs"),
    },
];

fn material_bytes(rel_path: &str) -> Option<&'static [u8]> {
    MATERIAL_FILES
        .iter()
        .find(|file| file.rel_path == rel_path)
        .map(|file| file.bytes)
}

/// `digest_material` split into its canonical-order paths.
pub fn material_paths(row: &SemanticContractRow) -> Vec<&'static str> {
    row.digest_material
        .split(MATERIAL_SEPARATOR)
        .filter(|path| !path.is_empty())
        .collect()
}

fn compose_single(records: &[(&'static str, String)]) -> Option<String> {
    records.first().map(|(_, hex)| hex.clone())
}

fn compose_records(records: &[(&'static str, String)]) -> Option<String> {
    let body: String = records
        .iter()
        .map(|(path, hex)| format!("{path}{RECORD_SEPARATOR}{hex}\n"))
        .collect();
    Some(sha256_hex(body.as_bytes()))
}

/// Digest form selection as table data (single material vs. multi material, spec §2.2).
struct DigestForm {
    single_material: bool,
    compose: fn(&[(&'static str, String)]) -> Option<String>,
}

const DIGEST_FORMS: &[DigestForm] = &[
    DigestForm {
        single_material: true,
        compose: compose_single,
    },
    DigestForm {
        single_material: false,
        compose: compose_records,
    },
];

fn digest_form(material_count: usize) -> &'static DigestForm {
    DIGEST_FORMS
        .iter()
        .find(|form| form.single_material == (material_count == 1))
        .unwrap_or(&DIGEST_FORMS[1])
}

/// Recompute the digest from the current material bytes. Read-only: it never writes a signature.
/// `None` when the row has no material or a material path is not in `MATERIAL_FILES`.
pub fn computed_digest(row: &SemanticContractRow) -> Option<String> {
    let records: Option<Vec<(&'static str, String)>> = material_paths(row)
        .into_iter()
        .map(|path| material_bytes(path).map(|bytes| (path, sha256_hex(bytes))))
        .collect();
    let records = records?;
    (digest_form(records.len()).compose)(&records)
}

/// Canonical expected token `contract_id@contract_version#digest`, empty when any field is empty.
pub fn contract_token(row: &SemanticContractRow) -> String {
    [row.contract_id, row.contract_version, row.digest]
        .iter()
        .all(|field| !field.is_empty())
        .then(|| format!("{}@{}#{}", row.contract_id, row.contract_version, row.digest))
        .unwrap_or_default()
}

/// Expected token for a request domain; empty when the domain has no row or the row is unsigned.
pub fn expected_contract_token(request_domain: &str) -> String {
    contract_for(request_domain)
        .map(contract_token)
        .unwrap_or_default()
}

/// Expected graph topology digest for a request domain; empty when unsigned.
pub fn expected_topology_digest(request_domain: &str) -> &'static str {
    contract_for(request_domain)
        .map(|row| row.topology_digest)
        .unwrap_or("")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn table_holds_the_three_ruled_domains_in_order() {
        let domains: Vec<(&str, &str)> = SEMANTIC_CONTRACTS
            .iter()
            .map(|row| (row.contract_domain, row.request_domain))
            .collect();
        assert_eq!(
            domains,
            vec![
                ("nn-code", "cli"),
                ("nn-browser", "browser"),
                ("nn-computer", "computer-use"),
            ]
        );
    }

    #[test]
    fn unsigned_rows_yield_no_expected_token_and_no_topology() {
        for row in SEMANTIC_CONTRACTS {
            assert!(contract_token(row).is_empty(), "{}", row.contract_domain);
            assert!(expected_contract_token(row.request_domain).is_empty());
            assert!(expected_topology_digest(row.request_domain).is_empty());
            assert!(row.signed_by.is_empty());
            assert!(row.topology_signed_by.is_empty());
        }
    }

    #[test]
    fn digest_recompute_covers_every_material_path() {
        // Keep the oracle paths independent of both production material tables. Read the
        // source files from disk so changes to legitimate material do not require a new signature.
        let fixtures: &[(&str, &[&str])] = &[
            ("cli", &["scripts/native/table_policy.rs"]),
            ("browser", &["scripts/native/browser_tables.rs"]),
            (
                "computer-use",
                &[
                    "lib/adapters/computer-use/operations.json",
                    "scripts/native/computer_ir.rs",
                ],
            ),
        ];
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let declared_paths: Vec<_> = SEMANTIC_CONTRACTS
            .iter()
            .map(|row| (row.request_domain, material_paths(row)))
            .collect();
        let expected_paths: Vec<_> = fixtures
            .iter()
            .map(|(domain, paths)| (*domain, paths.to_vec()))
            .collect();
        assert_eq!(declared_paths, expected_paths);
        assert_eq!(
            MATERIAL_FILES.iter().map(|file| file.rel_path).collect::<Vec<_>>(),
            fixtures.iter().flat_map(|(_, paths)| paths.iter().copied()).collect::<Vec<_>>()
        );

        for (domain, paths) in fixtures {
            let hashes: Vec<_> = paths
                .iter()
                .map(|path| {
                    let bytes = std::fs::read(root.join(path)).expect(path);
                    sha256_hex(&bytes)
                })
                .collect();
            // Spec §2.2: one file uses its raw-byte hash; multiple files hash ordered
            // path + US + hex + LF records. Do not call the production compose helpers.
            let expected = (paths.len() == 1)
                .then(|| hashes[0].clone())
                .unwrap_or_else(|| {
                    let records: String = paths
                        .iter()
                        .zip(&hashes)
                        .map(|(path, hex)| format!("{path}\x1f{hex}\n"))
                        .collect();
                    sha256_hex(records.as_bytes())
                });
            let row = contract_for(domain).expect(domain);
            let digest = computed_digest(row).expect(domain);
            assert_eq!(digest.len(), 64);
            assert!(digest.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
            assert_eq!(digest, expected, "{domain}");
        }
        let cli = contract_for("cli").expect("cli row");
        assert_eq!(
            computed_digest(cli).as_deref(),
            // SHA-256 of the raw scripts/native/table_policy.rs blob at 6fe139a.
            Some("74eee6dd0b353232836c929c05ac97ed67f8585aa55da1a13b83a9f4b08081e4")
        );
    }

    #[test]
    fn unknown_domain_has_no_row() {
        assert!(contract_for("nn-code").is_none());
        assert!(expected_contract_token("cli\n").is_empty());
    }
}
