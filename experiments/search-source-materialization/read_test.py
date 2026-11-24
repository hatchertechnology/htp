#!/usr/bin/env python3
"""Ordinary signed synthetic sessions against local disposable PostgREST."""
import base64, hashlib, hmac, json, subprocess, sys, urllib.request, urllib.error
pg, port = sys.argv[1:]
def sql(s):
 return subprocess.run(['podman','exec','-i',pg,'psql','-X','-qAt','-v','ON_ERROR_STOP=1','-U','supabase_admin','-d','postgres'],input=s,text=True,capture_output=True,check=True).stdout.strip()
def token(sub):
 def enc(x): return base64.urlsafe_b64encode(x).rstrip(b'=')
 head=enc(b'{"alg":"HS256","typ":"JWT"}'); body=enc(json.dumps({'role':'authenticated','sub':sub,'exp':4102444800},separators=(',',':')).encode()); msg=head+b'.'+body
 return (msg+b'.'+enc(hmac.new(b'fixture-only-secret-at-least-thirty-two-bytes',msg,hashlib.sha256).digest())).decode()
a='00000000-0000-4000-8000-000000000001'; b='00000000-0000-4000-8000-000000000002'
rows=[{'keys':[('é\\"\n'*40)+str(i)],'clicks':i,'impressions':i+1,'ctr':0.25,'position':2.5} for i in range(100)]
rows[1]={'keys':['bad'],'clicks':-1,'impressions':1,'ctr':0,'position':1}
rows[25]={'keys':['omitted'],'clicks':1,'impressions':2,'ctr':0.1234567,'position':1}
raw=json.dumps({'queries':{'rows':rows,'collection':{'truncated':True,'anonymized_queries':'excluded'}},'measurement':{'unknown':'preserve nowhere'}},ensure_ascii=False,separators=(',',':')).replace("'","''")
sql(f"""insert into lab_site values(1,'{a}','example.test');
insert into lab_job(id,site_id,host,property,first_day,last_day,generation) values(1,1,'example.test','sc-domain:example.test','2026-10-01','2026-10-31',gen_random_uuid());
insert into source(id,raw) values(1,'{raw}'); select materialize_read(1); insert into lab_publication values(1,'10000000-0000-4000-8000-000000000001',100);
insert into lab_snapshot values(1,1,'2026-11-01','{a}',1);""")
base={'site_id':1,'property_name':'sc-domain:example.test','first_day':'2026-10-01','last_day':'2026-10-31','snapshot_id':None,'projection_id':None,'cursor_pos':None,'page_limit':25}
def call(user, q):
 req=urllib.request.Request(f'http://127.0.0.1:{port}/rpc/queries_read',data=json.dumps(q).encode(),headers={'Authorization':'Bearer '+token(user),'Content-Type':'application/json'})
 try:
  with urllib.request.urlopen(req) as r: body=r.read(); status=r.status
 except urllib.error.HTTPError as e: body=e.read(); status=e.code
 assert len(body)<=16384, len(body)
 return status,json.loads(body),len(body)
status,deny,_=call(b,base); assert status==403 and deny['message']=='denied'
actual=[]; q=base.copy(); sizes=[]; omitted=0; examined=0
while True:
 status,p,size=call(a,q); assert status==200 and p['state']=='available'; sizes.append(size); actual.extend(p['rows']); omitted+=p['omitted']; examined+=p['examined']; assert p['examined']==len(p['rows'])+p['omitted'] and p['examined']<=25; assert set(p)=={'version','state','reason','snapshot_id','projection_id','fetched_at','rows','examined','omitted','retained','has_more','next_cursor'}; assert p['version']=='search_queries_v1' and p['reason'] is None and p['retained']==100 and p['fetched_at']=='2026-11-01T00:00:00Z'; assert (p['next_cursor'] is not None)==p['has_more']
 if not p['has_more']: break
 q.update(snapshot_id=int(p['snapshot_id']),projection_id=p['projection_id'],cursor_pos=p['next_cursor'])
expected=[{'query':r['keys'][0],**{k:r[k] for k in ('clicks','impressions','ctr','position')}} for i,r in enumerate(rows) if i not in (1,25)]
assert actual==expected and omitted==2 and examined==100
print('owner pages:',len(sizes),'max HTTP body bytes:',max(sizes),'rows equal:',len(actual),flush=True)
assert call(a,{**base,'cursor_pos':None,'snapshot_id':None,'projection_id':None,'page_limit':1})[1]['next_cursor']==1
# Collection truncation and daily freshness are intentionally not represented by this
# candidate contract. Absence does not mean complete or fresh.
for sid, document in [(3, {'queries': {'rows': [], 'collection': {'truncated': False}}}), (4, {'queries': {'rows': []}})]:
 encoded=json.dumps(document,separators=(',',':')).replace("'","''")
 sql(f"insert into source(id,raw) values({sid},'{encoded}'); select materialize_read({sid}); insert into lab_publication values({sid},gen_random_uuid(),0); insert into lab_snapshot values({sid},1,'2026-11-0{sid}','{a}',{sid})")
 empty=call(a,base)[1]
 assert empty['state']=='available' and empty['rows']==[] and empty['retained']==0 and empty['examined']==0 and empty['omitted']==0 and empty['has_more'] is False and empty['next_cursor'] is None
 assert 'collection' not in empty and 'daily_sync' not in empty and 'freshness' not in empty
 sql(f"delete from lab_snapshot where id={sid}")
print('empty and truncated/unknown collection metadata do not imply completeness or freshness',flush=True)
first=call(a,base)[1]; cont={**base,'snapshot_id':1,'projection_id':first['projection_id'],'cursor_pos':first['next_cursor']}
sql(f"insert into lab_snapshot values(2,1,'2026-11-02','{a}',null)")
pending=call(a,base)[1]; assert pending['reason']=='index_pending' and pending['retained'] is None and pending['next_cursor'] is None and pending['rows']==[]
assert call(a,cont)[1]['state']=='available'
assert call(a,{**cont,'last_day':'2026-10-30'})[1]['reason']=='snapshot_changed'
sql(f"update lab_site set owner_id='{b}' where id=1")
assert call(a,cont)[0]==403
assert call(b,cont)[1]['reason']=='snapshot_changed'
sql(f"update lab_site set owner_id='{a}' where id=1")
sql("update source set raw=raw where id=1")
assert call(a,cont)[1]['reason']=='snapshot_changed'
assert call(a,base)[1]['reason']=='index_pending'
print('nonowner denial, latest unavailable, pinned continuation, period change, reassignment and invalidation passed',flush=True)
