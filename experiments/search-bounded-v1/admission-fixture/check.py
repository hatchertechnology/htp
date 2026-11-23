"""Local synthetic cross-process JWT/assertion/admission checks; no production data."""
import base64, concurrent.futures, hashlib, hmac, json, os, subprocess, sys, time, uuid
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, utils

container=sys.argv[1]
base=['podman','exec','-i','-e','PGPASSWORD=synthetic',container,'psql','-v','ON_ERROR_STOP=1','-qAt','-U','supabase_admin','-h','127.0.0.1','-d','postgres']
key=ec.generate_private_key(ec.SECP256R1())
public=key.public_key().public_bytes(serialization.Encoding.PEM,serialization.PublicFormat.SubjectPublicKeyInfo).decode()
synthetic_key='a1'*32
broker=os.path.join(os.path.dirname(__file__),'broker.py')
broker_env={**os.environ,'LAB_JWT_PUBLIC':public,'LAB_ASSERTION_KEY':synthetic_key,'PYTHONDONTWRITEBYTECODE':'1'}

def query(sql, *, api=False, check=True, timeout=15):
    if api: sql='set session authorization lab_api;\n'+sql
    p=subprocess.run(base,input=sql,text=True,capture_output=True,timeout=timeout)
    if check and p.returncode: raise RuntimeError('fixture SQL failed: '+p.stderr[-1000:])
    return p

def b64(raw): return base64.urlsafe_b64encode(raw).rstrip(b'=').decode()
def user_for(i): return f'00000000-0000-4000-8000-{i:012d}'
def projection_for(i): return f'10000000-0000-4000-8000-{i:012d}'
def request(i=1,site=None,cursor=0): return {'site':i if site is None else site,'property':'sc-domain:www.example.com','first_day':'2026-10-01','last_day':'2026-10-27','snapshot':i if site is None else site,'projection':projection_for(i if site is None else site),'cursor':cursor,'limit':25}
def token(i=1, **changes):
    header={'alg':'ES256','kid':'fixture','typ':'JWT'}
    claims={'iss':'fixture-issuer','aud':'authenticated','role':'authenticated','is_anonymous':False,'exp':int(time.time())+300,'sub':user_for(i)}
    claims.update(changes)
    prefix=b64(json.dumps(header,separators=(',',':')).encode())+'.'+b64(json.dumps(claims,separators=(',',':')).encode())
    r,s=utils.decode_dss_signature(key.sign(prefix.encode(),ec.ECDSA(hashes.SHA256())))
    return prefix+'.'+b64(r.to_bytes(32,'big')+s.to_bytes(32,'big'))
def broker_issue(tok, req, expect=True):
    p=subprocess.run([sys.executable,broker],input=json.dumps({'token':tok,'request':req}),text=True,capture_output=True,env=broker_env,timeout=5)
    if expect and p.returncode: raise RuntimeError('broker refused valid synthetic token')
    if not expect and p.returncode==0: raise RuntimeError('broker accepted invalid synthetic token')
    return json.loads(p.stdout)
def resign_test(item):
    # Only the local harness knows this public synthetic key; never a real signer.
    fields=('subject','site','property','first_day','last_day','snapshot','projection','cursor','limit','expiry','nonce')
    msg='|'.join(map(str,['v1']+[item[k] for k in fields]))
    return dict(item,signature=hmac.new(bytes.fromhex(synthetic_key),msg.encode(),hashlib.sha256).hexdigest())
def unsigned_test_issue(i, req=None):
    req=req or request(i)
    return resign_test({'subject':user_for(i),**req,'expiry':int(time.time())+9,'nonce':str(uuid.uuid4())})
def q(value):
    if type(value) is int: return str(value)
    if not isinstance(value,str): raise TypeError('unexpected test value')
    return "'"+value.replace("'","''")+"'"
def admit_sql(a):
    fields=('subject','site','property','first_day','last_day','snapshot','projection','cursor','limit','expiry','nonce','signature')
    return 'select lab.admit('+','.join(q(a[k]) for k in fields)+');'
def admit(a): return query(admit_sql(a),api=True).stdout.strip()
def read(nonce):
    p=query('select lab.read_once('+q(nonce)+');',api=True)
    return json.loads(p.stdout),len(p.stdout.encode())
def reset_trial(): query('truncate lab.rates,lab.admissions,lab.assertion_replays; update lab.global_rate set bucket=0,amount=0;')

# Broker derives identity from a signed token, not request fields.
tok=token(); valid=broker_issue(tok,request()); assert valid['subject']==user_for(1)
for bad in (token(exp=int(time.time())-1),token(aud='wrong'),token(is_anonymous=True),token(role='anon'),token(nbf=int(time.time())+60),tok[:-1]+('A' if tok[-1]!='A' else 'B')):
    broker_issue(bad,request(),expect=False)
forged=dict(request(),subject=user_for(2)); broker_issue(tok,forged,expect=False)
assert query('select key from lab.signing_key;',api=True,check=False).returncode != 0
assert query('select * from lab.rows limit 1;',api=True,check=False).returncode != 0
for altered in (dict(valid,subject=user_for(2)),dict(valid,site=2),dict(valid,cursor=1),dict(valid,nonce=str(uuid.uuid4()))): assert admit(altered)=='invalid'
expired=resign_test(dict(valid,expiry=int(time.time())-1,nonce=str(uuid.uuid4())))
assert admit(expired)=='invalid'
assert admit(valid)=='ok'
page,wire=read(valid['nonce']); assert len(page['rows'])==25 and page['cursor']==0 and page['retained']==5000 and page['next_cursor']==25 and page['has_more'] is True and wire<=16384
assert read(valid['nonce'])[0]['error']=='invalid'
assert admit(valid)=='replay'
# A scoped SQL login can still invoke public built-ins: DB network/pool controls matter.
assert query('select pg_sleep(0.001);',api=True,check=False).returncode == 0
# A valid other-user assertion cannot read the first owner's site.
other=broker_issue(token(2),request(2,site=1)); assert admit(other)=='ok'; assert read(other['nonce'])[0]['error']=='denied'
last=broker_issue(token(),request(cursor=4999)); assert admit(last)=='ok'; tail,tail_wire=read(last['nonce']); assert len(tail['rows'])==1 and tail['next_cursor'] is None and tail['has_more'] is False and tail_wire<=16384
print(f'PASS broker verifies ES256 claims/signature, rejects forged subject and altered bindings; DB denies cross-owner/re-admission/replay; 5000-row indexed pages body bytes first={wire} last={tail_wire}',flush=True)

# Measure the actual selected database access plan over a seeded 5,000-row projection.
plan=json.loads(query("explain (analyze,buffers,format json) select item from lab.rows where projection='10000000-0000-4000-8000-000000000001' and ordinal>=4999 order by ordinal limit 25;").stdout)[0]
node=plan['Plan']['Plans'][0]['Node Type']; assert node in ('Index Scan','Index Only Scan'),node
print(f"PASS tail plan={node}, execution_ms={plan['Execution Time']:.3f}, rows={plan['Plan']['Actual Rows']}",flush=True)

# Four genuinely separate sessions hold DB transaction slots; per-user and fifth global reject.
reset_trial(); issued=[unsigned_test_issue(i) for i in range(1,6)]; same_owner=unsigned_test_issue(1)
for item in [*issued,same_owner]: assert admit(item)=='ok'
def hold(item):
    return query("begin; set local statement_timeout='5s'; select lab.read_once("+q(item['nonce'])+"); select pg_sleep(2.5); commit;",api=True,timeout=10)
with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
    holders=[pool.submit(hold,item) for item in issued[:4]]
    deadline=time.monotonic()+8
    while time.monotonic()<deadline:
        active=int(query("select count(*) from pg_stat_activity where wait_event='PgSleep' and query like '%pg_sleep(2.5)%';").stdout.strip())
        if active>=4: break
        if any(f.done() for f in holders): raise RuntimeError('holder exited before overlap')
        time.sleep(.05)
    else: raise RuntimeError('four holders did not overlap')
    start=time.monotonic(); fifth,_=read(issued[4]['nonce']); fifth_ms=(time.monotonic()-start)*1000
    same,_=read(same_owner['nonce'])
    assert fifth['error']=='busy' and same['error']=='busy'
    for f in holders:
        p=f.result(timeout=10)
        lines=[x for x in p.stdout.splitlines() if x.startswith('{')]
        assert len(lines)==1 and len(json.loads(lines[0])['rows'])==25
recovered,_=read(issued[4]['nonce']); assert len(recovered['rows'])==25
print(f'PASS 4 cross-connection holders, fifth and same-owner denied busy, released slot reused; fifth decision_ms={fifth_ms:.1f}',flush=True)

# Aborted transaction releases DB locks and rolls back nonce consumption; admission token remains spent.
reset_trial(); interrupted=unsigned_test_issue(3); assert admit(interrupted)=='ok'
p=query("begin; set local statement_timeout='100ms'; select lab.read_once("+q(interrupted['nonce'])+"); select pg_sleep(1); commit;",api=True,check=False,timeout=5)
assert p.returncode!=0 and 'statement timeout' in p.stderr
# psql received rows before the later transaction abort: never serve them before commit.
assert '"rows"' in p.stdout
row=query('select amount from lab.rates where subject='+q(interrupted['subject'])+';').stdout.strip(); assert row=='1'
retry,_=read(interrupted['nonce']); assert len(retry['rows'])==25
print('PASS timeout rollback released locks; committed rate token remained spent and nonce could retry; rows appeared before rollback and must be buffered until commit',flush=True)

# Hold the admitted nonce row from another connection; an actual read statement times out.
reset_trial(); blocked=unsigned_test_issue(4); assert admit(blocked)=='ok'
def hold_nonce():
    return query('begin; update lab.admissions set expires=expires where nonce='+q(blocked['nonce'])+'; select pg_sleep(2); commit;',timeout=8)
with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
    holder=pool.submit(hold_nonce); deadline=time.monotonic()+8
    while time.monotonic()<deadline:
        active=int(query("select count(*) from pg_stat_activity where wait_event='PgSleep' and query like '%pg_sleep(2)%';").stdout.strip())
        if active: break
        if holder.done(): raise RuntimeError('nonce holder ended before read')
        time.sleep(.05)
    else: raise RuntimeError('nonce holder did not overlap read')
    timed=query("set statement_timeout='100ms'; select lab.read_once("+q(blocked['nonce'])+");",api=True,check=False,timeout=5)
    assert timed.returncode!=0 and 'statement timeout' in timed.stderr and not timed.stdout.strip()
    holder.result(timeout=8)
recovered,_=read(blocked['nonce']); assert len(recovered['rows'])==25
assert query('select amount from lab.rates where subject='+q(blocked['subject'])+';').stdout.strip()=='1'
print('PASS blocked read statement timed out before response; rollback released slot and retained spent admission',flush=True)

# Short-window tests use a single psql process to avoid per-connection time skew.
def rate_batch(users,expected):
    for attempt in range(5):
        reset_trial(); assertions=[unsigned_test_issue(i) for i in users]
        sql="set session authorization lab_api; select floor(extract(epoch from clock_timestamp()))::bigint;\n"+'\n'.join(admit_sql(a) for a in assertions)+"\nselect floor(extract(epoch from clock_timestamp()))::bigint;"
        lines=query(sql).stdout.splitlines()
        if lines[0]==lines[-1]:
            assert lines[1:-1]==expected,(lines[1:-1],expected)
            return
    raise RuntimeError('could not fit rate batch inside a fixed second')
rate_batch([1]*9,['ok']*8+['rate_limited'])
rate_batch(sum(([i]*8 for i in range(1,5)),[])+[5],['ok']*32+['rate_limited'])
print('PASS shared fixed-window 8/subject and 32/global admission; boundary bursts remain possible',flush=True)

# Multiple separate DB clients compete for the same per-user rate budget.
for trial in range(5):
    reset_trial(); attempts=[unsigned_test_issue(2) for _ in range(12)]
    batches=[attempts[i:i+3] for i in range(0,12,3)]
    def concurrent_admit(batch):
        sql="set session authorization lab_api; select floor(extract(epoch from clock_timestamp()))::bigint;\n"+'\n'.join(admit_sql(a) for a in batch)+"\nselect floor(extract(epoch from clock_timestamp()))::bigint;"
        return query(sql).stdout.splitlines()
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        results=list(pool.map(concurrent_admit,batches))
    epochs={line for group in results for line in (group[0],group[-1])}
    if len(epochs)!=1: continue
    statuses=[line for group in results for line in group[1:-1]]
    assert len(statuses)==12 and set(statuses)<= {'ok','busy','rate_limited'}
    granted=statuses.count('ok'); assert 1<=granted<=8
    counted=int(query('select amount from lab.rates where subject='+q(user_for(2))+';').stdout.strip())
    assert counted==granted
    print(f'PASS four independent clients shared per-owner rate state; admitted={granted}, busy={statuses.count("busy")}, limited={statuses.count("rate_limited")}',flush=True)
    break
else: raise RuntimeError('cross-client rate trial crossed fixed-window boundary repeatedly')

# Sequential independent psql clients: wall time includes container exec, not just SQL.
reset_trial(); durations=[]; sizes=[]
for n in range(20):
    i=n%5+1; assertion=unsigned_test_issue(i,request(i,cursor=(n*251)%4975))
    start=time.monotonic(); status=admit(assertion)
    if status != 'ok': raise RuntimeError('benchmark admission failed: '+status)
    value,size=read(assertion['nonce']); durations.append((time.monotonic()-start)*1000); sizes.append(size)
    assert len(value['rows'])==25 and size<=16384
ordered=sorted(durations)
print(f'PASS 20 sequential cross-process reads; p50_ms={ordered[9]:.1f}, p95_ms={ordered[18]:.1f}, max_ms={ordered[-1]:.1f}, max_body_bytes={max(sizes)} (includes local podman/psql overhead)',flush=True)

# Sparse/malformed projections fail closed instead of repeating or skipping a source position.
reset_trial()
query("delete from lab.rows where projection='10000000-0000-4000-8000-000000000004' and ordinal=5;")
gap=unsigned_test_issue(4); assert admit(gap)=='ok'
result,_=read(gap['nonce']); assert result=={'error':'projection_incomplete'}
print('PASS sparse projection fails closed rather than emitting an incorrect cursor',flush=True)

# Escaping-heavy rows remain individually under the DB constraint but can exceed a page budget.
reset_trial()
query("update lab.rows set item=jsonb_set(item,'{query}',to_jsonb(repeat(chr(1),150))) where projection='10000000-0000-4000-8000-000000000005' and ordinal<25;")
special=unsigned_test_issue(5); assert admit(special)=='ok'
first,size=read(special['nonce']); count=len(first['rows'])
assert 0<count<25 and size<=16384 and first['next_cursor']==count and first['has_more'] is True
continuation=unsigned_test_issue(5,request(5,cursor=count)); assert admit(continuation)=='ok'
second,size2=read(continuation['nonce']); assert second['cursor']==count and len(second['rows'])>0 and size2<=16384
print(f'PASS escaped-row byte budget stops before overflow and preserves cursor; first_rows={count}, first_body_bytes={size}, next_body_bytes={size2}',flush=True)

# Failure of DB admission backend is fail-closed in this harness; this is not a deployed service.
subprocess.run(['podman','stop','--time','2',container],capture_output=True,text=True,check=True,timeout=8)
p=query(admit_sql(unsigned_test_issue(1)),api=True,check=False,timeout=5)
assert p.returncode!=0
print('PASS backend outage yields no admission; production failure handling remains unverified',flush=True)
