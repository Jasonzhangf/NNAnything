# Read-only evidence audit. Secret input is environment-only; never print values.
# This is a verification script, not production code or a new runtime gate.
import os,json,pathlib,sqlite3
from functools import reduce
root=pathlib.Path(__file__).resolve().parent
secret=os.environ['RW_AUDIT_SECRET'].encode()
prod=pathlib.Path.home()/'.nn-node/nn_browser_state.sqlite3'
con=sqlite3.connect('file:'+str(prod)+'?mode=ro',uri=True)
quoted=lambda s:'"'+s.replace('"','""')+'"'
tables=con.execute("select name from sqlite_schema where type='table'").fetchall()
rows=list(map(lambda t:con.execute('select * from '+quoted(t[0])).fetchall(),tables))
encoded=lambda v: v if isinstance(v,bytes) else str(v).encode()
flatten=lambda groups: reduce(lambda a,b:a+b,groups,[])
values=flatten(list(map(lambda rs:flatten(list(map(list,rs))),rows)))
logicalHits=sum(map(lambda v:encoded(v).count(secret),values))
files=list(filter(pathlib.Path.is_file,root.iterdir()))
fileHits=sum(map(lambda p:p.read_bytes().count(secret),files))
stage=pathlib.Path('/tmp/nnbrowser-rw-v21/foundry-staging')
staged=list(filter(pathlib.Path.is_file,stage.rglob('*')))
patterns={'demo_secret':secret,'vault_handle':b'vault://','heroku_host':b'the-internet.herokuapp.com','httpbin_host':b'httpbin.org'}
hits=dict(map(lambda kv:(kv[0],sum(map(lambda p:p.read_bytes().count(kv[1]),staged))),patterns.items()))
result={'dbBytes':prod.stat().st_size,'sqliteTables':len(tables),'sqliteRows':sum(map(len,rows)), 'sqliteSecretHits':logicalHits,'captureFiles':len(files),'captureSecretHits':fileHits,'stagingFiles':len(staged),'stagingPatternHits':hits,'scope':'logical SQLite values + retained evidence files + staged file bytes; no memory/encodings/deleted pages claim'}
con.close()
print(json.dumps(result,indent=2))
