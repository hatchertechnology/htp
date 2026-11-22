"""Two real connections to the same network-disabled synthetic DB container."""
import concurrent.futures
import subprocess
import sys
import time

container = sys.argv[1]
base = ['podman','exec','-i','-e','PGPASSWORD=synthetic',container,'psql','-v','ON_ERROR_STOP=1','-qAt','-U','supabase_admin','-h','127.0.0.1','-d','postgres']
raw = b'{"rows":[{"query":"parallel","clicks":1,"impressions":1,"ctr":0.1,"position":1}]}'
call = "select fixture.complete_single(13,'00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000070',decode('" + raw.hex() + "','hex'));"
def query(sql, timeout=15):
    return subprocess.run(base, input=sql, text=True, capture_output=True, check=True, timeout=timeout).stdout

def first():
    return query("begin; set local role fixture_completion; " + call + " select pg_sleep(2); commit;")

def second():
    start=time.monotonic()
    output=query("begin; set local role fixture_completion; " + call + " commit;")
    return output,time.monotonic()-start

with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
    a=pool.submit(first)
    # Confirm the first transaction is holding the job lock while sleeping.
    deadline=time.monotonic()+10
    while time.monotonic()<deadline:
        active=query("select count(*) from pg_stat_activity where query like '%pg_sleep(2)%' and wait_event='PgSleep';").strip()
        if int(active)>0: break
        if a.done(): raise RuntimeError('first transaction finished before overlap')
        time.sleep(.05)
    else: raise RuntimeError('first transaction did not reach held state')
    b=pool.submit(second)
    out_b,elapsed=b.result(timeout=15)
    out_a=a.result(timeout=15)
ids_a=[line for line in out_a.splitlines() if line.isdigit()]
ids_b=[line for line in out_b.splitlines() if line.isdigit()]
if len(ids_a)!=1 or ids_a!=ids_b or elapsed < .3:
    raise RuntimeError(f'concurrent retry mismatch or no observed wait: {ids_a!r} {ids_b!r} {elapsed:.3f}s')
check=query("select count(*) from fixture.source_single where job_id=13; select count(*) from fixture.projection_single p join fixture.source_single s on s.id=p.source_id where s.job_id=13; select completed and lease is null from fixture.jobs where id=13;").splitlines()
if check != ['1','1','t']: raise RuntimeError(f'bad concurrent postcondition: {check!r}')
print(f'PASS two overlapping connections returned same receipt id, one source/projection, lease completed; retry waited {elapsed:.3f}s')
