//! S8: execute the registered composition graph using the S2/S3 public consumers.
use crate::{record_scan, reject_json, telemetry, now_ms, Lang, CodeSession, open_command_session, dispatch_read_in};
use serde_json::{json, Value};
use std::{path::Path, process::ExitCode, collections::{BTreeSet, HashMap}, sync::mpsc};
use pipeline_runtime::{Operator, OperatorContext, Registry, ValueType};
const SCAN_MODE: (&str,&str,&str,&str) = ("LOCATE_READ","deterministic_scan","deterministic_scan","locate-read");
const DEFAULT_CONTEXT: usize=2;
const MAX_CONTEXT: usize=20;
const DEFAULT_BUDGET: usize=400;
const MAX_BUDGET: usize=600;
fn csv(raw: &str)->Vec<String>{raw.split(',').filter(|s|!s.is_empty()).map(ToOwned::to_owned).collect()}
fn fail(code:&str,message:&str)->ExitCode{reject_json(code,message)}
fn child(session: &mut CodeSession, req:&Value, command:&str, args:Vec<String>)->Result<Value,String>{
    let mut argv=vec!["--repo".into(),req["repo"].as_str().unwrap().into(),"--caller".into(),req["caller"].as_str().unwrap().into()];
    argv.extend(args);
    let (rc,text)=telemetry::capture(||dispatch_read_in(session,command,&argv));
    let value:Value=serde_json::from_str(text.trim()).map_err(|e|format!("{command}: {e}: {text}"))?;
    if ![ExitCode::from(0),ExitCode::from(1),ExitCode::from(2)].contains(&rc){return Err(value.to_string())}
    Ok(value)
}
fn locate(session: &mut CodeSession, mut v:Value)->Result<Value,String>{
    let r=&v["request"]; let symbolic=r["symbol"].is_string();
    let mut args=vec!["--scope".into(),r["scopes"].as_array().unwrap().iter().map(|s|s.as_str().unwrap()).collect::<Vec<_>>().join(",")];
    args.extend([if symbolic{"--symbol"}else{"--pattern"}.into(),r[if symbolic{"symbol"}else{"pattern"}].as_str().unwrap().into()]);
    if !symbolic && r["regex"]==true {args.push("--regex".into());}
    if !symbolic && r["word"]==true {args.push("--word".into());}
    let result=child(session,r,if symbolic{"symbols"}else{"search"},args)?;
    let mut hits=result[if symbolic{"verifiedMatches"}else{"matches"}].as_array().cloned().unwrap_or_default();
    hits.sort_by_key(|h|(h["file"].as_str().unwrap().to_owned(),h["line"].as_u64().unwrap(),h["col"].as_u64().unwrap_or(1)));
    hits.dedup_by(|a,b|a["file"]==b["file"] && a["line"]==b["line"] && a["col"]==b["col"]);
    v["hits"]=json!(hits);v["childRunIds"]=json!([result["runId"]]);
    v["truncated"]=json!(result["status"]=="incomplete");v["locateResult"]=result;
    Ok(v)
}
fn merge(_session: &mut CodeSession, mut v:Value)->Result<Value,String>{
    let ctx=v["request"]["contextLines"].as_u64().unwrap();let mut windows:Vec<Value>=vec![];
    for h in v["hits"].as_array().unwrap(){
        let line=h["line"].as_u64().unwrap();let start=line.saturating_sub(ctx).max(1);let end=line+ctx;
        if let Some(last)=windows.last_mut(){
            if last["file"]==h["file"] && start<=last["endLine"].as_u64().unwrap()+1{
                last["endLine"]=json!(end.max(last["endLine"].as_u64().unwrap()));continue;
            }
        }
        windows.push(json!({"file":h["file"],"startLine":start,"endLine":end}));
    }
    v["mergedWindows"]=json!(windows);Ok(v)
}
fn slices(session: &mut CodeSession, mut v:Value)->Result<Value,String>{
    let mut remaining=v["request"]["maxTotalLines"].as_u64().unwrap();let mut total=0;let mut output=vec![];
    let mut ranges:Vec<String>=vec![];
    for w in v["mergedWindows"].as_array().unwrap(){
        let mut start=w["startLine"].as_u64().unwrap();let end=w["endLine"].as_u64().unwrap();
        while start<=end{let stop=end.min(start+199);ranges.push(format!("{}:{start}-{stop}",w["file"].as_str().unwrap()));start=stop+1;}
    }
    for batch in ranges.chunks(20){
        if remaining==0{v["truncated"]=json!(true);break;}
        let mut args=vec!["--max-total-lines".into(),remaining.to_string()];
        for range in batch {args.extend(["--range".into(),range.clone()]);}
        let result=child(session,&v["request"],"slice",args)?;
        v["childRunIds"].as_array_mut().unwrap().push(result["runId"].clone());
        let count=result["totalLinesReturned"].as_u64().unwrap();total+=count;remaining-=count;
        if result["status"]!="achieved"{v["truncated"]=json!(true);}
        output.extend(result["slices"].as_array().unwrap().clone());
    }
    v["slices"]=json!(output);v["totalLinesReturned"]=json!(total);Ok(v)
}
fn report(_session: &mut CodeSession, mut v:Value)->Result<Value,String>{
    v["schema"]=json!("nnanything.nn-code.locate-read.v1");
    v["status"]=json!(if v["truncated"]==true{"incomplete"}else if v["hits"].as_array().unwrap().is_empty(){"not_found"}else{"achieved"});
    Ok(v)
}
type StageFn = fn(&mut CodeSession, Value)->Result<Value,String>;
type Invocation = (StageFn, Value, mpsc::SyncSender<Result<Value,String>>);
struct Stage(&'static str, StageFn, mpsc::SyncSender<Invocation>);
impl Operator for Stage {
    fn name(&self)->&'static str { self.0 }
    fn version(&self)->&'static str { "0.1.0" }
    fn input_type(&self)->ValueType { ValueType::Object }
    fn output_type(&self)->ValueType { ValueType::Object }
    fn execute(&self,input:Value,_:&OperatorContext)->Result<Value,String> {
        let (reply, result)=mpsc::sync_channel(1);
        self.2.send((self.1,input,reply)).map_err(|e|e.to_string())?;
        result.recv().map_err(|e|e.to_string())?
    }
}
fn execute(session: &mut CodeSession, request:Value)->Result<Value,String>{
    let graph=pipeline_runtime::parse_graph_json(include_str!("../../workflows/code-locate-read.graph.json")).map_err(|e|e.to_string())?;
    // Runtime operators are Send + Sync; keep the non-Send SQLite/model session
    // on its owner thread and service only the registered stage invocations.
    let (sender, receiver)=mpsc::sync_channel::<Invocation>(1);
    std::thread::scope(|scope| {
        let runtime=scope.spawn(move ||->Result<Value,String>{
            let mut registry=Registry::default();
            for (name,stage) in [("nn-code.locate-hits",locate as StageFn),("nn-code.merge-line-windows",merge),("nn-code.bounded-slice",slices),("nn-code.merge-locate-read-report",report)] {
                registry.register(Stage(name,stage,sender.clone())).map_err(|e|e.to_string())?;
            }
            drop(sender);
            let caps=BTreeSet::new();let graph=pipeline_runtime::compile(graph,&registry,&caps).map_err(|e|e.to_string())?;
            let identity=pipeline_runtime::Identity{project_id:"nn-code".into(),graph_id:graph.id().into(),graph_version:graph.version().into(),execution_id:format!("locate-read-{}",now_ms()),attempt_id:"1".into()};
            let result=pipeline_runtime::Runtime::new(caps).run(&graph,identity,HashMap::from([("locate_read_request".into(),json!({"request":request}))]),&Default::default()).map_err(|e|format!("{e:?}"))?;
            let mut output=result.outputs["locate_read_report"].payload.clone();
            let steps:Vec<Value>=result.journal.iter().filter_map(|e|match e{pipeline_runtime::Event::NodeStarted{node_id,..}=>Some(json!({"node":node_id})),_=>None}).collect();
            output["executionTrace"]=json!({"graphId":graph.id(),"steps":steps,"journal":result.journal});
            output.as_object_mut().unwrap().remove("request");Ok(output)
        });
        for (stage,input,reply) in receiver { reply.send(stage(session,input)).map_err(|e|e.to_string())?; }
        runtime.join().map_err(|_|"LOCATE_READ_RUNTIME_PANIC".to_string())?
    })
}
pub fn run(argv:&[String])->ExitCode{
    let mut session=match open_command_session(argv){Ok(s)=>s,Err(e)=>return fail("DB_OPEN_FAILED",&e)};
    run_in(&mut session,argv)
}
pub fn run_in(session: &mut CodeSession, argv: &[String]) -> ExitCode {
    let mut repo = ".".to_owned(); let mut scopes = vec![".".to_owned()];
    let mut pattern = None; let mut symbol = None; let mut context = DEFAULT_CONTEXT;
    let mut budget = DEFAULT_BUDGET; let mut regex = false; let mut word = false; let mut compact = false;
    let mut db_raw = None; let mut caller = None; let mut i = 0;
    while i < argv.len() {
        let flag = argv[i].as_str();
        let takes = !matches!(flag, "--regex" | "--word" | "--compact");
        if !takes { match flag { "--regex" => regex = true, "--word" => word = true, _ => compact = true } i += 1; continue; }
        let Some(value) = argv.get(i + 1) else { return fail("ARGUMENTS_INVALID", flag) };
        match flag {
            "--repo" => repo = value.clone(), "--scope" => scopes = csv(value), "--pattern" => pattern = Some(value.clone()),
            "--symbol" => symbol = Some(value.clone()), "--context-lines" => context = value.parse().unwrap_or(usize::MAX),
            "--max-total-lines" => budget = value.parse().unwrap_or(usize::MAX), "--db-path" => db_raw = Some(value.clone()),
            "--caller" => caller = Some(value.clone()), _ => return fail("ARGUMENTS_INVALID", flag),
        }; i += 2;
    }
    if pattern.is_some() == symbol.is_some() { return fail("ARGUMENTS_INVALID", "provide exactly one of --pattern or --symbol"); }
    if context > MAX_CONTEXT || budget == 0 || budget > MAX_BUDGET { return fail("ARGUMENTS_INVALID", "context-lines must be 0..20 and max-total-lines must be 1..600"); }
    let root = match Path::new(&repo).canonicalize() { Ok(p) if p.is_dir() => p, _ => return fail("INVALID_REPO", "--repo must be an accessible directory") };
    if symbol.is_some() && (regex || word){return fail("ARGUMENTS_INVALID","symbol does not accept regex/word");}
    session.context.source="deterministic_scan";
    let db_path=session.context.path.clone();
    let request=json!({"repo":root,"scopes":scopes,"pattern":pattern,"symbol":symbol,"contextLines":context,"maxTotalLines":budget,"regex":regex,"word":word,"db":db_path,"caller":caller.unwrap_or_else(||session.context.caller.clone())});
    let started=now_ms();
    let result=(||->Result<Value,String>{
        let mut value=execute(session,request.clone())?;
        let status=value["status"].as_str().unwrap().to_owned();let truncated=value["truncated"]==true;
        let exit=match status.as_str(){"achieved"=>0,"not_found"=>1,_=>2};
        let id=record_scan(&session.context,&session.db,SCAN_MODE,&root.to_string_lossy(),&root,&scopes,Lang::ConfigOrOther,pattern.as_deref().or(symbol.as_deref()).unwrap(),started,&status,(exit!=0).then_some(status.as_str()),truncated,exit,&request,&value.to_string())?;
        value["runId"]=json!(id);Ok(value)
    })();
    match result{Ok(value)=>{let exit=match value["status"].as_str().unwrap(){"achieved"=>0,"not_found"=>1,_=>2};let _=compact;session.context.emit(&value.to_string());ExitCode::from(exit)},Err(e)=>fail("LOCATE_READ_FAILED",&e)}
}
