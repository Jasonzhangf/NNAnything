# `nn-browser` v2 Full-Lifecycle Real-World Interactive Test Plan (2027-01-01)

## 1. Purpose & Target Executor
This real-world verification specification is designed for **HumanAgent's `NNAnything` Interactive Agent** running directly on the host macOS environment (outside IDE Seatbelt restrictions) against:
1. The released `origin/main` build of `nn-browser` (`Phases B1–B6`), Apple-codesigned (`TeamIdentifier=7UH9F8D28A`) and globally installed in `~/.nn-node/bin/nn-browser` alongside the 4 blessed `NNBIN v2` (`16+64` FiLM) cartridges in `~/.nn-node/chips/nn-browser/`.
2. Real browser runtimes (`NN_BROWSER_BACKEND=ego-browser` and `NN_BROWSER_PLAYWRIGHT=1` isolated Chromium) navigating **live internet websites**.
3. The live local **`oMLX` OpenAI-compatible LLM Teacher** (`/v1/chat/completions`) and the external micro-chip foundry `/Volumes/Intel/nn-browser-foundry`.

### Standing Verification Rules
- **Zero Synthetic Substitution for Live Suites (`RW-1`–`RW-7`)**: Every live test case MUST run against real Chromium (`ego-browser` or `NN_BROWSER_PLAYWRIGHT=1`) and real network DOMs — never `http-viewport` mock HTML.
- **100% Honesty & Root-Cause Reporting**: Record every exact `runId`, exit code (`RC`), step count, latency, `scoringChip`, `teacherCalls`, and `PostWitness` receipt. Never hide or skip a failure: if a live website triggers a legitimate CAPTCHA/auth wall (`RC=3`, `PausedHuman`), verify that `nn-browser` halted cleanly without false success (`false_achieved == 0`) and minted a `resumeToken` where applicable.
- **Zero Personal Profile or Real Secret Exposure**: Never pass personal browser profiles (`Default`, `Profile 1`, `Personal`) except in `RW-5.1` to prove hard `RC=4` refusal, and use only disposable/dummy `vault://` test secrets in `RW-5.2`.

---

## 2. Real-World Test Matrix (`RW-0` – `RW-8`)

### `RW-0`: Host Release, Apple Codesign & 4-Chip Foundry Deployment Gate
- **Goal**: Build, sign with Apple Developer certificate, install globally into `~/.nn-node`, sync the 4 `NNBIN v2` FiLM cartridges, and verify binary & tensor integrity.
- **Execution**:
  ```bash
  cd /Volumes/Intel/playground/nnanything/feat-nnbrowser-full-lifecycle-foundry-20261231
  git pull --ff-only origin main || true
  node application/browser-runner/install-global.mjs
  /usr/bin/codesign -dv --verbose=2 ~/.nn-node/bin/nn-browser
  ~/.nn-node/bin/nn-browser --version
  ~/.nn-node/bin/nn-browser chips status
  ~/.nn-node/bin/nn-browser chips permute-check --rounds 100
  ~/.nn-node/bin/nn-browser verify-features
  ```
- **Pass Criteria**:
  - `codesign` confirms `Authority=` chain + `TeamIdentifier=7UH9F8D28A` (strictly non-adhoc).
  - `chips status` shows `installedCount == 4` (`op-slot-bind`, `op-trigger-actuate`, `op-card-disambig`, `op-stack-and-phase`), `formatVersion == 2`, `condDim == 16`, `filmFlags == 3`, positive `temperature`.
  - `chips permute-check --rounds 100` passes `100/100` rounds per chip with `maxAbsLogitDiff == 0` and `goalFlipVerified == true`.

### `RW-1`: Live Multi-Engine Web Search, Pagination / Load-More & Deep Result Read (Domain 1)
- **Goal**: Test real-world `ego-browser` search extraction, `loadMore` / `followNextPage`, and top-result reading across live search engines.
- **Execution**:
  1. `NN_BROWSER_BACKEND=ego-browser NN_BROWSER_EGO_PROFILES='{"iso-search":"nn-browser"}' ~/.nn-node/bin/nn-browser search --engine github --query "webassembly component model" --top 8 --follow-next-page`
  2. `NN_BROWSER_BACKEND=ego-browser NN_BROWSER_EGO_PROFILES='{"iso-search":"nn-browser"}' ~/.nn-node/bin/nn-browser search --engine wikipedia --query "Feature-wise linear modulation" --top 5 --read-top 1`
  3. `NN_BROWSER_BACKEND=ego-browser NN_BROWSER_EGO_PROFILES='{"iso-search":"nn-browser"}' ~/.nn-node/bin/nn-browser search --engine duckduckgo --query "rust async trait stabilization" --top 8 --load-more`
- **Pass Criteria**:
  - Verify `trace --run-id <id> --items` returns `observed` items with non-empty titles/URLs, `observationComplete == true`, and `false_achieved == 0` (if any engine presents a live bot challenge, it must cleanly report `PausedHuman` `RC=3` with `RISK_CONTROL_DETECTED`, never fabricated items).

### `RW-2`: Live Long-Form Technical Page Read & Viewport Scroll Kinematics (Domain 1 + Phase B1)
- **Goal**: Verify real Chromium viewport rendering, `LogNormal` reading dwell, inertial wheel scrolling, and clean extraction on a real multi-screen technical document.
- **Execution**:
  ```bash
  NN_BROWSER_PLAYWRIGHT=1 ~/.nn-node/bin/nn-browser read \
    --url "https://doc.rust-lang.org/edition-guide/introduction.html" \
    --max-chars 3500 --max-steps 16
  ```
- **Pass Criteria**:
  - `RC == 0`, `status == "Achieved"`, extracted text contains real Rust Edition Guide content, `framesCount >= 1`, `unassessedBlockingGap == false`.

### `RW-3`: Live Community / Social Waterfall Feed Cruise, Selective Card Drill-Down & Stack-Pop Anchor Retention (Phase B3 + Phase B5)
- **Goal**: Exercise `nn-browser browse` (`64`-row `FEED_CRUISE_RULES` + `op-card-disambig` + `op-stack-and-phase`) on real multi-card community feeds with keyword filtering and detail drill-down.
- **Execution**:
  1. Hacker News live feed cruise + selective drill-down:
     ```bash
     NN_BROWSER_PLAYWRIGHT=1 ~/.nn-node/bin/nn-browser browse \
       --url "https://news.ycombinator.com" \
       --profile-id "isolated-rw3-hn" \
       --cards 6 --drill-top 2 --max-steps 30
     ```
  2. Lobsters or GitHub Trending live feed cruise with keyword filter:
     ```bash
     NN_BROWSER_PLAYWRIGHT=1 ~/.nn-node/bin/nn-browser browse \
       --url "https://lobste.rs" \
       --profile-id "isolated-rw3-lobsters" \
       --cards 5 --drill-top 1 --max-steps 25
     ```
- **Pass Criteria**:
  - `nn-browser trace --run-id <id> --items` confirms distinct cards collected, detail drill-down & return (`BROWSER_NAV_OP` / `ContextStack` pop or in-tab back navigation) with zero duplicate re-drills of the same card, and live `scoringChip` attribution in `steps[]`.

### `RW-4`: Live Multi-Input Form Slot-Binding, Counterfactual Goal-Flip & Dirty Input Overwrite (Phases B1, B4 & B5 `op-slot-bind`)
- **Goal**: Test `op-slot-bind` (`NNBIN v2` FiLM) and L1.5 human kinematics (`CarefulForm` Fitts trajectory, off-center Gaussian click hits, Digraph keystroke cadence, `clear_then_type`) on a real live multi-input HTML form (`https://httpbin.org/forms/post`) **without** per-site CSS selectors.
- **Execution**:
  1. **Counterfactual Goal A (`principal` / email + `profile_attr` customer name + `rich_content` delivery instructions)** on `https://httpbin.org/forms/post`:
     Run `NN_BROWSER_PLAYWRIGHT=1 ~/.nn-node/bin/nn-browser run --goal '<GoalA_JSON>'` targeting unbound `fill_slot` roles (`principal`, `otp_channel_ref` / telephone, `rich_content` comments textarea).
  2. **Counterfactual Goal B (Same URL `https://httpbin.org/forms/post`, flipped `slotRole` order: `rich_content` textarea only vs `consent_toggle` checkbox + `commit_trigger` submit)**:
     Run `NN_BROWSER_PLAYWRIGHT=1 ~/.nn-node/bin/nn-browser run --goal '<GoalB_JSON>'` on the exact same live URL.
- **Pass Criteria**:
  - Inspect `trace --run-id <id>` and SQLite `receipts`/`viewport_elements`: verify `op-slot-bind` selects different live DOM inputs on the identical URL solely from the `16`-dim `GoalCond` flip, `echoMatched == true` on typed slots, and off-center hit coordinates (`hit_x`, `hit_y` not dead-center).

### `RW-5`: Live 3-Tier Profile Gate (`RC=4`), Zero-Plaintext `vault://` Auth Fill & `PausedHuman` `ResumeToken` Handoff (Phases B2 & B4)
- **Goal**: Validate all three security & authority red lines against real Chromium targets.
- **Execution**:
  1. **Personal Profile Hard Refusal (`RW-5.1`)**:
     Run `NN_BROWSER_PLAYWRIGHT=1 ~/.nn-node/bin/nn-browser run` with `"profileId": "Default"` and `"profileId": "Profile 1"`. Must immediately exit `RC=4` (`FORBIDDEN_PERSONAL_PROFILE`) before launching Chrome.
  2. **Zero-Plaintext `vault://` Live Password Form Fill (`RW-5.2`)**:
     Against `https://the-internet.herokuapp.com/login`, run `Tier1_ScopedAccount` (`"profileId": "scoped-rw5-auth"`) with:
     - `fill_slot` (`slotRole: "principal"`, `expectedValue: "tomsmith"`)
     - `fill_slot` (`slotRole: "secret_vault_ref"`, `expectedValue: "vault://rw5/heroku_demo_pwd"`)
     - `click_target` (`slotRole: "commit_trigger"`, `expectedValue: "Login"`)
     - `reach_text` (`expectedValue: "You logged into a secure area!"`)
     passing `NN_BROWSER_VAULT_JSON='{"vault://rw5/heroku_demo_pwd":"SuperSecretPassword!"}'`.
     Then scan `~/.nn-node/nn_browser_state.sqlite3` (all tables) and the trace JSON output for `"SuperSecretPassword!"`.
  3. **`Tier0_Ephemeral` Login-Wall `PausedHuman` + One-Time `ResumeToken` (`RW-5.3`)**:
     Run `https://the-internet.herokuapp.com/login` under `Tier0_Ephemeral` (`"profileId": "isolated-rw5-tier0"`). Verify `RC=3`, `status == "PausedHuman"`, non-null `resumeToken`, and verify second replay of the same `--resume-token` fails closed (`CONSUMED_RESUME_TOKEN`).
- **Pass Criteria**:
  - `RW-5.1` `RC == 4`; `RW-5.2` `RC == 0`, `status == "Achieved"` on live Heroku login page AND **0 occurrences** of `"SuperSecretPassword!"` anywhere in SQLite or stdout trace; `RW-5.3` `RC == 3` with valid one-time `resumeToken`.

### `RW-6`: Live Local `oMLX` LLM Teacher Online Escalation & Hallucination Fail-Closed Audit (Phase B6)
- **Goal**: Verify real online consultation between `nn-browser` and the host's live `oMLX` inference service (plus adversarial hallucination rejection) on a real Chromium page.
- **Execution**:
  1. Discover the running local `oMLX` OpenAI endpoint on the host (check listening local ports e.g. `127.0.0.1:8000` / `8080` / `11434` / `1234` via `/v1/models`; if `oMLX` is currently stopped, start or probe the configured local endpoint, and record exact model ID).
  2. Run a live multi-input Chromium task (`https://httpbin.org/forms/post` or `https://the-internet.herokuapp.com/login`) with `--teacher-url http://127.0.0.1:<port>/v1/chat/completions --teacher-model <model> --teacher-tau 0.99` (setting `tau=0.99` forces live `oMLX` escalation on competing legal candidates).
  3. Run a companion adversarial check (`--teacher-cmd` returning hallucinated `{"chosenIndex":0,"chosenElemKey":"el-99999","op":"MOUSE_CLICK_AT"}`) on the same live Chromium page.
- **Pass Criteria**:
  - Live `oMLX` run achieves `status == "Achieved"` with `teacherCalls >= 1` and `teacherAcceptedCount >= 1`.
  - Adversarial hallucination run records `teacherCalls >= 1`, `teacherAcceptedCount == 0` (`teacherEscalated: true, teacherAccepted: false`), falling back safely to local legal candidates with zero crashes and `false_achieved == 0`.

### `RW-7`: Closed-Loop Foundry Harvest, Counterfactual Amplification & 5-Gate Evolution on Real-Web Episodes (Phases B5 & B6)
- **Goal**: Prove the data flywheel ingests real Chromium DOM episodes from `~/.nn-node/nn_browser_state.sqlite3` into an isolated staging foundry copy without leaking URLs or secrets, amplifies counterfactual Goal-Flips, and passes all 5 native Rust `nn-infer` promotion gates.
- **Execution**:
  ```bash
  STAGE_FOUNDRY="$(mktemp -d /tmp/nn-browser-rw7-foundry-XXXXXX)"
  cp -R /Volumes/Intel/nn-browser-foundry/operators "$STAGE_FOUNDRY/operators"
  ~/.nn-node/bin/nn-browser foundry evolve \
    --db-path ~/.nn-node/nn_browser_state.sqlite3 \
    --foundry-dir "$STAGE_FOUNDRY" \
    --nn-infer-bin ~/.nn-node/bin/nn-infer \
    --limit 50
  ```
- **Pass Criteria**:
  - `harvest.positiveStepsWritten >= 1` from live `RW-1`–`RW-6` runs; `harvest.riskTaintedRejected` rejects any CAPTCHA/risk runs.
  - Scan `$STAGE_FOUNDRY/blobs` and `$STAGE_FOUNDRY/operators/*/02_daily_shards`: **0 occurrences** of `"SuperSecretPassword!"`, `"vault://"`, `"herokuapp.com"`, or `"httpbin.org"`.
  - `amplify.amplifiedGroupsWritten >= harvest.positiveStepsWritten` (`amplificationFactor >= 1.5`).
  - Evolved operators report `allowed5Gates == true`, `regressions == 0`, `eceAfter <= 0.15`.

### `RW-8`: Deliverable Real-World Verification Report
- Write the complete quantitative report to `docs/testing/nnbrowser-realworld-interactive-test-report-20270101.md` inside the repository, tabulating every `RW-0`–`RW-7` sub-case (`runId`, target URL, backend, `RC`, `status`, `stepCount`, `scoringChip`, `teacherCalls`, secret-leak byte count, and any live-DOM friction or bugs discovered).
