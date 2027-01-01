# Dispatch Prompt for HumanAgent (`NNAnything` Interactive Agent)

```text
Execute the full host release and real-world live browser verification for `nn-browser` v2 (Phases B1-B6, branch `feat/nnbrowser-full-lifecycle-foundry-20261231` @ `/Volumes/Intel/playground/nnanything/feat-nnbrowser-full-lifecycle-foundry-20261231`, foundry `/Volumes/Intel/nn-browser-foundry`):

1. Host Release & Global Apple-Signed Deployment (`RW-0`):
   - In `/Volumes/Intel/playground/nnanything/feat-nnbrowser-full-lifecycle-foundry-20261231`, fast-forward / merge `feat/nnbrowser-full-lifecycle-foundry-20261231` to `origin/main` (do not touch uncommitted scratch changes in `/Volumes/extension/code/NNAnything`).
   - Run `node application/browser-runner/install-global.mjs` on the host so `scripts/lib/macos-codesign.mjs` signs `~/.nn-node/bin/nn-browser` with the host Apple Developer certificate (`TeamIdentifier=7UH9F8D28A`, strictly non-adhoc) and automatically syncs all 4 blessed `NNBIN v2` (`16+64` FiLM) cartridges (`op-slot-bind`, `op-trigger-actuate`, `op-card-disambig`, `op-stack-and-phase`) + `.calib.json` sidecars into `~/.nn-node/chips/nn-browser/`.
   - Verify `/usr/bin/codesign -dv --verbose=2 ~/.nn-node/bin/nn-browser`, `~/.nn-node/bin/nn-browser --version`, `~/.nn-node/bin/nn-browser chips status`, and `~/.nn-node/bin/nn-browser chips permute-check --rounds 100`.

2. Real-World Live Browser Acceptance & Stress Testing (`RW-1` through `RW-7`):
   Read and execute every test case in `/Volumes/Intel/playground/nnanything/feat-nnbrowser-full-lifecycle-foundry-20261231/docs/testing/nnbrowser-realworld-interactive-test-plan-20270101.md` against REAL Chromium (`NN_BROWSER_BACKEND=ego-browser` and `NN_BROWSER_PLAYWRIGHT=1`) and LIVE real-world websites (zero `http-viewport` mock substitution):
   - `RW-1`: Live multi-engine web search (`github`, `wikipedia`, `duckduckgo`) with `followNextPage` / `loadMore` and `--read-top`.
   - `RW-2`: Live long-form technical page read (`https://doc.rust-lang.org/edition-guide/introduction.html`) verifying viewport scroll kinematics & zero blocking gaps.
   - `RW-3`: Live community waterfall feed cruise (`nn-browser browse` on `https://news.ycombinator.com` and `https://lobste.rs`) with selective card drill-down, stack-pop return, zero duplicate re-drills, and live `op-card-disambig` / `op-stack-and-phase` chip attribution.
   - `RW-4`: Live multi-input HTML form (`https://httpbin.org/forms/post`) counterfactual Goal-Flip across two distinct `slotRole` goals on the identical URL (`op-slot-bind`), off-center Gaussian hit coordinates, and `CarefulForm` Fitts/Digraph kinematics.
   - `RW-5`: Live security & authority red-lines: (a) personal profile `Default` / `Profile 1` hard refusal (`RC=4`), (b) `Tier1_ScopedAccount` `vault://` password fill on `https://the-internet.herokuapp.com/login` with full SQLite + stdout zero-plaintext secret audit (`0` bytes leaked), and (c) `Tier0_Ephemeral` login-wall `PausedHuman` (`RC=3`) + one-time `ResumeToken` replay refusal.
   - `RW-6`: Live local `oMLX` OpenAI-compatible LLM Teacher online escalation (`--teacher-url http://127.0.0.1:<port>/v1/chat/completions --teacher-tau 0.99`) on a real Chromium page (`teacherCalls >= 1`, `teacherAcceptedCount >= 1`), plus adversarial hallucinated `el-99999` fail-closed fallback verification (`false_achieved == 0`).
   - `RW-7`: Closed-loop `nn-browser foundry evolve` on an isolated staging copy of `/Volumes/Intel/nn-browser-foundry` ingesting the real Chromium episodes from `~/.nn-node/nn_browser_state.sqlite3`, auditing `blobs/` and `02_daily_shards/` for zero URL/secret leakage, counterfactual `amplificationFactor`, and 5-Gate native Rust `nn-infer` promotion.

3. Honest Quantitative Report & Fix Loop (`RW-8`):
   - Write the full verified metrics table (`runId`, URL, backend, `RC`, `status`, `stepCount`, `scoringChip`, `teacherCalls`, secret-leak byte count, and exact root-cause findings for any real-DOM edge cases) to `docs/testing/nnbrowser-realworld-interactive-test-report-20270101.md`.
   - If any real-DOM bug or edge case is discovered in `nn-browser` or `driver.mjs`, diagnose it honestly (never mask failures or relax `false_achieved == 0`).
```
