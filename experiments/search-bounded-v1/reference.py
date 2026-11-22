"""Synthetic reference only: no network, JWT validation, SQL, grants or admission."""
import datetime as dt
import hashlib
import json
import re
import uuid

VERSION = 'search_queries_v1'
MAX_BYTES = 16_384
ROW_BYTES = 1024
MAX_ROWS = 5000
FIELDS = {'version', 'website_id', 'property', 'start_date', 'end_date', 'snapshot_id', 'source_digest', 'cursor', 'limit'}


def encode(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(',', ':')).encode('utf-8')


def decode(raw):
    def unique(pairs):
        out = {}
        for key, value in pairs:
            if key in out:
                raise ValueError('duplicate key')
            out[key] = value
        return out
    return json.loads(raw, object_pairs_hook=unique, parse_constant=lambda _: (_ for _ in ()).throw(ValueError('invalid number')))


def valid_property(prop, host):
    if not isinstance(prop, str) or not isinstance(host, str):
        return False
    try:
        if len(host.encode('utf-8')) > 253 or len(prop.encode('utf-8')) > 300:
            return False
    except UnicodeEncodeError:
        return False
    labels = host.split('.')
    if len(labels) < 2 or any(not re.fullmatch(r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?', label, re.ASCII) for label in labels):
        return False
    return prop in ('sc-domain:' + host, 'https://' + host + '/')


def validate(request):
    if not isinstance(request, dict) or set(request) != FIELDS or request['version'] != VERSION:
        raise ValueError('invalid request')
    site = request['website_id']
    if not isinstance(site, str) or str(uuid.UUID(site)) != site:
        raise ValueError('invalid request')
    try:
        a, b = (dt.date.fromisoformat(request[k]) for k in ('start_date', 'end_date'))
        if a.isoformat() != request['start_date'] or b.isoformat() != request['end_date'] or b < a or (b-a).days >= 366:
            raise ValueError()
    except (ValueError, TypeError):
        raise ValueError('invalid request') from None
    limit = request['limit']
    if type(limit) is not int or not 1 <= limit <= 25:
        raise ValueError('invalid request')
    sid, digest, cursor = (request[k] for k in ('snapshot_id', 'source_digest', 'cursor'))
    if sid is None and digest is None and cursor is None:
        return
    if (not isinstance(sid, str) or not re.fullmatch(r'[1-9][0-9]{0,18}', sid)
            or int(sid) > 9223372036854775807 or not isinstance(digest, str)
            or not re.fullmatch(r'[0-9a-f]{64}', digest) or type(cursor) is not int or not 0 <= cursor <= MAX_ROWS):
        raise ValueError('invalid request')


def row(value):
    if not isinstance(value, dict) or not isinstance(value.get('keys'), list) or len(value['keys']) != 1:
        return None
    query = value['keys'][0]
    if not isinstance(query, str) or len(query.encode('utf-8')) > 256:
        return None
    result = {'query': query}
    for key in ('clicks', 'impressions'):
        number = value.get(key)
        if type(number) is not int or not 0 <= number <= 9007199254740991:
            return None
        result[key] = number
    for key in ('ctr', 'position'):
        number = value.get(key)
        if type(number) not in (float, int) or not 0 <= number <= 1_000_000_000 or round(number, 6) != number:
            return None
        result[key] = number
    return result if len(encode(result)) <= ROW_BYTES else None


def unavailable(reason):
    return {'version': VERSION, 'state': 'unavailable', 'reason': reason, 'snapshot_id': None, 'source_digest': None, 'fetched_at': None, 'rows': [], 'examined': 0, 'omitted': 0, 'retained': None, 'has_more': False, 'next_cursor': None}


def page(request, caller, website, snapshots):
    """Identity and snapshots are caller-supplied synthetic fixture objects, not real auth."""
    validate(request)
    if not caller or caller != website['owner'] or request['website_id'] != website['id']:
        raise PermissionError('not available')
    if not valid_property(request['property'], website['host']):
        return unavailable('unsupported_property')
    matching = [s for s in snapshots if s['site'] == website['id'] and s['host'] == website['host'] and s['property'] == request['property'] and s['start'] == request['start_date'] and s['end'] == request['end_date'] and s['kind'] == 'search']
    sid = request['snapshot_id']
    if sid is None:
        if not matching:
            return unavailable('no_snapshot')
        source = max(matching, key=lambda s: (s['fetched_at'], int(s['id'])))
    else:
        source = next((s for s in matching if s['id'] == sid), None)
        if source is None:
            return unavailable('snapshot_changed')
    try:
        values = source['data']['queries']['rows']
        if not isinstance(values, list):
            return unavailable('malformed_source')
        digest = hashlib.sha256(encode({'fetched_at': source['fetched_at'], 'rows': values})).hexdigest()
    except (KeyError, TypeError, ValueError, UnicodeEncodeError):
        return unavailable('malformed_source')
    if sid is not None and digest != request['source_digest']:
        return unavailable('snapshot_changed')
    if len(values) > MAX_ROWS:
        return unavailable('source_limit_exceeded')
    cursor = request['cursor'] or 0
    if cursor > len(values):
        raise ValueError('invalid request')
    result = {'version': VERSION, 'state': 'available', 'reason': None, 'snapshot_id': source['id'], 'source_digest': digest, 'fetched_at': source['fetched_at'], 'rows': [], 'examined': 0, 'omitted': 0, 'retained': len(values), 'has_more': False, 'next_cursor': None}
    for index in range(cursor, min(len(values), cursor + request['limit'])):
        try:
            item = row(values[index])
        except (ValueError, TypeError, UnicodeEncodeError, OverflowError):
            item = None
        candidate = dict(result, rows=result['rows'] + ([item] if item is not None else []), examined=result['examined'] + 1, omitted=result['omitted'] + (item is None), has_more=index + 1 < len(values), next_cursor=index + 1 if index + 1 < len(values) else None)
        if len(encode(candidate)) > MAX_BYTES:
            if result['examined'] == 0:
                raise ValueError('envelope exceeds budget')
            break
        result = candidate
    if not result['examined'] and cursor == len(values):
        result['has_more'], result['next_cursor'] = False, None
    if len(encode(result)) > MAX_BYTES:
        raise ValueError('envelope exceeds budget')
    return result
