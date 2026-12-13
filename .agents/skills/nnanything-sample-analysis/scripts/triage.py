"""Local receipt index. Only explicit propose calls the read-only model."""
import argparse
from contextlib import closing, contextmanager
import json
import os
from pathlib import Path
import re
import signal
import sqlite3
import sys
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[4]
SOURCES = {
    "cli": ("nn_code_state.sqlite3", "terminal_reason", ("incomplete", "error", "failed")),
    "browser": ("nn_browser_state.sqlite3", "stop_reason", ("Unachievable", "PausedHuman")),
}
# The LLM diagnoses the first divergence. The table limits the next action.
REPAIR = {
    "covered": "retain_regression", "observation": "repair_observation",
    "binding": "repair_binding", "rule": "repair_rule", "operation": "repair_operation",
    "workflow": "repair_workflow", "feature_collision": "revise_features",
    "label_conflict": "review_truth", "environment": "restore_environment",
    "missing_semantic": "design_semantic", "model": "request_supervision",
    "unknown": "collect_evidence", "boundary": "stop",
}
FIELDS = {
    "cause": list(REPAIR), "layer": ["L1", "L2", "L3", "unknown"],
    "proof": ["unknown", "confirmed", "intermittent", "not_reproduced"],
    "truth": ["verified", "missing", "conflict"],
    "coverage": ["covered", "gap", "unknown"],
    "replay": ["safe", "unsafe", "unknown"],
    "evidence": ["receipt", "postcondition", "comparison", "missing"],
}
def require(condition, error):
    if not condition:
        raise ValueError(error)

def restricted(status, reason):
    return status == "PausedHuman" or reason.startswith("RISK_")

def plan(issue, facts):
    cause = facts["cause"]
    model = cause == "model"
    unsafe = (facts["replay"] != "safe" or cause == "boundary"
              or restricted(issue["status"], issue["reason"]) or issue.get("restricted"))
    gates = [
        (unsafe, "stop"),
        (facts["evidence"] == "missing" or cause == "unknown", "collect_evidence"),
        (facts["truth"] == "conflict" or cause == "label_conflict", "review_truth"),
        (model and facts["step"] == 0, "collect_evidence"),
        (facts["proof"] == "unknown", "reproduce"),
        (facts["proof"] == "intermittent", "repeat_controlled"),
        (facts["proof"] == "not_reproduced", "retain_unconfirmed"),
        (facts["truth"] == "missing", "review_truth"),
        (model and facts["layer"] == "unknown", "identify_layer"),
        (model and facts["coverage"] == "unknown", "check_coverage"),
        (model and issue["split"] == "verification", "known_regression"),
        (model and issue["split"] == "dev", "diagnose_only"),
        (model and issue["split"] != "train", "resolve_lineage"),
    ]
    action = next((op for matches, op in gates if matches), REPAIR[cause])
    request = action == "request_supervision"
    return {
        "next": action,
        "reproduce": "forbidden" if unsafe else "sandbox" if action == "reproduce" else "none",
        "retest": action in {"repeat_controlled", "request_supervision", "revise_features",
                             "restore_environment"} or action.startswith("repair_"),
        "newSample": facts["coverage"] == "gap" and action in {
            "request_supervision", "diagnose_only"},
        "training": "proposal_only" if request else "blocked" if model else "none",
    }

def token(value):
    require(isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_.:-]{1,160}", value),
            "INVALID_IDENTIFIER")
    return value

def episodes(domain, run=None, pending=None):
    name, reason, states = SOURCES[domain]
    path = Path.home() / ".nn-node" / name
    split = "split_bucket" if domain == "browser" else "'unknown'"
    sql = f"SELECT run_id,status,{reason},{split} FROM episodes WHERE "
    sql += "run_id=?" if run else "status IN (" + ",".join("?" for _ in states) + ")"
    with closing(sqlite3.connect(path.as_uri()+"?mode=ro",uri=True)) as src:
        if domain == "cli" and pending is not None:
            src.execute("BEGIN")
            failures = "SELECT run_id FROM flywheel_replay_failures WHERE status='pending_evidence'"
            pending.update(token(row[0]) for row in src.execute(failures))
            sql += f" OR run_id IN ({failures})"
        for key,status,why,bucket in src.execute(sql, (run,) if run else states):
            yield {"domain":domain,"runId":token(key),"status":token(status),
                   "reason":token(why) if why else "unknown","split":token(bucket)}

def from_row(path, line, row):
    domain = row["domain"]
    require(domain in SOURCES and path.parent.name == domain and
            row["split"] in ("train","dev","verification") and path.stem == row["split"]
            and row["status"] == "rule_proposed" and type(row["matchesExpected"]) is bool,
            "INVALID_CAPTURE")
    observations = [row["evidence"], row.get("expected", {})]
    require(all(isinstance(item,dict) for item in observations) and isinstance(row["id"],str),
            "INVALID_CAPTURE")
    blocked = any(restricted(item.get("status"),token(item.get("stopReason","unknown")))
                  for item in observations)
    return {"domain":domain,"runId":token(row["evidence"]["runId"]),
            "restricted":blocked,
            "status":token(row["evidence"]["status"]),"split":row["split"],
            "reason":"mismatch" if not row["matchesExpected"] else "matched",
            "path":str(path),"line":line,"case":"/".join(token(part) for part in row["id"].split("/")),
            "family":token(row["source"])}

def mismatches(root):
    base = Path(root).resolve() / "dual-sandbox"
    require(base.is_dir(),"EVIDENCE_MISSING")
    for path in sorted(base.glob("*/*/*.jsonl")):
        if path.stem not in ("train","dev","verification"):
            continue
        require(path.resolve() == path,"INVALID_CAPTURE")
        with path.open() as records:
            for number, line in enumerate(records,1):
                row=json.loads(line)
                if row.get("matchesExpected") is False:
                    yield from_row(path,number,row)

def current(source, issue):
    if source != "sandbox":
        return next(episodes(source,issue["runId"]),None)
    path=Path(issue["path"])
    require(path.is_file() and path.resolve()==path,"EVIDENCE_MISSING")
    with path.open() as records:
        for n,line in enumerate(records,1):
            if n==issue["line"]:
                return from_row(path,n,json.loads(line))

def analysis_event(source, run):
    return {"kind":"ANALYZE_ISSUE", "source":source, "runId":run, "revision":0}

def register(db,source,rows):
    total=0
    events=[]
    for row in rows:
        total+=1
        key=(source,row["runId"])
        raw=json.dumps(row,sort_keys=True)
        old=db.execute("SELECT evidence FROM issues WHERE source=? AND run=?",key).fetchone()
        if old:
            require(old[0]==raw,"EVIDENCE_CONFLICT")
        else:
            db.execute("INSERT INTO issues VALUES(?,?,?)",(*key,raw))
            events.append(analysis_event(*key))
    return {"seen":total,"added":len(events),"events":events}

def inbox(db, source, *, details=True):
    pending = set()
    rows = list(episodes(source, pending=pending))
    require(pending.issubset(row["runId"] for row in rows), "EVIDENCE_MISSING")
    result = register(db, source, rows)
    if not details:
        return result
    items = []
    for row in rows:
        latest = db.execute(
            "SELECT body FROM reviews WHERE source=? AND run=? ORDER BY revision DESC LIMIT 1",
            (source, row["runId"])).fetchone()
        items.append({**row, "pendingEvidence":row["runId"] in pending,
                      "latest":json.loads(latest[0]) if latest else None})
    return {**result, "items":items}

def unique(pairs):
    require(len(dict(pairs))==len(pairs),"INVALID_REVIEW")
    return dict(pairs)

def pending_events(db, *, undrafted=False):
    condition = (" AND NOT EXISTS (SELECT 1 FROM proposals p WHERE p.source=i.source AND p.run=i.run)"
                 if undrafted else "")
    return [analysis_event(s,run) for s,run in db.execute(
        "SELECT i.source,i.run FROM issues i WHERE NOT EXISTS "
        "(SELECT 1 FROM reviews r WHERE r.source=i.source AND r.run=i.run)" + condition + " ORDER BY i.rowid")]

def checked_issue(db, key, *, skip_restricted=False):
    row=db.execute("SELECT evidence FROM issues WHERE source=? AND run=?",key).fetchone()
    require(row,"ISSUE_MISSING")
    issue=json.loads(row[0])
    if skip_restricted and (restricted(issue["status"],issue["reason"]) or issue.get("restricted")):
        return None
    evidence=current(key[0],issue)
    require(evidence,"EVIDENCE_MISSING")
    require(evidence==issue,"EVIDENCE_CONFLICT")
    return issue

def proposal(db, key):
    row=db.execute("SELECT body FROM proposals WHERE source=? AND run=?", key).fetchone()
    return json.loads(row[0]) if row else None

# Receipt fields for the model are restricted to public codes and step counts.
PUBLIC_REASONS = {"STEP_BUDGET_EXHAUSTED", "OBSERVATION_INCOMPLETE", "mismatch"}

def model_input(source,issue):
    domain = issue["domain"]
    status = issue["status"]
    receipt = {"domain":domain, "status":status if status in SOURCES[domain][2] else "unknown",
               "reason":issue["reason"] if issue["reason"] in PUBLIC_REASONS else "unknown"}
    if source=="sandbox":
        return receipt
    path=Path.home()/".nn-node"/SOURCES[source][0]
    with closing(sqlite3.connect(path.as_uri()+"?mode=ro",uri=True)) as src:
        if source=="cli":
            row=src.execute("SELECT steps_executed,max_steps FROM episodes WHERE run_id=?",
                            (issue["runId"],)).fetchone()
            require(row,"EVIDENCE_MISSING")
            if all(type(n) is int and n>=0 for n in row):
                receipt.update(stepsExecuted=row[0],maxSteps=row[1])
        elif src.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='observation_failures'").fetchone():
            row=src.execute("SELECT phase,error_code FROM observation_failures WHERE run_id=?",
                            (issue["runId"],)).fetchone()
            if row and row[0] in ("DRIVER_SPAWN","OPEN"):
                receipt["failurePhase"]=row[0]
                if row[1] in ("DRIVER_SPAWN_ERROR","DRIVER_IO_ERROR","OPEN_FAILED"):
                    receipt["errorCode"]=row[1]
    return receipt

def infer(receipt):
    fields = {name:FIELDS[name] for name in ("cause","layer")}
    guide = Path(__file__).resolve().parents[1]/"references/analysis.md"
    prompt = ("仅按以下诊断依据给出初步假设。不得调用工具。缺少依据的字段用 unknown。"
              "只输出一个 JSON 对象，键和值域如下。\n" + json.dumps(fields) + "\n"
              + guide.read_text().split("## 判断字段")[0] + "\n" + json.dumps(receipt))
    with tempfile.TemporaryDirectory() as cwd:
        out = Path(cwd)/"answer.json"
        schema = Path(cwd)/"schema.json"
        schema.write_text(json.dumps({"type":"object","additionalProperties":False,
            "required":list(fields),"properties":{k:{"type":"string","enum":v} for k,v in fields.items()}}))
        home = Path(cwd)/"codex"
        home.mkdir()
        profile = Path(os.environ.get("CODEX_HOME",Path.home()/".codex"))/"gcm.config.toml"
        require(profile.is_file(),"GCM_PROFILE_MISSING")
        (home/profile.name).symlink_to(profile.resolve())
        try:
            result = subprocess.run(
                ["codex","exec","--profile","gcm","-c",'model_provider="gcm"',"--ephemeral",
                 "--sandbox","read-only","--disable","shell_tool","--disable","unified_exec",
                 "-c","project_doc_max_bytes=0","--skip-git-repo-check","--output-schema",str(schema),
                 "-o",str(out),"-"],env={**os.environ,"CODEX_HOME":str(home)},
                cwd=cwd,input=prompt.encode(),stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,
                timeout=120)
        except subprocess.TimeoutExpired:
            raise ValueError("MODEL_TIMEOUT")
        require(result.returncode==0 and out.is_file(),"MODEL_FAILED")
        require(out.stat().st_size<=1024,"INVALID_PROPOSAL")
        try:
            draft=json.loads(out.read_text(),object_pairs_hook=unique)
        except ValueError:
            raise ValueError("INVALID_PROPOSAL")
        require(type(draft) is dict and draft.keys()==fields.keys() and
                all(draft[k] in values for k,values in fields.items()),"INVALID_PROPOSAL")
        return draft

def unreviewed(db,key):
    return not db.execute("SELECT 1 FROM reviews WHERE source=? AND run=?",key).fetchone()

def propose(db, event):
    key=(event["source"],event["runId"])
    if not unreviewed(db,key) or proposal(db,key) is not None:
        return None
    issue=checked_issue(db,key,skip_restricted=True)
    if issue is None:
        return None
    receipt=model_input(key[0],issue)
    draft=infer(receipt)  # never hold the index writer lock during a model call
    with db:
        db.execute("BEGIN IMMEDIATE")
        require(unreviewed(db,key) and proposal(db,key) is None,"STALE_REVISION")
        require(checked_issue(db,key)==issue,"EVIDENCE_CONFLICT")
        require(model_input(key[0],issue)==receipt,"EVIDENCE_CONFLICT")
        db.execute("INSERT INTO proposals VALUES(?,?,?)",(*key,json.dumps(draft)))
    return {**event,"kind":"ISSUE_PROPOSED","proposal":draft}

@contextmanager
def intake(args):
    if not args.follow:
        yield None
        return
    with subprocess.Popen(["node",Path(__file__).with_name("watch.mjs"),"--db",args.db,"--notify-index"],
                          stdout=subprocess.PIPE,text=True) as watcher:
        try:
            yield watcher.stdout
        finally:
            watcher.terminate()

def candidates(db, stream):
    if stream is not None:
        for line in stream:
            event=json.loads(line)
            if event["kind"]=="READY":
                print(line,end="",flush=True,file=sys.stderr)
                break
            if event["kind"]=="SOURCE_ERROR":
                print(line,end="",flush=True,file=sys.stderr)
        else:
            raise ValueError("WATCH_STOPPED")
    yield from pending_events(db,undrafted=True)
    if stream is not None:
        for line in stream:
            event=json.loads(line)
            if event["kind"]=="ANALYZE_ISSUE":
                yield event
            elif event["kind"]=="INDEX_CHANGED":
                yield from pending_events(db,undrafted=True)
            else:
                print(line,end="",flush=True,file=sys.stderr)
        raise ValueError("WATCH_STOPPED")

def perform(db,args):
    source=getattr(args,"source",None)
    if args.op in ("inbox", "ingest"):
        return inbox(db,source,details=args.op=="inbox")
    if args.op=="events":
        return pending_events(db)
    if args.op=="propose":
        require(args.limit>0,"INVALID_LIMIT")
        signal.signal(signal.SIGTERM, signal.default_int_handler)
        db.commit()
        results=[]
        with intake(args) as stream:
            for event in candidates(db,stream):
                result=propose(db,event)
                if result:
                    results.append(result)
                    if stream is not None:
                        print(json.dumps(result),flush=True)
                    if len(results)==args.limit:
                        break
        return results if not args.follow else {"proposed":len(results)}
    if args.op=="scan":
        require((source=="sandbox")==bool(args.samples),"INVALID_SOURCE")
        return register(db,source,mismatches(args.samples) if args.samples else episodes(source))
    if args.op=="list":
        return [{"source":s,**json.loads(e),"revision":v} for s,e,v in db.execute(
            "SELECT source,evidence,(SELECT count(*) FROM reviews r WHERE r.source=i.source AND r.run=i.run) FROM issues i ORDER BY i.rowid")]
    key=(source,token(args.run))
    if args.op=="add":
        result=register(db,source,episodes(*key))
        require(result["seen"],"EVIDENCE_MISSING")
        return result
    issue=checked_issue(db,key)
    history=[json.loads(x[0]) for x in db.execute(
        "SELECT body FROM reviews WHERE source=? AND run=? ORDER BY revision",key)]
    if args.op=="show":
        return {"source":source,**issue,"reviews":history,"proposal":proposal(db,key)}
    facts=json.load(sys.stdin,object_pairs_hook=unique)
    require(type(facts) is dict and set(facts)==set(FIELDS)|{"step","revision"} and
            all(facts[k] in values for k,values in FIELDS.items()) and
            all(type(facts[k]) is int and facts[k]>=0 for k in ("revision","step")),
            "INVALID_REVIEW")
    require(facts["revision"]==len(history),"STALE_REVISION")
    result={**plan(issue,facts),"revision":len(history)+1}
    db.execute("INSERT INTO reviews VALUES(?,?,?,?)",(*key,result["revision"],
               json.dumps({"facts":facts,**result})))
    return result

def main():
    cli=argparse.ArgumentParser(allow_abbrev=False)
    cli.add_argument("--db",type=Path,default=ROOT/"training/results/sample-triage/issues.sqlite3")
    sub=cli.add_subparsers(dest="op",required=True)
    for op in ("inbox", "ingest"):
        sub.add_parser(op).add_argument("source",choices=list(SOURCES))
    for op in ["scan","add","show","review"]:
        p=sub.add_parser(op)
        p.add_argument("source",choices=list(SOURCES)+([] if op=="add" else ["sandbox"]))
        if op=="scan":
            p.add_argument("samples",nargs="?")
        else:
            p.add_argument("run")
    sub.add_parser("list")
    sub.add_parser("events")
    p=sub.add_parser("propose")
    p.add_argument("--limit",type=int,required=True)
    p.add_argument("--follow",action="store_true")
    sub.add_parser("contract")
    args=cli.parse_args()
    if args.op=="contract":
        return {"review":{**FIELDS,"step":"uint","revision":"uint"},"repairs":REPAIR,
                "sources":{key:name for key,(name,*_) in SOURCES.items()}}
    for name, *_ in SOURCES.values():
        origin = Path.home() / ".nn-node" / name
        require(args.db.resolve() != origin.resolve() and not (
            args.db.exists() and origin.exists() and args.db.samefile(origin)), "INVALID_INDEX")
    args.db.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
    with closing(sqlite3.connect(args.db)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        db.execute("CREATE TABLE IF NOT EXISTS issues(source TEXT,run TEXT,evidence TEXT,PRIMARY KEY(source,run))")
        db.execute("CREATE TABLE IF NOT EXISTS reviews(source TEXT,run TEXT,revision INTEGER,body TEXT,PRIMARY KEY(source,run,revision))")
        db.execute("CREATE TABLE IF NOT EXISTS proposals(source TEXT,run TEXT,body TEXT,PRIMARY KEY(source,run))")
        return perform(db,args)

if __name__=="__main__":
    try:
        print(json.dumps(main()))
    except KeyboardInterrupt:
        sys.exit(130)
    except (ValueError,KeyError,OSError,TypeError,sqlite3.Error) as error:
        print(json.dumps({"error":str(error) if type(error) is ValueError else type(error).__name__}))
        sys.exit(2)
