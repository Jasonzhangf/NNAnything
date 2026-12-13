"""Read a confirmed extension export without launching a browser or a model."""
import json
import re
import sys


def check(ok):
    if not ok:
        raise ValueError("INVALID_DEMONSTRATION")


def unique(pairs):
    result = dict(pairs)
    check(len(result) == len(pairs))
    return result


def fields(obj, names):
    check(type(obj) is dict and set(obj) == set(names.split()))


def integer(n, minimum=0):
    return type(n) is int and minimum <= n <= 2**53-1


def state(snapshot):
    if snapshot is not None:
        fields(snapshot, "enabled focused scrollY")
        check(type(snapshot["enabled"]) is bool and type(snapshot["focused"]) is bool)
        check(integer(snapshot["scrollY"], -(2**53-1)))


def analyze(demo):
    fields(demo, "schema actor origin id task createdAt steps userConfirmed trainingApproved truth")
    check(demo["schema"] == "nn-browser.demonstration.v1" and demo["origin"] == "extension")
    check(demo["actor"] == "human" and demo["task"] in ("unspecified", "browse", "search"))
    check(demo["userConfirmed"] is True and demo["trainingApproved"] is False and demo["truth"] == "unknown")
    check(type(demo["id"]) is str and re.fullmatch("[0-9a-f]{32}", demo["id"]))
    check(integer(demo["createdAt"], 1) and type(demo["steps"]) is list and demo["steps"])
    segments = []
    check(type(demo["steps"][0]) is dict)
    previous = 0
    scrolls = []
    for index, step in enumerate(demo["steps"]):
        check(type(step) is dict)
        fields(step, "op kind segment atMs targetRef before after markedError" +
               (" pageRef" if "pageRef" in demo["steps"][0] else "") +
               (" context" if "context" in step else "") +
               (" direction" if "direction" in step else ""))
        if "direction" in step:
            check(step["op"] == "WHEEL_SCROLL" and step["direction"] in ("up", "down", "left", "right"))
        if "context" in step:
            check(step["op"] == "MOUSE_CLICK_AT")
            context = step["context"]
            fields(context, "scrollRef region regionRef")
            check(integer(context["scrollRef"], 1))
            if context["region"] is None:
                check(context["regionRef"] is None)
            else:
                check(context["region"] in ("listitem", "article", "row", "nav", "dialog", "form"))
                check(integer(context["regionRef"], 1))
        page = step.get("pageRef", 1)
        check(integer(page, 1))
        check(step["op"] in ("MOUSE_CLICK_AT", "KEY_TYPE_TEXT", "KEY_PRESS_COMBO", "WHEEL_SCROLL", "SELECT_OPTION"))
        check(step["kind"] in ("button", "link", "search", "select", "page", "other"))
        check(integer(step["targetRef"], 1) and integer(step["atMs"], previous))
        previous = step["atMs"]
        segment = step["segment"]
        check(integer(segment, 1) and type(step["markedError"]) is bool)
        state(step["before"])
        state(step["after"])
        if not segments or segment != segments[-1]["segment"]:
            check(not segments or segment > segments[-1]["segment"])
            check(not segments or page >= segments[-1]["pageRef"])
            segments.append({"segment": segment, "pageRef": page, "steps": []})
            scrolls = []
        check(page == segments[-1]["pageRef"])
        review = "reported_error" if step["markedError"] else "unverified"
        if not step["markedError"] and (step["before"] is None or step["after"] is None):
            review = "missing_observation"
        segments[-1]["steps"].append({
            "stepIdx": index, "op": step["op"], "targetRef": step["targetRef"],
            "kind": step["kind"], "before": step["before"], "after": step["after"],
            "review": review, "receiptId": None,
        })
        item = segments[-1]["steps"][-1]
        if "direction" in step:
            item["direction"] = step["direction"]
        if "direction" in step and not step["markedError"]:
            if scrolls and demo["steps"][scrolls[-1]]["targetRef"] != step["targetRef"]:
                scrolls = []
            scrolls.append(index)
        else:
            if "context" in step:
                item["context"] = step["context"]
                same = scrolls and demo["steps"][scrolls[-1]]["targetRef"] == step["context"]["scrollRef"]
                item["precedingScroll"] = scrolls if same and not step["markedError"] else []
            scrolls = []
    return {"schema": "nn-browser.demonstration-review.v1", "actor": "human",
            "taskHint": demo["task"], "segments": segments, "truth": "unknown",
            "trainingApproved": False, "requiresControl": True}


if __name__ == "__main__":
    try:
        print(json.dumps(analyze(json.load(sys.stdin, object_pairs_hook=unique)), separators=(",", ":")))
    except (ValueError, RecursionError):
        sys.exit("INVALID_DEMONSTRATION")
