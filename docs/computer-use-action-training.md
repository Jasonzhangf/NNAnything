# Computer Use Action & Coordinate Training Contract (Design)

Status: **Design contract only** (no desktop adapter implementation, no OS permission hooks, and no trained `.nnbin` weights yet).

## 1. Scope & Safety Boundary

- Target: `nn-node` action capability learning outside the browser for legitimate desktop/UI control (pointer movement, click, long-press, drag, window resize/move, scroll, text input, and key chords).
- Out of scope:
  - Raw pixel/image understanding inside `nn-infer`: `nn-infer` uses the unified 64-dimensional numeric vector (`[64, 64]` ReLU, scalar output). External vision/AX interfaces provide candidate region bounding boxes `(boxX, boxY, boxWidth, boxHeight)` and screen bounds `(screenWidth, screenHeight)`.
  - Anti-bot or CAPTCHA bypass: never used to solve, click through, or bypass CAPTCHAs, Turnstile, or verification challenges. When an external gate is detected, the policy stops and hands back to the human (`stop_blocked`).

## 2. Four-Element Closure (Goal / satisfactionThreshold / State / Action)

- **Goal**: Complete a structured desktop UI operation `opKind` (`click`, `long_press`, `drag`, `move`, `scroll`, `type_text`, `key_chord`) against a target region `(boxX, boxY, boxWidth, boxHeight)` or absolute/relative coordinates.
- **satisfactionThreshold**: Target pointer position within tolerance radius `epsilon`, required hold/dwell duration satisfied, or expected input/key event emitted without out-of-bounds violation.
- **State**: Structured observations from the desktop adapter:
  - Screen bounds `(screenWidth, screenHeight)`
  - Current pointer `(cursorX, cursorY)` and button-down state (`isMouseDown`, `holdElapsedMs`)
  - Target bounding box `(boxX, boxY, boxWidth, boxHeight)` and visible/clipped ratio
  - Coordinate mode (`absolute` vs `relative_to_box` with `(relU, relV)` in `[0, 1]^2`)
  - Input focus state (`hasInputFocus`)
- **Action**: Atomic desktop primitives selected by the policy units below.

## 3. Three Trainable Units (`64-dim` `[64, 64]` ReLU)

1. **`computer-use / R` — Coordinate & Region Judgment**
   - **Preprocess**: Normalize `(boxX, boxY, boxWidth, boxHeight)`, screen bounds, visible sub-box ratio, and requested relative anchor `(relU, relV)` (center, titlebar, edge/corner resize handle, or explicit ratio) plus missing-measurement flags.
   - **MLP**: Rank candidate anchor/coordinate modes (`use_box_relative_center`, `use_box_relative_point`, `use_box_edge_or_corner`, `use_absolute_point`, `reject_clipped_or_tiny`).
   - **Postprocess**: Compute concrete `(startX, startY)` and `(endX, endY)` clamped to visible screen bounds; reject if `reject_clipped_or_tiny` wins.

2. **`computer-use / A` — Atomic Action Policy**
   - **Preprocess**: Encode remaining distance to target, `isMouseDown`, `holdElapsedMs`, `hasInputFocus`, `targetInBounds`, and `opKind` into 64-dim features.
   - **MLP**: Rank atomic actions: `move_step`, `mouse_down`, `long_press_hold`, `drag_step`, `mouse_up`, `click`, `scroll_step`, `type_text`, `key_chord`, `wait_settled`, `stop_reached`, `stop_out_of_bounds`.
   - **Postprocess**: Execute the selected atomic primitive via the desktop adapter (when implemented) and re-observe state; never execute `type_text` / `key_chord` without `hasInputFocus` (first `click` to focus).

3. **`computer-use / D` — Trajectory Step & Dwell Policy**
   - **Preprocess**: Encode start/end distance, step progress ratio, and whether button is held (`drag_step` vs `move_step`).
   - **MLP**: Select step fraction / dwell bucket (`coarse_step`, `medium_step`, `fine_settle`, `dwell_hold`) to avoid single-step overshoot.

## 4. Adoption & Verification Gate

- Candidate packages remain `calibrated: false` and `candidateAdoption: "not_applied"` until trained on partitioned synthetic + recorded trajectories, compiled to `.nnbin`, verified for TS/Rust `nn-infer` parity, and evaluated against `docs/model-evolution.md`.
