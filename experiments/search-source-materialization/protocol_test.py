"""Synthetic multi-session protocol checks, run in run.py's disposable container."""
import concurrent.futures, hashlib, json, subprocess, time

OWNER='00000000-0000-4000-8000-000000000001'
LEASE='00000000-0000-4000-8000-000000000010'
GEN='00000000-0000-4000-8000-000000000020'

def exercise(sql, container):
 def call(s, check=True):
  return subprocess.run(['podman','exec','-i',container,'psql','-X','-qAt','-v','ON_ERROR_STOP=1','-U','supabase_admin','-d','postgres'],input=s,text=True,capture_output=True,check=check,timeout=20)
 def wait_sleep(tag):
  for _ in range(100):
   if sql("select count(*) from pg_stat_activity where application_name='"+tag+"' and wait_event='PgSleep'")=='1': return
   time.sleep(.05)
  raise AssertionError('session did not reach barrier: '+tag)
 def expect_error(query, message):
  p=call(query,False); assert p.returncode and message in p.stderr,(message,p.stderr)
 raw=json.dumps({'queries':{'rows':[{'keys':['alpha'],'clicks':1,'impressions':2,'ctr':0.5,'position':3},{'keys':['beta'],'clicks':2,'impressions':4,'ctr':0.5,'position':2}]}},separators=(',',':'))
 def complete(job,receipt,source,body=raw,lease=LEASE,gen=GEN,owner=OWNER):
  return "select complete_job(%d,'%s','%s','%s','%s',%d,'%s');"%(job,owner,lease,gen,receipt,source,body.replace("'","''"))
 def receipt(n): return '10000000-0000-4000-8000-%012d'%n
 sql("insert into lab_site values(1,'%s','example.test'); insert into lab_job select g,1,'example.test','sc-domain:example.test','2026-10-01','2026-10-31','%s','%s',false from generate_series(101,110) g;"%(OWNER,LEASE,GEN))
 for point in ('source','receipt','publication'):
  expect_error("set lab.fail='%s'; %s"%(point,complete(101,receipt(1),101)), 'injected_'+point)
  assert sql("select (select count(*) from source where id=101)||','||(select count(*) from lab_receipt where source_id=101)||','||(select count(*) from projected where source_id=101)||','||(select count(*) from lab_publication where source_id=101)||','||(select completed from lab_job where id=101)")=='0,0,0,0,false'
 # Concurrent same receipt blocks behind the first transaction, then returns the same ID.
 with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
  first=pool.submit(call,"set application_name='complete_hold'; begin; "+complete(101,receipt(1),101)+" select pg_sleep(2); commit;")
  wait_sleep('complete_hold')
  second=pool.submit(call,complete(101,receipt(1),101))
  time.sleep(.2); assert not second.done()
  assert first.result().stdout.splitlines()[0]=='101' and second.result().stdout.strip()=='101'
 assert sql("select encode(source_hash,'hex') from lab_receipt where source_id=101")==hashlib.sha256(raw.encode()).hexdigest()
 assert sql("select string_agg(item->>'query',',' order by ordinal) from projected where source_id=101")=='alpha,beta'
 # Simulated lost response: discard successful commit result, then reconcile the same receipt after lease replacement.
 call(complete(102,receipt(2),102))
 sql("update lab_job set completed=false,lease='00000000-0000-4000-8000-000000000099',generation='00000000-0000-4000-8000-000000000098' where id=102")
 assert sql(complete(102,receipt(2),102))=='102'
 expect_error(complete(102,receipt(3),103),'fenced')
 expect_error(complete(102,receipt(2),102,raw+' '),'receipt_conflict')
 expect_error(complete(103,receipt(2),103),'receipt_conflict')
 assert sql('select count(*) from source where id in (101,102,103)')=='2'
 # Projection deletion on replay must fail closed.
 sql('delete from projected where source_id=102 and ordinal=2')
 expect_error(complete(102,receipt(2),102),'receipt_incomplete')
 version=sql('select version from lab_publication where source_id=101')
 query="select published_page(101,'%s',0,25);"%version
 # Reader holds source lock after obtaining rows; invalidator cannot commit until reader commits.
 with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
  reader=pool.submit(call,"set application_name='read_hold'; begin; "+query+" select pg_sleep(2); commit;")
  wait_sleep('read_hold')
  writer=pool.submit(call,"update source set raw='{}' where id=101;")
  time.sleep(.2); assert not writer.done()
  assert json.loads(reader.result().stdout.splitlines()[0])['state']=='available'
  writer.result()
 assert json.loads(sql(query))['state']=='snapshot_changed'
 assert sql('select count(*) from projected where source_id=101')=='0'
 # Writer-first: reader waits for invalidation and observes changed state.
 sql(complete(104,receipt(4),104)); version=sql('select version from lab_publication where source_id=104')
 with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
  writer=pool.submit(call,"set application_name='write_hold'; begin; update source set raw='{}' where id=104; select pg_sleep(2); commit;")
  wait_sleep('write_hold')
  reader=pool.submit(call,"select published_page(104,'%s',0,25);"%version)
  time.sleep(.2); assert not reader.done()
  writer.result(); assert json.loads(reader.result().stdout)['state']=='snapshot_changed'
 print('PASS atomic rollback, concurrent same-receipt retry, hash/order, simulated lost response, fencing, conflicts, incomplete replay, reader-first and writer-first invalidation',flush=True)
