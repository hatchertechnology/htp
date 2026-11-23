#!/usr/bin/env python3
"""Offline synthetic fixture; bounds here are experimental, not production caps."""
import io, json, re, subprocess, sys, time, uuid
from pathlib import Path
LIMIT=20_000_000
ROOT=Path(__file__).resolve().parent
NAME='search-materialize-'+uuid.uuid4().hex[:12]
IMAGE='public.ecr.aws/supabase/postgres:17.11.0.003'
def cmd(*args, **kw):
 try: return subprocess.run(args, check=True, **kw)
 except subprocess.CalledProcessError as e:
  if e.stderr: print(e.stderr, file=sys.stderr)
  raise
def psql(sql):
 return cmd('podman','exec','-i',NAME,'psql','-X','-qAt','-v','ON_ERROR_STOP=1','-U','supabase_admin','-d','postgres',input=sql,text=True,capture_output=True).stdout.strip()
def bounded_read(stream, limit=LIMIT):
 out=bytearray()
 while True:
  chunk=stream.read(min(65536,limit+1-len(out)))
  if not chunk: return bytes(out)
  out.extend(chunk)
  if len(out)>limit: raise ValueError('source_limit')
def parse(raw):
 def pairs(items):
  d={}
  for k,v in items:
   if k in d: raise ValueError('duplicate_key')
   d[k]=v
  return d
 return json.loads(raw.decode('utf-8'),object_pairs_hook=pairs,parse_constant=lambda _: (_ for _ in ()).throw(ValueError('constant')))
def report(n, width, escape=False):
 rows=[{'keys':[('\\"\n' if escape else 'q')*width+str(i)],'clicks':i,'impressions':i+1,'ctr':0.25,'position':2.5} for i in range(n)]
 dataset=lambda rows: {'rows':rows,'collection':{'dimensions':['query'],'row_limit':5000,'page_size':1000,'requests':5,'returned_rows':len(rows),'truncated':True,'coverage':'bounded_top_rows','anonymized_queries':'excluded','data_state':'final'}}
 return {'site_url':'sc-domain:example.test','start_date':'2026-10-01','end_date':'2026-10-31','queries':dataset(rows),'summary':{'rows':[]},'daily':{'rows':[]},'pages':{'rows':[]},'query_pages':{'rows':[]},'devices':{'rows':[]},'countries':{'rows':[]},'previous_period':{'daily':{'rows':[]}},'measurement':{'source':'google_search_console'},'analysis':{}}
def raw(d): return json.dumps(d,ensure_ascii=False,separators=(',',':')).encode()
def main():
 cmd('podman','image','exists',IMAGE)
 cmd('podman','run','-d','--rm','--network','none','--name',NAME,'--memory','1g','--shm-size','256m','-e','POSTGRES_PASSWORD=synthetic',IMAGE,stdout=subprocess.DEVNULL)
 try:
  for _ in range(60):
   if subprocess.run(['podman','exec',NAME,'pg_isready','-U','supabase_admin','-d','postgres'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode==0: break
   time.sleep(1)
  time.sleep(3)  # Image bootstrap briefly restarts PostgreSQL after its first readiness.
  psql((ROOT/'fixture.sql').read_text())
  from protocol_test import exercise
  exercise(psql, NAME)
  assert bounded_read(io.BytesIO(b'x'*LIMIT))==b'x'*LIMIT
  try: bounded_read(io.BytesIO(b'x'*(LIMIT+1))); raise AssertionError('overlimit')
  except ValueError: pass
  for v in [b'{"a":1,"a":2}', b'\xff', b'{']:
   try: parse(v); raise AssertionError('bad parse accepted')
   except (ValueError,UnicodeDecodeError): pass
  for ident,n,width,escape in [(1,1000,64,False),(2,5000,256,False),(3,5000,200,True)]:
   data=raw(report(n,width,escape)); start=time.perf_counter(); accepted=bounded_read(io.BytesIO(data)); doc=parse(accepted); parse_ms=(time.perf_counter()-start)*1000
   # COPY line transports the exact accepted source; text COPY needs escaping.
   copy=accepted.decode().replace('\\','\\\\').replace('\t','\\t').replace('\n','\\n').replace('\r','\\r')
   operation=("complete_job(105,'00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020','10000000-0000-4000-8000-000000000105',2,raw)" if ident==2 else "ingest("+str(ident)+",raw)")
   sql="create temp table incoming(raw text); copy incoming from stdin;\n"+copy+"\n\\.\nselect clock_timestamp(); select "+operation+" from incoming; select clock_timestamp();"
   if ident==2: sql+=" select "+operation+" from incoming;"
   start=time.perf_counter(); result=psql(sql).splitlines(); wall=(time.perf_counter()-start)*1000
   print('ingest',ident,'rows',n,'source_bytes',len(data),'read_parse_ms',round(parse_ms,2),'psql_wall_ms',round(wall,2),'db_timestamps',result,flush=True)
   count=int(psql(f'select count(*) from projected where source_id={ident}')); assert count==len(doc['queries']['rows'])
   assert psql(f"with expected as materialized (select ord::int ordinal,jsonb_build_object('query',r->'keys'->0,'clicks',r->'clicks','impressions',r->'impressions','ctr',r->'ctr','position',r->'position') item from source s cross join lateral jsonb_array_elements(s.raw::jsonb->'queries'->'rows') with ordinality x(r,ord) where s.id={ident}) select count(*) from expected e full join projected p on p.source_id={ident} and p.ordinal=e.ordinal where (e.ordinal is null or p.ordinal is null or e.item<>p.item) and (p.source_id={ident} or p.source_id is null)")=='0' 
   stats=psql(f"""with recursive pages(j) as (select page({ident},0,25)::jsonb union all select page({ident},(j->>'next_cursor')::int,25)::jsonb from pages where (j->>'has_more')::boolean) select count(*),max(octet_length(j::text)),sum(jsonb_array_length(j->'rows')),bool_and(octet_length(j::text)<=16384 and jsonb_array_length(j->'rows')<=25) from pages""")
   pages,largest,total,valid=stats.split('|'); assert int(total)==n and valid=='t'
   assert psql(f"with recursive pages(j) as (select page({ident},0,25)::jsonb union all select page({ident},(j->>'next_cursor')::int,25)::jsonb from pages where (j->>'has_more')::boolean), actual as (select value item, row_number() over () ordinal from pages cross join lateral jsonb_array_elements(j->'rows')) select count(*) from actual a full join projected p on p.source_id={ident} and p.ordinal=a.ordinal where (a.ordinal is null or p.ordinal is null or a.item<>p.item) and (p.source_id={ident} or p.source_id is null)")=='0'
   print('paging',ident,'pages',pages,'largest_encoded_bytes',largest,flush=True)
  # Observe the actual nested SQL executed by the full PL/pgSQL function.
  psql("load 'auto_explain'; set auto_explain.log_min_duration=0; set auto_explain.log_analyze=on; set auto_explain.log_buffers=on; set auto_explain.log_nested_statements=on; select page(2,4974,25); select page(2,4975,25); select page(2,5000,25); select page(3,0,25);")
  logs=subprocess.run(['podman','logs',NAME],capture_output=True,text=True,check=True).stderr
  nested=logs.split('Query Text: select ordinal,item from projected where source_id=i and ordinal>cursor_pos order by ordinal limit lim+1')
  assert len(nested)>=5
  for entry in nested[1:5]:
   plan=entry.split('Query Text:')[0]
   assert 'Index Scan using projected_pkey' in plan
   match=re.search(r'Limit .*?actual time=[^\n]*?rows=(\d+)',plan)
   assert match and int(match.group(1))<=26
  print('full-page nested auto_explain:', '\n'.join(x for x in logs.splitlines() if ('Query Text: select ordinal,item' in x or 'Index Scan using projected_pkey' in x or ('Limit ' in x and 'actual time=' in x))),flush=True)
  def getpage(i,c=0,l=25): return json.loads(psql(f'select page({i},{c},{l})'))
  exact=getpage(2,4975); assert len(exact['rows'])==25 and not exact['has_more'] and exact['next_cursor']==5000
  before=getpage(2,4974); assert len(before['rows'])==25 and before['has_more'] and before['next_cursor']==4999
  tail=getpage(2,5000); assert tail['rows']==[] and not tail['has_more'] and tail['next_cursor']==5000
  beyond=getpage(2,5001); assert beyond['rows']==[] and not beyond['has_more']
  limited=getpage(3); assert 0<len(limited['rows'])<25 and limited['has_more'] and limited['next_cursor']==len(limited['rows'])
  following=getpage(3,limited['next_cursor']); assert following['rows'][0]['query'].endswith(str(limited['next_cursor']))
  psql("insert into source values(90,'{}',true); insert into projected values(90,1,jsonb_build_object('query',repeat('x',17000)));")
  try: psql('select page(90,0,25)'); raise AssertionError('oversize accepted')
  except subprocess.CalledProcessError: pass
  print('exact last, lookahead, empty tails, byte-limited continuation and oversized item passed',flush=True)
  # Failures must leave no source or projection. A changed stored source is explicitly invalidated.
  for ident,doc in [(10,{'queries':{}}),(11,report(5001,1)),(12,report(1,1025))]:
   data=raw(doc).decode().replace("'","''")
   try: psql(f"select ingest({ident},'{data}');"); raise AssertionError('invalid accepted')
   except subprocess.CalledProcessError: pass
   assert psql(f'select count(*) from source where id={ident}')=='0'
  psql("update source set raw='{}' where id=1")
  assert psql("select count(*) from projected where source_id=1")=='0'
  assert json.loads(psql('select page(1,0,25)'))['state']=='snapshot_changed'
  print('boundary, malformed, incomplete, changed, row-limit and rollback checks passed',flush=True)
 finally:
  subprocess.run(['podman','rm','-f',NAME],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
  assert subprocess.run(['podman','container','exists',NAME]).returncode != 0, 'fixture container remains'
  print('cleanup verified:',NAME,flush=True)
if __name__=='__main__': main()
