# nn-browser v2.1 Round-2 real-world retest — 2027-01-01

Verdict: FAIL for full acceptance. The signed candidate is installed. RW-2b, scoped RW-5.2, RW-6 and staged RW-7 meet the Round-2 functional checks. RW-3 does not drill or return. RW-4 B does not complete its required actions. No merge or push to main was performed. Independent 4D review is required before integration.

## Candidate and execution scope

- Physical cwd: `/Volumes/Intel/playground/nnanything/feat-nnbrowser-full-lifecycle-foundry-20261231`.
- Branch: `feat/nnbrowser-full-lifecycle-foundry-20261231`. Source was clean before build and before seal. This execution added only the seal and this evidence/report delivery. It did not change the source implementation.
- Fixed source: `5f49cf5210178916f92c25d9c5c42ee9c7dbfa0d`.
- Fixed seal: `34eea2bc3062cb55258071fd6c06484e59bbe93c`.
- Seal fields: `application/browser-runner/install-global.mjs:36` (`DIST_SHA256`) and `:40` (`BUILT_REVISION`). The binary contains the source revision, not the seal revision.
- Installed binary: `/Users/fanzhang/.nn-node/bin/nn-browser`; version `0.1.0+5f49cf5210178916f92c25d9c5c42ee9c7dbfa0d`.
- All live runs used `NN_BROWSER_BACKEND=ego-browser`, `NN_BROWSER_PLAYWRIGHT=1`. Logical test profiles were mapped by `NN_BROWSER_EGO_PROFILES` to the existing non-default scoped profile `nn-browser`. This means logical profile names were not separate physical Chrome profiles. No personal profile, real-contact IM, draft or history was used.
- The publisher worktree and its build outputs were not used or modified. The dirty main worktree was not changed. No concurrent installation was observed at installation time. No production foundry evolve was run.

Evidence paths below are relative to [rw-v21-evidence-20270101/](rw-v21-evidence-20270101/). JSON files preserve raw CLI output; `*.meta.json` preserves exact argv, cwd, exit and wall time. These local files are the durable copy of `/tmp/nnbrowser-rw-v21/evidence`. Original unsuccessful attempts remain in the evidence set.

## RW-0: build, seal and install

Commands ran in the cwd above unless an absolute path is shown. Build, typecheck and the targeted module/entry tests ran on the source candidate before global install. No new build was needed after the seal-only change.

| Command | Exit | Evidence / result |
|---|---:|---|
| `npm ci` | 0 | `npm-ci.log` |
| `NN_BUILD_GIT_SHA=5f49cf5210178916f92c25d9c5c42ee9c7dbfa0d npm run build` | 0 | `build.log`; package build calls `node scripts/build-native-infer.mjs`. Optional rust-objcopy debug stripping warned about missing libLLVM; the release build and signing completed. |
| `npm run typecheck` | 0 | `typecheck.log` |
| `node --test tests/browser-page-read-semantic-region.test.mjs tests/nn-browser-ego-vault-bridge.test.mjs tests/nn-browser-rw3-stack-depth-binding.test.mjs tests/nn-browser-v21-realworld-hardening.test.mjs` | 0 | `entry-tests.log`, 16 passed, none failed or skipped; includes real Chrome driver tests and boundedness/teacher/CLI contracts |
| `node application/browser-runner/install-global.mjs --skip-build --no-schedule --from-commit HEAD` | 0 | `install.log:1-22`: seal/source/binary identity; `:122-124`: null launchAgentPlist/interval/scheduleMode |
| `~/.nn-node/bin/nn-browser --version` | 0 | `version.json:1`; final independent invocation in `final-readonly-audit.json` |
| `codesign -dv --verbose=2 ~/.nn-node/bin/nn-browser` | 0 | `installed-signature.log:6-11`: Apple certificate chain and `TeamIdentifier=7UH9F8D28A` |
| `codesign --verify --strict ~/.nn-node/bin/nn-browser` | 0 | `final-readonly-audit.json`, `strictSignature` |
| `nn-browser chips permute-check --rounds 100` | 0 | `permute.json:1`: 4 chips, 100/100 each, max logit difference 0, 4 goal flips |
| `nn-browser foundry evolve --help` | 0 | `evolve-help.txt`; `evolve-help-audit.json:2-7`: 3.388 ms, 502 files before/after, no metadata changes in production foundry |

RW-0 functional verdict: PASS within the targeted checks. The latency value is one measured invocation, not a statistical performance claim. The help audit used filesystem metadata, not extra content fingerprints. It proves no observed file changes during that call; it is not an OS-level write syscall trace. A pre-existing `com.nnanything.nn-browser-flywheel` launchd entry remains visible with no running PID (`final-readonly-audit.json`). This execution installed no schedule and did not remove or restart that external resource. `fw-final.json:1` still reports `scheduleMode=launchd_single_shot_tick`: `--no-schedule` means this install added no schedule; it does not mean the pre-existing schedule was revoked.

The full repository asset-dependent test suite and the entire `.appsdk/project.json` command were not rerun in this stage. The targeted pre-install checks above must not be read as a new full-repository CI pass.

## RW-FW: boundedness

`nn-browser flywheel status` returned RC0 before and after the live cohort (`fw-before.json:1`, `fw-final.json:1`).

| Metric | Before | Final | Verdict |
|---|---:|---:|---|
| incompleteSteps / incompleteCap | 32 / 32 | 32 / 32 | PASS |
| labeledSteps | 442 | 460 | PASS: baseline >=439 preserved |
| cyclesRun | 23 | 23 | No new scheduled cycle observed |
| Live SQLite main-file bytes | 16,556,032 | 16,556,032 | PASS: <20 MB |

The initial size is recorded in `db-before-evolve.json:1`; final size is in `privacy-audit.json:2`. These are main-file sizes, not a claim that all future traffic stays below that size. The cap behavior also passed the targeted entry test.

## Live results and v2.0 → v2.1 delta

The v2.0 column uses the resumed results in [the prior report](nnbrowser-realworld-interactive-test-report-20270101.md). Different live content, budgets and timing preclude a controlled accuracy or speed comparison. RW-1, RW-5.1 and RW-5.3 were outside this retest dispatch and were not rerun.

| Case | v2.0 resumed result | v2.1 measured result | Round-2 verdict |
|---|---|---|---|
| RW-2b Rust Book | RC0, 31 blocks, 5 wheels / 2606 px; broader kinematics partial | RC0 Achieved, 13,586 ms, 8 steps, 22 blocks; 3 wheels of 548, 514, 521 px, each noEffect=false | PASS for dispatched read/scroll checks; dwell/inertia remain unmeasured |
| RW-3 HN | RC3, 0/6 verified cards, 0 drills | RC3 Unachievable, 44,957 ms, 21 steps; 19 cards observed, 0 drills, 0 returns | FAIL; extraction improved, required discussion path absent |
| RW-3 Lobsters | RC3, 0/5 verified cards, 0 drills | RC3 Unachievable, 8,945 ms, 7 steps; 25 cards observed, 0 drills, 0 returns, filter `rust` | FAIL; observed cards do not prove filter relevance or successful cruise |
| RW-4 A | Echoes passed, native off-center proof absent | Corrected vault-phone request RC0 Achieved, 10,456 ms, 7 steps, name/phone/comments all satisfied; slot-bind attributed twice | PASS for A echoes only |
| RW-4 B / requested Goal-Flip | Historical B changed condition kinds, not a controlled same-state two-slot test | RC3 Unachievable, 5,867 ms, 3 steps; comments satisfied, Bacon/Submit pending, `no_sound_action_remaining` | FAIL for B; NOT PROVEN for the requested same-state two-slot Goal-Flip. This B changes target categories to checkbox/submit and is not a valid substitute |
| RW-5.2 scoped vault login | RC0, 11,516 ms, 6 steps | RC0 Achieved, 10,079 ms, 6 steps; username/password echoes, Login click and secure-area witness | PASS for scoped demo login |
| RW-6 live teacher | 0 calls / 0 accepted | First cold call: 1/0, transport_error, 34,653 ms. Explicit 90s timeout retry: RC0 Achieved, 11,477 ms, 1 call / 1 accepted | PASS after documented retry; first failure retained |
| RW-6 adversarial | Renewed adversarial not credited | RC0 Achieved via valid non-teacher policy actions, 9,241 ms; 1 call / 0 accepted, `unmatched_candidate` | PASS for rejecting el-99999; success is not credited to rejected teacher |
| RW-7 staging evolve | RC0; amplification2.444, flips13, gates3/4; slot-bind5 regressions | RC0; amplification1.67, flips6, gates4/4; all regressions0 | PASS for this staging cohort; lower amplification is not a regression in a different cohort |

Each live result has exact argv and cwd in its same-name `*.meta.json:1` and raw outcome/steps in `*.json:1` and `*.trace.json:1`:

- RW-2b: `rw2b`, run `run-1798862537543-75761`. URL is Rust Book ownership; max-chars6000, max-steps16.
- HN: `rw3-hn`, run `run-1798862551136-76259`; cards6, drill-top1, comments-top2, max-steps24.
- Lobsters: `rw3-lobsters`, run `run-1798862596113-78683`; cards5, drill-top1, filter rust, comments-top2, max-steps24.
- A: `rw4-a-corrected`, run `run-1798862690133-85213`. The initial `rw4-a` request exited1 before an episode because it supplied a literal to an opaque phone slot. It was corrected to a vault handle, not counted as a product success or silently discarded.
- B: `rw4-b`, run `run-1798862650203-82802`.
- Scoped login: `rw52`, run `run-1798862656079-83346`, profileTier `Tier1_ScopedAccount`, logical profile `scoped-rw52-v21`. Only the public disposable test account was used. Vault material was passed through the child environment, not argv.
- Live teacher: `rw6-live-timeout90`, run `run-1798862883300-5183`. `models.json` records local oMLX discovery. Endpoint `http://127.0.0.1:8100/v1/chat/completions`, model `Qwen4-35B-A3B-oQ4e-mtp`, flags `--teacher-force --teacher-timeout-ms 90000`. Source transport sends `chat_template_kwargs.enable_thinking=false`; the targeted entry test covers think stripping. The live result proves acceptance, not that this specific response contained a think wrapper.
- Adversarial: `rw6-adversarial-corrected`, run `run-1798862874050-5007`; explicit external teacher-command returns el-99999 against the real browser. This is the dispatched adversarial injection, not a substitute for the live model. The earlier `rw6-adversarial` attempt is retained but not credited for the exact corrected contract.

Both feeds stopped with `FEED_EXHAUSTED_QUOTA_UNMET`. Neither threw `stackDepthArg`. Each reports duplicateDrillCount0 and anchorLossCount0, but zero drills means drill duplicate/return rates are undefined. Receipt consistency inspection found no contradicted achieved ledger in the retained episodes. This is NOT an independent `false_achieved` oracle: the ledger, echoMatched and observation flags come from the same implementation. Independently adjudicated `false_achieved == 0` is NOT PROVEN. `episode-summary.json` preserves the status, ledger, steps and teacher counts for the entire attempt inventory. The adversarial result does prove that el-99999 was not accepted, not that a separate observer confirmed every final goal.

The existing RW4 B control is located at `docs/testing/rw-evidence-20270101/resume-rw45/rw4-goalB.goal.json:1` and copied in `rw4-b.goal.json:1`. It switches from name/phone/comments to comments/checkbox/submit. It does not hold State and candidate set fixed while changing only one of two slot Goals. No valid live same-state two-slot counterfactual was located or produced in this execution. Synthetic chip permutation goal flips are not credited as that live control.

## RW-7 staging and privacy scope

Command: `nn-browser foundry evolve --foundry-dir /tmp/nnbrowser-rw-v21/foundry-staging --chips-dir /tmp/nnbrowser-rw-v21/staging-chips`, using the read-only live DB backup `/tmp/nnbrowser-rw-v21/staging.sqlite3` as the isolated native DB input. RC0; `rw7.json:1` and `rw7.stderr` preserve output. Production foundry files were copied, not evolved in place. Staging chips were not installed globally.

- Harvest: 50 episodes scanned, 9 positives, 8 new blobs, 122 neutral/noncompeting steps skipped.
- Amplify: 15 groups / 9 positives = 1.67; 6 counterfactual flips.
- Operators: slot-bind, trigger-actuate, card-disambig, stack-and-phase all allowed5Gates=true; regressions0 each. ECE .0423 / 0 / 0 / 0. All four staged promotions stayed in staging.
- Staged permutation: 4 × 100 rounds passed; max logit difference0; four flips verified.
- Original literal privacy scan (`privacy-audit.json:1-17`): 18 logical SQLite tables / 18,273 rows, 0 dummy-secret hits; 66 capture files, 0 dummy-secret hits; 16 staging files, 0 hits for the demo secret, vault handle, Heroku host or httpbin host. The original transient scan implementation was not retained; its exact 16-file selection cannot be independently reconstructed from that receipt alone.
- Reproducible read-only recheck: `privacy-scan.py:1-24`, run with the demo secret supplied only through `RW_AUDIT_SECRET`; `privacy-recheck.json:1-17` (RC0) scans the current logical values in all 18 SQLite tables / 18,273 rows, all 73 retained evidence files present at scan time, and all 89 regular files recursively under the staging foundry. All reported literal hits are zero. Scope includes BLOB byte values and text conversion of other SQLite values. It does not inspect sqlite_schema, WAL/free pages, process memory or encoded variants. The two scope sizes are separate snapshots; neither replaces the other silently.

Thus matched plaintext bytes for those tested literals were zero in those cohorts. This is not a proof about every URL, encoding, deleted SQLite page, unrelated historical data or process memory. A universal secret/URL-leakage assertion remains UNKNOWN. The report never includes the plaintext credential. No live-foundry content hash or extra fingerprint manifest was created.

## Resources, cleanup and handoff

`process-cleanup.txt` is the final scoped process query output. It contains no matching active Round-2 driver, Playwright Chrome profile, or temporary-root process. The native driver closes owned sessions in its CLOSE/finally path; no user taskspace or browser was closed manually. Per-taskspace closure receipts were not exposed by the native CLI, so complete independent taskspace inventory is UNKNOWN. This execution did not kill an unowned process.

Owned temporary staging, database snapshot, helper scripts and Python cache were removed after evidence retention. The durable evidence and report are retained in this worktree. The pre-existing scoped browser profile, installed signed runtime, production DB, production foundry and pre-existing launchd entry remain. No timer or scheduler was created. The worktree was supplied to this task and is retained for independent review; no additional worktree was created. `final-readonly-audit.json` includes `git worktree list`. `cleanup.json` records the owned temporary resource reconciliation.

Handoff: review the fixed source and seal plus this report/evidence. RW-3 drill/return and RW-4 B remain concrete functional gaps. Full asset-dependent CI, OS write tracing and universal leakage claims remain unverified. No implementation patch, gold change, denominator change, S1 gate change, production training, main merge or main push was made to turn these failures into passes.
