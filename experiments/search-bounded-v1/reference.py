"""Synthetic model only: no network, JWT/SQL authorization, immutable DB or admission."""
import datetime as dt
from dataclasses import dataclass
import json
import re
import uuid

VERSION = 'search_queries_v1'
MAX_BYTES, ROW_BYTES, MAX_ROWS, MAX_REQUEST, MAX_PROJECTION = 16_384, 1024, 5000, 4096, 8 * 1024 * 1024
FIELDS = {'version', 'website_id', 'property', 'start_date', 'end_date', 'snapshot_id', 'projection_id', 'cursor', 'limit'}


def encode(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(',', ':')).encode('utf-8')


def decode(raw):
    """Model a strict gateway; direct JSONB/PostgREST has no duplicate-key guarantee."""
    if not isinstance(raw, bytes) or len(raw) > MAX_REQUEST:
        raise ValueError('invalid request')
    def unique(pairs):
        out = {}
        for key, value in pairs:
            if key in out:
                raise ValueError('duplicate key')
            out[key] = value
        return out
    return json.loads(raw.decode('utf-8', 'strict'), object_pairs_hook=unique, parse_constant=lambda _: (_ for _ in ()).throw(ValueError('invalid number')))


def valid_property(prop, host):
    if not isinstance(prop, str) or not isinstance(host, str): return False
    try:
        if len(host.encode('utf-8')) > 253 or len(prop.encode('utf-8')) > 300: return False
    except UnicodeEncodeError: return False
    labels = host.split('.')
    if len(labels) < 2 or labels[-1].isdigit() or any(not re.fullmatch(r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?', label, re.ASCII) for label in labels): return False
    return prop in ('sc-domain:' + host, 'https://' + host + '/')


def validate(request):
    if not isinstance(request, dict) or set(request) != FIELDS or request['version'] != VERSION: raise ValueError('invalid request')
    site = request['website_id']
    try:
        if not isinstance(site, str) or str(uuid.UUID(site)) != site: raise ValueError()
        a, b = (dt.date.fromisoformat(request[k]) for k in ('start_date', 'end_date'))
        if a.isoformat() != request['start_date'] or b.isoformat() != request['end_date'] or b < a or (b-a).days >= 366: raise ValueError()
    except (ValueError, TypeError, AttributeError): raise ValueError('invalid request') from None
    if type(request['limit']) is not int or not 1 <= request['limit'] <= 25: raise ValueError('invalid request')
    sid, pid, cursor = (request[k] for k in ('snapshot_id', 'projection_id', 'cursor'))
    if sid is None and pid is None and cursor is None: return
    try:
        if (not isinstance(sid, str) or not re.fullmatch(r'[1-9][0-9]{0,18}', sid) or int(sid) > 9223372036854775807 or not isinstance(pid, str) or str(uuid.UUID(pid)) != pid or type(cursor) is not int or not 0 <= cursor <= MAX_ROWS): raise ValueError()
    except (ValueError, TypeError, AttributeError): raise ValueError('invalid request') from None


def row(value):
    if not isinstance(value, dict) or not isinstance(value.get('keys'), list) or len(value['keys']) != 1: return None
    query = value['keys'][0]
    if not isinstance(query, str) or len(query.encode('utf-8')) > 256: return None
    result = {'query': query}
    for key in ('clicks', 'impressions'):
        number = value.get(key)
        if type(number) is not int or not 0 <= number <= 9007199254740991: return None
        result[key] = number
    for key in ('ctr', 'position'):
        number = value.get(key)
        if type(number) not in (float, int) or not 0 <= number <= 1_000_000_000 or round(number, 6) != number: return None
        result[key] = number
    data = encode(result)
    return data if len(data) <= ROW_BYTES else None


@dataclass(frozen=True)
class Projection:
    """Immutable synthetic representation; real storage/ACL/invalidation not implemented."""
    projection_id: str
    source_id: str
    fetched_at: str
    rows: tuple[bytes | None, ...]


def materialize(source_id, fetched_at, projection_id, source_rows):
    """Write-side model only. Caller already holds input; raw acquisition is unbounded."""
    if str(uuid.UUID(projection_id)) != projection_id: raise ValueError('invalid projection')
    if not isinstance(source_rows, list): return None
    if len(source_rows) > MAX_ROWS: return None
    output, total = [], 0
    for value in source_rows:
        try: item = row(value)
        except (ValueError, TypeError, UnicodeEncodeError, OverflowError): item = None
        total += len(item) if item else 1
        if total > MAX_PROJECTION: return None
        output.append(item)
    return Projection(projection_id, source_id, fetched_at, tuple(output))


def unavailable(reason):
    return {'version': VERSION, 'state': 'unavailable', 'reason': reason, 'snapshot_id': None, 'projection_id': None, 'fetched_at': None, 'rows': [], 'examined': 0, 'omitted': 0, 'retained': None, 'has_more': False, 'next_cursor': None}


def page(request, caller, website, headers, projections):
    """Read only bounded metadata and projection rows; identities are synthetic fixtures."""
    validate(request)
    if not caller or caller != website['owner'] or request['website_id'] != website['id']: raise PermissionError('not available')
    if not valid_property(request['property'], website['host']): return unavailable('snapshot_changed' if request['snapshot_id'] is not None else 'unsupported_property')
    matching = [s for s in headers if s['site'] == website['id'] and s['host'] == website['host'] and s['property'] == request['property'] and s['start'] == request['start_date'] and s['end'] == request['end_date'] and s['kind'] == 'search']
    sid = request['snapshot_id']
    if sid is None:
        if not matching: return unavailable('no_snapshot')
        source = max(matching, key=lambda s: (s['fetched_at'], int(s['id'])))
    else:
        source = next((s for s in matching if s['id'] == sid), None)
        if source is None: return unavailable('snapshot_changed')
    projection = projections.get(source['id'])
    if projection is None: return unavailable('index_pending' if sid is None else 'snapshot_changed')
    if projection.source_id != source['id'] or projection.fetched_at != source['fetched_at'] or (sid is not None and projection.projection_id != request['projection_id']): return unavailable('snapshot_changed')
    cursor, length = request['cursor'] or 0, len(projection.rows)
    if cursor > length: raise ValueError('invalid request')
    result = {'version': VERSION, 'state': 'available', 'reason': None, 'snapshot_id': source['id'], 'projection_id': projection.projection_id, 'fetched_at': projection.fetched_at, 'rows': [], 'examined': 0, 'omitted': 0, 'retained': length, 'has_more': False, 'next_cursor': None}
    for index in range(cursor, min(length, cursor + request['limit'])):
        encoded_row = projection.rows[index]
        item = json.loads(encoded_row) if encoded_row is not None else None
        candidate = dict(result, rows=result['rows'] + ([item] if item is not None else []), examined=result['examined'] + 1, omitted=result['omitted'] + (item is None), has_more=index + 1 < length, next_cursor=index + 1 if index + 1 < length else None)
        if len(encode(candidate)) > MAX_BYTES:
            if result['examined'] == 0: raise ValueError('envelope exceeds budget')
            break
        result = candidate
    if len(encode(result)) > MAX_BYTES: raise ValueError('envelope exceeds budget')
    return result
