"""Validate a model-selected training hypothesis against local browser evidence."""
import argparse
import json
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[4]


def require(condition, code):
    if not condition:
        raise ValueError(code)


def draft(request, groups):
    base = {"head", "operation", "evidence"}
    require(type(request) is dict and set(request) in (base, base | {"when"}), "INVALID_REQUEST")
    predicate = request.get("when")
    if "when" in request:
        require(type(predicate) is dict and set(predicate) == {"field", "equals"}, "INVALID_CONDITION")
        field, expected = predicate["field"], predicate["equals"]
        require((field == "exposedButtons" and type(expected) is int and expected >= 0) or
                (field in ("modal", "loading") and type(expected) is bool), "INVALID_CONDITION")
    require(request["head"] in ("action_selection", "goal_decomposition"), "INVALID_HEAD")
    refs = request["evidence"]
    require(type(refs) is list and refs, "MISSING_EVIDENCE")
    indexed = {e["episodeRef"]: (i, e) for i, group in enumerate(groups) for e in group["episodes"]}
    seen, examples, unresolved, first = set(), [], [], None
    for ref in refs:
        require(type(ref) is dict and set(ref) == {"episodeRef", "stepIdx"}, "INVALID_REF")
        key, idx = ref["episodeRef"], ref["stepIdx"]
        require(type(key) is str and key in indexed and key not in seen, "UNKNOWN_OR_DUPLICATE")
        group, episode = indexed[key]
        require(not groups[group]["sourceConflict"], "SOURCE_CONFLICT")
        require(first is None or group == first, "MIXED_GOALS")
        first = group
        seen.add(key)
        require(episode["split"] == "train", "INVALID_SPLIT")
        if episode["status"] != "Achieved" or not episode["observationComplete"]:
            require(idx is None, "UNRESOLVED_STEP")
            unresolved.append({k:episode[k] for k in ("episodeRef","status","stopReason","observationComplete")})
            continue
        require(type(idx) is int and idx >= 0, "INVALID_STEP")
        require(episode["stopReason"] == "GOAL_ACHIEVED", "INCOMPLETE_EPISODE")
        goal = episode["goal"]
        require(goal and all(c["kind"] != "unknown" and (not c["required"] or c["status"] == "satisfied")
                             for c in goal), "INCOMPLETE_GOAL")
        frames = {f["frameId"]: f for f in episode["frames"]}
        require(all(f[k] is False for f in frames.values() for k in ("auth", "risk", "payment", "gap")),
                "RESTRICTED_OBSERVATION")
        matches = [s for s in episode["steps"] if s["stepIdx"] == idx]
        require(len(matches) == 1, "MISSING_STEP")
        step = matches[0]
        require(step["op"] != "unknown" and
                step["actuation"] == "executed" and step["receiptId"] is not None and
                step["noEffect"] is False, "OPERATION_MISMATCH")
        before, after = frames.get(step["beforeFrameId"]), frames.get(step["afterFrameId"])
        require(before and after and before["stepIdx"] == idx and after["stepIdx"] == idx+1, "MISSING_FRAMES")
        if predicate:
            require(before[field] is not None, "MISSING_PREDICATE")
        matches_condition = not predicate or before[field] == expected
        require(matches_condition == (step["op"] == request["operation"]), "COUNTEREXAMPLE")
        examples.append({"episodeRef": key, "matchesCondition": matches_condition,
                         "input": {"goal": [{k:c[k] for k in ("kind","target","required")} for c in goal],
                                   "mode": episode["mode"], "event": episode["event"], "before": before},
                         "action": step, "after": after, "outcome": episode["status"]})
    require(len(seen) == len(groups[first]["episodes"]), "INCOMPLETE_GROUP")
    require(any(e["matchesCondition"] for e in examples), "NO_SUPPORT")
    require(len({e["action"]["stepIdx"] for e in examples}) == 1, "DIFFERENT_STEPS")
    contrasts = sum(not e["matchesCondition"] for e in examples)
    return {"schema": "nn-browser.hypothesis.v1", "split": "train", "layer": "L3",
            "head": request["head"], "operation": request["operation"], "examples": examples,
            "when": predicate, "contrasts": contrasts, "unresolved": unresolved, "truth": "unknown",
            "requiresControl": True, "trainingApproved": False}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--db-path")
    args = parser.parse_args()
    cmd = [ROOT/"dist/bin/nn-browser", "memory", "--split", "train"]
    if args.db_path:
        cmd.extend(["--db-path", args.db_path])
    try:
        request = json.load(sys.stdin)
        report = json.loads(subprocess.check_output(cmd))
        print(json.dumps(draft(request, report["groups"]), separators=(",", ":")))
    except (OSError, subprocess.CalledProcessError, json.JSONDecodeError):
        sys.exit("INVALID_INPUT_OR_MEMORY")
    except ValueError as error:
        sys.exit(str(error))
