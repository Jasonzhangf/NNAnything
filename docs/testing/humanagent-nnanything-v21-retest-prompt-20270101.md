# Round-2 Dispatch Prompt for HumanAgent (`NNAnything` Interactive Agent — `nn-browser v2.1` Retest)

```text
Proceed autonomously (zero intermediate user prompts) in `/Volumes/Intel/playground/nnanything/feat-nnbrowser-full-lifecycle-foundry-20261231` (branch `feat/nnbrowser-full-lifecycle-foundry-20261231`, rebased onto `921331a220724ee71b42768937c7eefbf5ccea4c` — keep `/Volumes/extension/code/NNAnything` dirty scratch untouched) to seal, Apple-sign, install (`--no-schedule`), and execute Round-2 live real-world verification of `nn-browser v2.1`:

1. Host Apple-Signed Build & Sealed Global Install (`RW-0-v2.1`):
   - Build & Apple-codesign (`TeamIdentifier=7UH9F8D28A`) `dist/bin/nn-browser` at the clean `v2.1` source commit using `NN_BUILD_GIT_SHA=<source-40sha> node scripts/build-native-infer.mjs`, record the resulting `BUILT_REVISION` and `DIST_SHA256` in `application/browser-runner/install-global.mjs` in a clean seal commit, and install globally with `--no-schedule`:
     `node application/browser-runner/install-global.mjs --skip-build --no-schedule --from-commit HEAD`
   - Confirm `~/.nn-node/bin/nn-browser --version`, `codesign -dv --verbose=2 ~/.nn-node/bin/nn-browser`, `nn-browser chips permute-check --rounds 100`, and `nn-browser foundry evolve --help` (must exit `RC=0` in `<50 ms` with zero writes to `/Volumes/Intel/nn-browser-foundry`).

2. Flywheel Incomplete-Step Growth Audit (`RW-FW`):
   - Run `~/.nn-node/bin/nn-browser flywheel status` before and after the live browser suites below, confirming `incompleteSteps <= incompleteCap` (`<= 32`), `labeledSteps >= 439` preserved, and SQLite DB size remains bounded (`< 20 MB`).

3. Round-2 Live Real-Browser Re-Verification of Previously Failing Cases (`RW-2b`..`RW-7` from `docs/testing/nnbrowser-realworld-interactive-test-plan-20270101.md`, REAL Chromium `NN_BROWSER_BACKEND=ego-browser` & Playwright Chrome, zero `http-viewport` mock substitution):
   - `RW-2b`: Multi-screen inner-scroll-pane technical page read on the Rust Book / Rust Edition Guide multi-screen chapter via `nn-browser read --profile-id isolated-rw2b-v21 --max-chars 6000 --max-steps 16`, verifying `RC=0`, `Achieved`, and `WHEEL_SCROLL` steps with `scrollDelta > 0` (`noEffect == false`).
   - `RW-3`: Live community waterfall feed cruise via `nn-browser browse` on the two `RW-3` live community feeds in `nnbrowser-realworld-interactive-test-plan-20270101.md` (`--profile-id isolated-rw3-hn-v21 --cards 6 --drill-top 1 --comments-top 2 --max-steps 24` and `--profile-id isolated-rw3-lobsters-v21 --cards 5 --drill-top 1 --filter rust --comments-top 2 --max-steps 24`), verifying zero `stackDepthArg` exception, observed feed cards, same-origin discussion drill + return, and honest `false_achieved == 0`.
   - `RW-4` & `RW-5.2`: Live `RW-4` multi-input form 2-slot counterfactual Goal-Flip and `RW-5.2` `Tier1_ScopedAccount` (`--profile-id scoped-rw52-v21`) `vault://` login under `NN_BROWSER_BACKEND=ego-browser` (verifying `bridgeEgo` `NN_BROWSER_VAULT_JSON` forwarding resolves `vault://` handles cleanly with `0` bytes of plaintext secret leaked in SQLite or logs).
   - `RW-6`: Live local `oMLX` (`Qwen4-35B-A3B-oQ4e-mtp` discovered as in `rw-evidence-20270101/rw6/models.json`) online escalation on the `RW-6` live form using `--teacher-force` (`teacherCalls >= 1`, `teacherAcceptedCount >= 1` via `chat_template_kwargs.enable_thinking=false` + `<think>` stripping), plus adversarial `el-99999` verifying `teacherFailureReason == "unmatched_candidate"` and `false_achieved == 0`.
   - `RW-7`: Isolated staging copy ONLY (`/tmp/nnbrowser-rw-v21/foundry-staging`, NEVER mutating `/Volumes/Intel/nn-browser-foundry`) running `nn-browser foundry evolve --foundry-dir <staging> --chips-dir <staging-chips>`, verifying `amplificationFactor >= 1.50`, `counterfactualFlipsSynthesized >= 1`, `4/4` `allowed5Gates == true`, and `0` bytes of secret/URL leakage.

4. Write Round-2 Quantitative Report (`RW-8-v2.1`):
   - Save the complete Round-2 verified metrics table and side-by-side `v2.0 -> v2.1` delta to `docs/testing/nnbrowser-v21-realworld-retest-report-20270101.md`, and fast-forward `origin/main` once independent review passes.
```
