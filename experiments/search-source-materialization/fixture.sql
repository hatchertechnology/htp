-- Disposable synthetic experiment only. No production schema or privileges.
create table source(id int primary key, raw text not null, valid boolean not null default true);
create table projected(source_id int references source(id) on delete cascade, ordinal int, item jsonb not null, primary key(source_id,ordinal));
create function ingest(i int, raw_input text) returns void language plpgsql as $$
declare d jsonb; n int;
begin
 if octet_length(raw_input)>20000000 then raise exception 'source_limit'; end if;
 d:=raw_input::jsonb;
 if jsonb_typeof(d->'queries'->'rows') is distinct from 'array' then raise exception 'incomplete'; end if;
 n:=jsonb_array_length(d->'queries'->'rows');
 if n>5000 then raise exception 'row_limit'; end if;
 if exists(select 1 from jsonb_array_elements(d->'queries'->'rows') r where jsonb_typeof(r->'keys') is distinct from 'array' or jsonb_array_length(r->'keys')<>1 or jsonb_typeof(r->'keys'->0) is distinct from 'string' or octet_length(r->'keys'->>0)>1024 or jsonb_typeof(r->'clicks') is distinct from 'number' or jsonb_typeof(r->'impressions') is distinct from 'number' or jsonb_typeof(r->'ctr') is distinct from 'number' or jsonb_typeof(r->'position') is distinct from 'number') then raise exception 'invalid_row'; end if;
 insert into source values(i,raw_input,true);
 insert into projected select i, ord::int, jsonb_build_object('query',r->'keys'->0,'clicks',r->'clicks','impressions',r->'impressions','ctr',r->'ctr','position',r->'position') from jsonb_array_elements(d->'queries'->'rows') with ordinality x(r,ord);
end $$;
-- Same principle as the receipt fixture: any source UPDATE invalidates its projection.
create function invalidate_source() returns trigger language plpgsql as $$
begin
 new.valid:=false;
 delete from projected where source_id=old.id;
 return new;
end $$;
create trigger source_changed before update on source for each row execute function invalidate_source();
create function page(i int, cursor_pos int, lim int) returns text language plpgsql as $$
declare r record; rows jsonb:='[]'; candidate text; next_pos int:=cursor_pos; seen int:=0; more boolean:=false;
begin
 if i is null or cursor_pos is null or lim is null or cursor_pos<0 or lim<1 or lim>25 then raise exception 'bad_page'; end if;
 if not exists(select 1 from source where id=i and valid) then return '{"state":"snapshot_changed"}'; end if;
 -- One indexed range, bounded to limit + 1; the extra row establishes has_more.
 for r in select ordinal,item from projected where source_id=i and ordinal>cursor_pos order by ordinal limit lim+1 loop
  seen:=seen+1;
  if seen>lim then more:=true; exit; end if;
  -- false is one byte longer than true; reserve enough for either final value.
  candidate:=jsonb_build_object('state','available','rows',rows||jsonb_build_array(r.item),'next_cursor',r.ordinal,'has_more',false)::text;
  if octet_length(candidate)>16384 then more:=true; exit; end if;
  rows:=rows||jsonb_build_array(r.item); next_pos:=r.ordinal;
 end loop;
 if more and next_pos=cursor_pos then raise exception 'item_too_large'; end if;
 return jsonb_build_object('state','available','rows',rows,'next_cursor',next_pos,'has_more',more)::text;
end $$;
