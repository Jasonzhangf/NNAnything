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
FIELDS = {
    "cause": ["covered","observation","binding","rule","operation","workflow","feature_collision",
              "label_conflict","environment","missing_semantic","model","unknown","boundary"],
    "layer": ["L1", "L2", "L3", "unknown"],
    "proof": ["unknown", "confirmed", "intermittent", "not_reproduced"],
    "truth": ["verified", "missing", "conflict"],
    "coverage": ["covered", "gap", "unknown"],
    "replay": ["safe", "unsafe", "unknown"],
    "evidence": ["receipt", "postcondition", "comparison", "missing"],
}
DECISIONS = {
    "next": ["stop","defer","collect_evidence","review_truth","reproduce","repeat_controlled",
             "retain_unconfirmed","identify_layer","check_coverage","known_regression",
             "diagnose_only","resolve_lineage","retain_regression","repair_observation",
             "repair_binding","repair_rule","repair_operation","repair_workflow","revise_features",
             "restore_environment","design_semantic","request_supervision"],
    "reproduce":["forbidden","sandbox","none"],
    "training":["proposal_only","blocked","none","unknown"],
    "newSample":[True,False,"unknown"],
    "sampleTarget":["none","unknown","observation","binding","operation","postcondition",
                    "selection","termination","counterexample"],
    "retest":[True,False,"unknown"],
}

def require(condition, error):
    if not condition:
        raise ValueError(error)

def restricted(status, reason):
    return status == "PausedHuman" or reason.startswith("RISK_")

def validate(issue, facts, receipt, *, review=False):
    error="INVALID_REVIEW" if review else "INVALID_PROPOSAL"
    fields={**FIELDS,**DECISIONS}
    keys=set(fields)|{"step","evidenceRefs"}|({"revision"} if review else set())
    require(type(facts) is dict and set(facts)==keys and
            all(any(type(facts[k]) is type(v) and facts[k]==v for v in choices)
                for k,choices in fields.items()) and
            all(type(facts[k]) is int and facts[k]>=0 for k in keys & {"revision","step"}),error)
    refs=facts["evidenceRefs"]
    require(type(refs) is list and refs and all(type(r) is str and r in receipt["refs"] for r in refs)
            and len(set(refs))==len(refs),error)
    if facts["step"]:
        require(f"step-{facts['step']}" in refs,error)
    action=facts["next"]
    if restricted(issue["status"],issue["reason"]) or issue.get("restricted") or facts["cause"]=="boundary":
        require(action=="stop" and facts["reproduce"]=="forbidden" and
                facts["retest"] is False and facts["newSample"] is False and
                facts["training"] in ("none","blocked"),"RESTRICTED_DECISION")
    require((action=="reproduce")==(facts["reproduce"]=="sandbox"),error)
    if action in ("reproduce","repeat_controlled"):
        require(facts["replay"]=="safe" and facts["reproduce"]!="forbidden","REPLAY_FORBIDDEN")
    require((action=="request_supervision")==(facts["training"]=="proposal_only"),error)
    if action=="request_supervision":
        require(issue["split"]=="train" and facts["proof"]=="confirmed" and facts["truth"]=="verified"
                and facts["replay"]=="safe" and facts["step"]>0 and facts["layer"]!="unknown"
                and facts["evidence"]!="missing" and facts["coverage"]!="unknown"
                and facts["cause"] not in ("unknown","label_conflict"),"SUPERVISION_FORBIDDEN")
    if facts["newSample"] is True:
        require(facts["coverage"]=="gap" and issue["split"] in ("train","dev") and
                facts["sampleTarget"] not in ("none","unknown"),
                "SUPERVISION_FORBIDDEN")
    else:
        require(facts["sampleTarget"] in ("none","unknown"),error)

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

def capture(issue):
    path=Path(issue["path"])
    require(path.is_file() and path.resolve()==path,"EVIDENCE_MISSING")
    with path.open() as records:
        for n,line in enumerate(records,1):
            if n==issue["line"]:
                return json.loads(line)
    raise ValueError("EVIDENCE_MISSING")

def current(source, issue):
    if source != "sandbox":
        return next(episodes(source,issue["runId"]),None)
    return from_row(Path(issue["path"]),issue["line"],capture(issue))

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
PUBLIC_REASONS = {"STEP_BUDGET_EXHAUSTED", "OBSERVATION_INCOMPLETE", "mismatch",
                  "no_sound_action_remaining","EMPTY_VIEWPORT","HUMAN_HANDOFF_REQUIRED",
                  "RISK_CHALLENGE","BUDGET_EXHAUSTED","GOAL_ACHIEVED"}
STEP_COLUMNS = {
    "cli":("op", "exit_code","truncated"),
    "browser":("chosen_op","focus_acquired","echo_matched","extracted_delta","no_effect"),
}
PUBLIC_OPS = {"RG_EXACT","VERIFY_DECL_AT","VERIFY_REF_AT","VERIFY_CALL_AT","RG_CALLSITE",
              "RG_DECL_PATTERN","EXTRACT_VIEWPORT_BATCH","STOP_ACHIEVED","STOP_UNACHIEVABLE",
              "PAUSE_NEEDS_HUMAN","MOUSE_CLICK_AT","MOUSE_HOVER_AT","KEY_TYPE_TEXT",
              "KEY_PRESS_COMBO","WHEEL_SCROLL","BROWSER_NAV_OP","WAIT_VISUAL_SETTLE","OBSERVE_VIEWPORT"}

def project_steps(rows,metrics):
    result=[]
    for index,code,*values in rows:
        require(type(index) is int and index>=0 and type(code) is str,"INVALID_STEP")
        result.append({"ref":f"step-{index+1}","op":code if code in PUBLIC_OPS else "unknown",
                       **{k:v for k,v in zip(metrics,values) if type(v) is int}})
    return result

def steps(src,domain,run):
    op,*metrics=STEP_COLUMNS[domain]
    sql=f"SELECT step_idx,{op},{','.join(metrics)} FROM receipts WHERE run_id=? ORDER BY step_idx"
    return project_steps(src.execute(sql,(run,)),metrics)

def browser_evidence(src,run,receipt):
    tables={r[0] for r in src.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if "observation_failures" in tables:
        row=src.execute("SELECT phase,error_code FROM observation_failures WHERE run_id=?",(run,)).fetchone()
        if row and row[0] in ("DRIVER_SPAWN","OPEN","OBSERVE","ACT","FRAME_PARSE","POST_FRAME_PARSE"):
            receipt["failurePhase"]=row[0]
            if row[1] in ("DRIVER_SPAWN_ERROR","DRIVER_IO_ERROR","OPEN_FAILED","SESSION_OPEN_ERROR",
                          "EGO_PROFILE_IS_DEFAULT","INVALID_EGO_PROFILE","EGO_PROFILE_NOT_FOUND",
                          "INVALID_WEB_SEARCH","INVALID_MEDIA_SEARCH","EGO_RUNTIME_REQUIRED",
                          "EMPTY_VIEWPORT","INVALID_FRAME","OBSERVATION_INCOMPLETE","UNKNOWN_DRIVER_ERROR"):
                receipt["errorCode"]=row[1]
    if "goal_ledger" in tables:
        receipt["goals"]=[{"kind":k if k in ("fill_slot","extract_items","reach_text","click_target","dismiss_modal")
                          else "unknown","required":bool(req),"satisfied":status=="satisfied"}
                          for k,req,status in src.execute("SELECT cond_kind,required,status FROM goal_ledger WHERE run_id=? ORDER BY cond_row_id",(run,))]
    if "viewport_frames" in tables:
        receipt["frames"]=[dict(zip(("elements","modal","loading","gap","captcha","auth","payment"),row))
            for row in src.execute("""SELECT (SELECT COUNT(*) FROM viewport_elements e WHERE e.frame_id=f.frame_id),
                has_blocking_modal,visual_loading,unassessed_blocking_gap,has_captcha_barrier,has_auth_barrier,has_payment_barrier
                FROM viewport_frames f WHERE run_id=? ORDER BY frame_id""",(run,)) if all(type(n) is int for n in row)]
    if "decision_steps" not in tables:
        return
    actions={s["ref"]:s for s in receipt.get("steps",[])}
    progress=dict(src.execute("""SELECT d.decision_id,p.progressed FROM decision_steps d
        JOIN decision_progress p USING(decision_id) WHERE d.run_id=?""",(run,))) if "decision_progress" in tables else {}
    for did,i,op,idx,raw,label,popup in src.execute("""SELECT d.decision_id,d.step_idx,d.chosen_op,d.chosen_idx,
        d.candidates_json,d.label_status,r.popup_delta FROM decision_steps d LEFT JOIN receipts r
        ON r.run_id=d.run_id AND r.step_idx=d.step_idx AND r.before_frame_id=d.frame_id
        AND r.chosen_op=d.chosen_op AND r.target_elem_key=d.chosen_elem_key WHERE d.run_id=? ORDER BY d.step_idx""",(run,)):
        require(type(i) is int and i>=0 and type(idx) is int,"INVALID_STEP")
        ref=f"step-{i+1}"
        step=actions.setdefault(ref,{"ref":ref,"op":op if op in PUBLIC_OPS else "unknown"})
        if type(popup) is int: step["popupDelta"]=popup
        if did in progress: step["goalProgress"]=bool(progress[did])
        step["labelStatus"]=label if label in ("labeled","incomplete","unlabeled","rule_proposed") else "unknown"
        step["candidates"]=[]
        for j,c in enumerate(json.loads(raw)):
            # Frozen 64-wire browser v1. No labels, URLs, target identifiers or payloads.
            v=c.get("features")
            score=v[34] if isinstance(v,list) and len(v)==64 else None
            step["candidates"].append({"op":c.get("op") if c.get("op") in PUBLIC_OPS else "unknown",
                "selected":j==idx,"legal":c.get("gate") if type(c.get("gate")) is bool else None,
                "goalMatch":score if type(score) in (int,float) and 0<=score<=1 else None})
    receipt["steps"]=sorted(actions.values(),key=lambda s:int(s["ref"][5:]))
    receipt["refs"]=["terminal"]+[s["ref"] for s in receipt["steps"]]

def browser_usage(paths):
    seen=set()
    sources=[]
    for index,path in enumerate(paths):
        stat=path.stat()
        identity=(stat.st_dev,stat.st_ino)
        require(identity not in seen,"DUPLICATE_SOURCE")
        seen.add(identity)
        with closing(sqlite3.connect(path.resolve().as_uri()+"?mode=ro",uri=True)) as src:
            rows=src.execute("""SELECT bound_model_digest,status,count(*),
                sum((SELECT count(distinct item_key) FROM extracted_items i WHERE i.run_id=e.run_id))
                FROM episodes e WHERE goal_kind!='curriculum_anchor'
                GROUP BY bound_model_digest,status ORDER BY bound_model_digest,status""")
            groups=[{"model":m if re.fullmatch("[a-f0-9]{24}",m or "") else "unknown",
                     "status":s if s in ("Achieved","Unachievable","PausedHuman","Rejected") else "unknown",
                     "runs":n,"itemsAcrossRuns":items} for m,s,n,items in rows]
            sources.append({"sourceIndex":index,"runs":sum(g["runs"] for g in groups),"groups":groups})
    return {"sources":sources}

def model_input(source,issue):
    domain = issue["domain"]
    status = issue["status"]
    receipt = {"domain":domain, "refs":["terminal"],
               "split":issue["split"] if issue["split"] in ("train","dev","verification") else "unknown",
               "status":status if status in SOURCES[domain][2] else "unknown",
               "reason":issue["reason"] if issue["reason"] in PUBLIC_REASONS else "unknown"}
    if source=="sandbox":
        row=capture(issue)
        require(from_row(Path(issue["path"]),issue["line"],row)==issue,"EVIDENCE_CONFLICT")
        if domain=="browser":
            op,*metrics=STEP_COLUMNS[domain]
            rows=((r["step_idx"],r[op],*(r.get(k) for k in metrics)) for r in row.get("receipts",[]))
        else:
            metrics=[]
            rows=((r["stepIdx"],r["op"]) for r in row["evidence"].get("decisionPath",[])
                  if r.get("selected") is True and r.get("receiptId"))
        receipt["steps"]=project_steps(rows,metrics)
        receipt["refs"].extend(s["ref"] for s in receipt["steps"])
        receipt["matchesExpected"]=row["matchesExpected"]
        if "status" in row.get("expected",{}):
            receipt["statusMatches"]=row["expected"]["status"]==status
        return receipt
    path=Path.home()/".nn-node"/SOURCES[source][0]
    with closing(sqlite3.connect(path.as_uri()+"?mode=ro",uri=True)) as src:
        src.execute("BEGIN")
        if src.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='receipts'").fetchone():
            receipt["steps"]=steps(src,domain,issue["runId"])
            receipt["refs"].extend(s["ref"] for s in receipt["steps"])
        if source=="cli":
            row=src.execute("SELECT steps_executed,max_steps FROM episodes WHERE run_id=?",
                            (issue["runId"],)).fetchone()
            require(row,"EVIDENCE_MISSING")
            if all(type(n) is int and n>=0 for n in row):
                receipt.update(stepsExecuted=row[0],maxSteps=row[1])
        elif source=="browser":
            browser_evidence(src,issue["runId"],receipt)
    return receipt

def infer(receipt):
    fields = {**FIELDS,**DECISIONS}
    properties={k:{"enum":v,"type":["boolean","string"] if True in v else "string"}
                for k,v in fields.items()}
    properties.update(step={"type":"integer","enum":[0]+[int(r[5:]) for r in receipt["refs"] if r.startswith("step-")]},
        evidenceRefs={"type":"array","items":{"type":"string","enum":receipt["refs"]},"minItems":1})
    guide = Path(__file__).resolve().parents[1]/"references/analysis.md"
    prompt = ("独立分析首次偏离，决定下一步、是否复现、复测、补样和训练。禁止调用工具。"
              "有 reproduction 时比较新旧结果，在 evidenceRefs 引用 reproduction。复测通过不能证明已修复。"
              "未知保留 unknown。step 从1开始，没有步骤或不能定位填0。仅引用提供的 refs，非零步骤必须引用对应的 step-N。"
              "仅在 next=reproduce 时用 reproduce=sandbox，且须 replay=safe。"
              "仅 request_supervision 用 training=proposal_only，须有已核实训练来源和真值。"
              "只有明确覆盖缺口且来源是 train 或 dev 可提议新样本，并指定 sampleTarget。否则填 none 或 unknown。"
              "只输出一个 JSON 对象，键和值域如下。\n" + json.dumps(properties) + "\n"
              + guide.read_text().split("## 判断字段")[0] + "\n" + json.dumps(receipt))
    with tempfile.TemporaryDirectory() as cwd:
        out = Path(cwd)/"answer.json"
        schema = Path(cwd)/"schema.json"
        schema.write_text(json.dumps({"type":"object","additionalProperties":False,
            "required":list(properties),"properties":properties}))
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
    validate(issue,draft,receipt)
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

def capture_version(issue):
    # Bind the local immutable JSONL without copying its private contents into the index.
    stat=Path(issue["path"]).stat()
    return [stat.st_dev,stat.st_ino,stat.st_size,stat.st_mtime_ns,stat.st_ctime_ns]

def experiment(db,key,issue,history,args):
    version=args.revision
    require(version>0 and len(history)==version,"STALE_REVISION")
    facts=history[-1]["facts"]
    require(facts.get("next")=="reproduce" and facts.get("reproduce")=="sandbox" and
            facts["replay"]=="safe" and not issue.get("restricted"),"REPLAY_FORBIDDEN")
    binding=(*key,version)
    where=" WHERE source=? AND run=? AND revision=?"
    row=db.execute("SELECT result,analysis FROM experiments"+where,binding).fetchone()
    reviewed=history[-1].get("captureVersion")
    require(reviewed==capture_version(issue),"EVIDENCE_CONFLICT")
    original=capture(issue)
    require(from_row(Path(issue["path"]),issue["line"],original)==issue,"EVIDENCE_CONFLICT")
    require(reviewed==capture_version(issue),"EVIDENCE_CONFLICT")
    if args.op=="reproduce":
        require(row is None,"ALREADY_REPRODUCED")
        payload={k:original[k] for k in ("domain","source","id","split","input","expected")}
        db.execute("INSERT INTO experiments VALUES(?,?,?,NULL,NULL)",binding)
        db.commit()
        process=subprocess.run(["node",ROOT/"playground/sandbox/reproduce.mjs"],
                               input=json.dumps(payload).encode(),
                               stdout=subprocess.PIPE)
        if process.returncode:
            db.execute("UPDATE experiments SET result=?"+where,
                       (json.dumps({"status":"REPRODUCTION_FAILED"}),*binding))
            db.commit()
            raise ValueError("REPRODUCTION_FAILED")
        result=json.loads(process.stdout)
        token(result["runId"])
        require(result["runId"]!=key[1],"EVIDENCE_CONFLICT")
        field="result"
    else:
        require(row and row[0],"REPRODUCTION_MISSING")
        require(not row[1],"ALREADY_ANALYZED")
        replay=json.loads(row[0])
        require(replay["status"]!="REPRODUCTION_FAILED","REPRODUCTION_FAILED")
        require(not restricted(replay["status"],replay.get("stopReason","")),"RESTRICTED_DECISION")
        receipt=model_input("sandbox",issue)
        receipt["refs"].append("reproduction")
        receipt["previous"]={k:facts[k] for k in ("cause","layer","proof","next")}
        receipt["reproduction"]={k:replay[k] for k in ("matchesExpected","operationCount","decisionCount")}
        db.commit()
        result=infer(receipt)
        validate(issue,result,receipt)
        require("reproduction" in result["evidenceRefs"],"MISSING_COMPARISON")
        field="analysis"
    db.execute("BEGIN IMMEDIATE")
    if field=="result" and restricted(result["status"],result.get("stopReason","")):
        # Preserve a stop even if the evidence changed while the fixture was running.
        db.execute("UPDATE experiments SET result=?"+where,(json.dumps(result),*binding))
        db.commit()
        raise ValueError("RESTRICTED_DECISION")
    require(db.execute("SELECT MAX(revision) FROM reviews WHERE source=? AND run=?",key).fetchone()[0]
            ==version,"STALE_REVISION")
    require(capture(issue)==original and reviewed==capture_version(issue),"EVIDENCE_CONFLICT")
    saved=db.execute(f"UPDATE experiments SET {field}=?"+where+f" AND {field} IS NULL",
                     (json.dumps(result),*binding))
    require(saved.rowcount==1,"STALE_REVISION")
    return result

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
    if args.op=="evidence":
        return model_input(source,issue)
    history=[json.loads(x[0]) for x in db.execute(
        "SELECT body FROM reviews WHERE source=? AND run=? ORDER BY revision",key)]
    experiments=[{"revision":v,"result":json.loads(r) if r else None,"analysis":json.loads(a) if a else None}
                 for v,r,a in db.execute("SELECT revision,result,analysis FROM experiments "
                                          "WHERE source=? AND run=? ORDER BY revision",key)]
    if args.op=="show":
        return {"source":source,**issue,"reviews":history,"proposal":proposal(db,key),"experiments":experiments}
    blocked=any(restricted(x["result"]["status"],x["result"].get("stopReason",""))
                for x in experiments if x["result"])
    if args.op in ("reproduce","reassess"):
        require(not blocked,"RESTRICTED_DECISION")
        return experiment(db,key,issue,history,args)
    facts=json.load(sys.stdin,object_pairs_hook=unique)
    blocked=blocked or any(x["result"] is None for x in experiments)
    version=capture_version(issue) if source=="sandbox" else None
    receipt=model_input(source,issue)
    if (isinstance(facts,dict) and isinstance(facts.get("evidenceRefs"),list) and
            "reproduction" in facts["evidenceRefs"] and experiments and
            experiments[-1]["revision"]==len(history) and
            "matchesExpected" in (experiments[-1]["result"] or {})):
        require(history[-1].get("captureVersion")==version==capture_version(issue),"EVIDENCE_CONFLICT")
        receipt["refs"].append("reproduction")
    validate({**issue,"restricted":blocked or issue.get("restricted")},facts,receipt,review=True)
    require(facts["revision"]==len(history),"STALE_REVISION")
    result={**{k:facts[k] for k in DECISIONS},"revision":len(history)+1}
    record={"facts":facts,**result}
    if version is not None and facts["next"]=="reproduce":
        require(version==capture_version(issue),"EVIDENCE_CONFLICT")
        record["captureVersion"]=version
    db.execute("INSERT INTO reviews VALUES(?,?,?,?)",(*key,result["revision"],
               json.dumps(record)))
    return result

def main():
    cli=argparse.ArgumentParser(allow_abbrev=False)
    cli.add_argument("--db",type=Path,default=ROOT/"training/results/sample-triage/issues.sqlite3")
    sub=cli.add_subparsers(dest="op",required=True)
    for op in ("inbox", "ingest"):
        sub.add_parser(op).add_argument("source",choices=list(SOURCES))
    for op in ["scan","add","show","review","evidence"]:
        p=sub.add_parser(op)
        p.add_argument("source",choices=list(SOURCES)+([] if op=="add" else ["sandbox"]))
        if op=="scan":
            p.add_argument("samples",nargs="?")
        else:
            p.add_argument("run")
    sub.add_parser("list")
    for op in ("reproduce","reassess"):
        p=sub.add_parser(op)
        p.add_argument("source",choices=["sandbox"])
        p.add_argument("run")
        p.add_argument("--revision",type=int,required=True)
    sub.add_parser("events")
    p=sub.add_parser("propose")
    p.add_argument("--limit",type=int,required=True)
    p.add_argument("--follow",action="store_true")
    sub.add_parser("browser-usage").add_argument("paths",type=Path,nargs="+")
    sub.add_parser("contract")
    args=cli.parse_args()
    if args.op=="browser-usage":
        return browser_usage(args.paths)
    if args.op=="contract":
        return {"review":{**FIELDS,**DECISIONS,"step":"uint","revision":"uint","evidenceRefs":"ref[]"},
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
        db.execute("CREATE TABLE IF NOT EXISTS experiments(source TEXT,run TEXT,revision INTEGER,result TEXT,analysis TEXT,PRIMARY KEY(source,run,revision))")
        return perform(db,args)

if __name__=="__main__":
    try:
        print(json.dumps(main()))
    except KeyboardInterrupt:
        sys.exit(130)
    except (ValueError,KeyError,OSError,TypeError,sqlite3.Error) as error:
        print(json.dumps({"error":str(error) if type(error) is ValueError else type(error).__name__}))
        sys.exit(2)
