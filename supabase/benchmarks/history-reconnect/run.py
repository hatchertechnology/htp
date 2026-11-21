#!/usr/bin/env python3
"""Disposable PG17 reconnect proof; actual scheduler/completion + offline provider adapters."""
import datetime as dt,json,os,pathlib,subprocess,time,uuid
ROOT=pathlib.Path(__file__).resolve().parents[2]
C='htp32-reconnect-'+str(os.getpid()); OWNER=str(uuid.uuid4());SITE=str(uuid.uuid4())
HOST='reconnect.example';TODAY=dt.datetime.now(dt.timezone.utc).date()
os.umask(0o077)
def cmd(args,**kw):
    result=subprocess.run(args,capture_output=True,**kw)
    if result.returncode:
        print(result.stderr.decode(),flush=True);result.check_returncode()
    return result
def q(sql):return cmd(['podman','exec','-i','-e','PGPASSWORD=local-only',C,'psql','-X','-v','ON_ERROR_STOP=1','-Atq','-h','127.0.0.1','-U','supabase_admin','-d','postgres'],input=sql.encode()).stdout.decode().strip()
def lit(x):return "'"+str(x).replace("'","''")+"'"
def rpc(name,body,role='service_role'):
    args=','.join(k+'=>'+(lit(json.dumps(v))+'::jsonb' if isinstance(v,(dict,list)) else 'null' if v is None else lit(v)) for k,v in body.items())
    auth="select set_config('request.jwt.claims',"+lit(json.dumps({'sub':OWNER,'is_anonymous':False}))+",true);" if role=='authenticated' else ''
    out=q('begin;set local role '+role+';'+auth+"select coalesce(to_jsonb(public."+name+'('+args+")),'null'::jsonb);commit;")
    return json.loads(out.splitlines()[-1])
def rows():return json.loads(q("select coalesce(jsonb_agg(to_jsonb(h) order by source,property_id,day),'[]') from public.provider_daily_history h"))
def jobs():return q("select jsonb_build_object('g',(select jsonb_agg(to_jsonb(j) order by id) from public.google_report_jobs j),'b',(select jsonb_agg(to_jsonb(j) order by id) from public.bing_report_jobs j))")
def views():
    before=jobs();results={}
    for kind in ['analytics','conversions','search','bing']:
        body={'p_website_id':SITE,'p_start_date':str(TODAY-dt.timedelta(days=130)),'p_end_date':str(TODAY-dt.timedelta(days=25))}
        if kind=='bing':result=rpc('read_bing_history',body,'authenticated')
        else:result=rpc('request_google_report',{**body,'p_kind':kind,'p_property_id':'sc-domain:'+HOST if kind=='search' else '123'},'authenticated')
        results[kind]=result['sync']['coverage']
    assert before==jobs(),'view changed job rows'
    return results
def provider(provider,job,ages):
    adapter.stdin.write(json.dumps({'provider':provider,'job':job,'today':str(TODAY),'ages':ages})+'\n');adapter.stdin.flush()
    line=adapter.stdout.readline();assert line,'fixture process stopped';return json.loads(line)
def finish_google(j,data=None,error=None):assert rpc('complete_google_report',{'p_job_id':j['id'],'p_lease':j['lease'],'p_generation':j['generation'],'p_data':data,'p_error':error}) is True
adapter=None
try:
    cmd(['podman','run','-d','--name',C,'--network','none','--memory','3g','--shm-size','512m','-e','POSTGRES_PASSWORD=local-only','public.ecr.aws/supabase/postgres:17.11.0.004','postgres','-D','/etc/postgresql','-c','cron.launch_active_jobs=off'])
    for _ in range(300):
        ready=subprocess.run(['podman','exec',C,'pg_isready','-h','127.0.0.1','-U','supabase_admin','-d','postgres'],capture_output=True)
        if ready.returncode==0:break
        time.sleep(.1)
    q("create or replace function auth.jwt() returns jsonb language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb$$;create or replace function auth.uid() returns uuid language sql stable as $$select (auth.jwt()->>'sub')::uuid$$;")
    for f in sorted((ROOT/'migrations').glob('*.sql')):
        print('migration',f.name,flush=True);q(f.read_text())
    q("insert into auth.users(id) values("+lit(OWNER)+");insert into public.websites(id,owner_id,fqdn,ga4_property_id) values("+','.join(map(lit,[SITE,OWNER,HOST,'123']))+");insert into public.google_connections(owner_id,encrypted_grant,scopes,status) values("+lit(OWNER)+",'offline',array['https://www.googleapis.com/auth/analytics.readonly','https://www.googleapis.com/auth/webmasters.readonly'],'disconnected');insert into public.bing_connections(owner_id,encrypted_grant,status) values("+lit(OWNER)+",'offline','disconnected');")
    adapter=subprocess.Popen([os.environ.get('DENO_BIN','deno'),'run','--no-prompt',str(pathlib.Path(__file__).with_name('provider-fixture.ts'))],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True)
    # Genuine stored prior snapshots; no exact requested-range job.
    for kind in ['analytics','conversions','search']:
        prop='sc-domain:'+HOST if kind=='search' else '123'
        id=q("insert into public.google_report_jobs(website_id,fqdn,kind,property_id,start_date,end_date) values("+','.join(map(lit,[SITE,HOST,kind,prop,str(TODAY-dt.timedelta(days=365)),str(TODAY-dt.timedelta(days=1))]))+") returning id")
        j={'kind':kind,'property_id':prop,'fqdn':HOST,'start_date':str(TODAY-dt.timedelta(days=365)),'end_date':str(TODAY-dt.timedelta(days=1))}
        data=provider('google',j,[5,100,250]);q("insert into public.google_report_snapshots(job_id,data) values("+lit(id)+','+lit(json.dumps(data))+"::jsonb)")
    bid=q("insert into public.bing_report_jobs(website_id,fqdn) values("+lit(SITE)+','+lit(HOST)+") returning id")
    q("insert into public.bing_report_snapshots(job_id,data) values("+lit(bid)+','+lit(json.dumps(provider('bing',{'fqdn':HOST},[5,100,250])))+'::jsonb)')
    old=rows();raw_before=q("select jsonb_build_object('g',(select jsonb_agg(jsonb_build_object('id',id,'hash',md5(data::text)) order by id) from public.google_report_snapshots),'b',(select jsonb_agg(jsonb_build_object('id',id,'hash',md5(data::text)) order by id) from public.bing_report_snapshots))")
    disconnected=views();assert all(v['state']=='partial' for v in disconnected.values())
    assert rpc('claim_google_report',{}) is None and rpc('claim_bing_report',{}) is None
    q("update public.google_connections set generation=gen_random_uuid(),status='connected';update public.bing_connections set generation=gen_random_uuid(),status='connected';")
    available=[2,28,29,30,57,58,120,364,365]
    recoveries={k:[] for k in ['analytics','conversions','search']};claimed=0
    for _ in range(200):
        j=rpc('claim_google_report',{})
        if not j:break
        claimed+=1
        if j['kind']=='properties':data={'properties':[{'siteUrl':'sc-domain:'+HOST,'permissionLevel':'siteOwner'}]}
        elif j['kind'] in recoveries:
            if j['collection_class']=='recovery':recoveries[j['kind']].append((j['start_date'],j['end_date']))
            data=provider('google',j,available+([479,480] if j['kind']=='search' else []))
        else:data={}
        finish_google(j,data)
    else:raise AssertionError('scheduler did not terminate bounded recovery')
    # Every supported older date was scheduled, including unavailable dates.
    for kind,windows in recoveries.items():
        horizon=480 if kind=='search' else 365
        for age in range(29,horizon+1):
            day=str(TODAY-dt.timedelta(days=age));assert any(a<=day<=b for a,b in windows),(kind,age)
        assert len(windows)==len(set(windows)) and all((dt.date.fromisoformat(b)-dt.date.fromisoformat(a)).days<=27 for a,b in windows)
    j=rpc('claim_bing_report',{});assert j
    assert rpc('complete_bing_report',{'p_job_id':j['id'],'p_lease':j['lease'],'p_generation':j['generation'],'p_data':provider('bing',j,available),'p_error':None})
    current=rows();bykey=lambda r:(r['source'],r['property_id'],r['day'])
    index={bykey(r):r for r in current};assert all(index[bykey(r)]==r for r in old),'prior rows changed'
    for kind in recoveries:
        for age in available+([479,480] if kind=='search' else []):assert any(r['source']==kind and r['day']==str(TODAY-dt.timedelta(days=age)) for r in current)
    recovered=views();assert all(v['observed_days']>disconnected[k]['observed_days'] for k,v in recovered.items())
    assert all(str(TODAY-dt.timedelta(days=31)) in v['missing_dates'] for v in recovered.values()),'omitted day fabricated'
    # A later real reconnect generation must revisit a previously successful,
    # partial window when the provider starts offering one of its omitted days.
    q("update public.google_connections set generation=gen_random_uuid(),status='disconnected';update public.bing_connections set generation=gen_random_uuid(),status='disconnected';")
    assert rpc('claim_google_report',{}) is None and rpc('claim_bing_report',{}) is None
    assert all(v['observed_days']==recovered[k]['observed_days'] for k,v in views().items())
    q("update public.google_connections set generation=gen_random_uuid(),status='connected';update public.bing_connections set generation=gen_random_uuid(),status='connected';")
    day31=str(TODAY-dt.timedelta(days=31));second_claims=0
    for _ in range(30):
        if all(any(r['source']==kind and r['day']==day31 for r in rows()) for kind in recoveries):break
        j=rpc('claim_google_report',{});assert j
        second_claims+=1
        if j['kind'] in recoveries:data=provider('google',j,[31])
        elif j['kind']=='properties':data={'properties':[{'siteUrl':'sc-domain:'+HOST}]}
        else:data={}
        finish_google(j,data)
    else:raise AssertionError('new generation did not revisit partial recovery')
    j=rpc('claim_bing_report',{});assert j
    assert rpc('complete_bing_report',{'p_job_id':j['id'],'p_lease':j['lease'],'p_generation':j['generation'],'p_data':provider('bing',j,[31]),'p_error':None})
    final=rows();index={bykey(r):r for r in final}
    assert all(index[bykey(r)]==r for r in current),'later reconnect changed prior canonical rows'
    assert all(day31 not in v['missing_dates'] and str(TODAY-dt.timedelta(days=32)) in v['missing_dates'] for v in views().values())
    # Originals remain exact in immutable snapshots; reconnect produced only additional snapshots.
    original=json.loads(raw_before)
    for provider_name,table in [('g','google_report_snapshots'),('b','bing_report_snapshots')]:
        for r in original[provider_name]:assert q('select md5(data::text) from public.'+table+' where id='+str(r['id']))==r['hash']
    print(json.dumps({'verdict':'PASS','base':'c93b064','native_pg':'17.11','google_claims':claimed,'recovery_windows':{k:len(v) for k,v in recoveries.items()},'prior_rows':len(old),'first_reconnect_rows':len(current),'final_rows':len(final),'second_generation_claims':second_claims,'second_generation_recovers_previously_omitted_day':True,'all_supported_missing_dates_scheduled':True,'prior_rows_and_snapshots_exact':True,'view_job_rows_unchanged':True,'partial_omitted_days_still_missing':True}))
finally:
    if adapter:adapter.terminate();adapter.wait(timeout=5)
    subprocess.run(['podman','rm','-f',C],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
