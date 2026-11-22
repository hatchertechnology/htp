import copy
import json
import unittest
from reference import VERSION, decode, encode, page, valid_property

SITE = '00000000-0000-4000-8000-000000000001'
WEBSITE = {'id': SITE, 'owner': 'owner', 'host': 'www.example.com'}
REQUEST = {'version': VERSION, 'website_id': SITE, 'property': 'sc-domain:www.example.com', 'start_date': '2026-10-01', 'end_date': '2026-10-27', 'snapshot_id': None, 'source_digest': None, 'cursor': None, 'limit': 2}
ROW = {'keys': ['query'], 'clicks': 1, 'impressions': 2, 'ctr': .5, 'position': 2, 'secret': 'never return'}
SNAPSHOT = {'id': '11', 'site': SITE, 'host': 'www.example.com', 'property': REQUEST['property'], 'start': REQUEST['start_date'], 'end': REQUEST['end_date'], 'kind': 'search', 'fetched_at': '2026-10-27T12:00:00Z', 'data': {'queries': {'rows': [ROW, ROW, ROW]}}}

class Contract(unittest.TestCase):
    def setUp(self):
        self.req = copy.deepcopy(REQUEST)
        self.snapshot = copy.deepcopy(SNAPSHOT)
    def call(self, rows=None):
        if rows is not None: self.snapshot['data']['queries']['rows'] = rows
        return page(self.req, 'owner', WEBSITE, [self.snapshot])
    def test_property_corpus(self):
        host = WEBSITE['host']
        for good in ('sc-domain:' + host, 'https://' + host + '/'):
            self.assertTrue(valid_property(good, host), good)
        for bad in ('sc-domain:example.com', 'sc-domain:badexample.com', 'SC-domain:'+host, 'https://WWW.example.com/', 'https://'+host+':443/', 'https://'+host+':444/', 'http://'+host+'/', 'https://u@'+host+'/', 'https://'+host, 'https://'+host+'/a/', 'https://'+host+'/a/../', 'https://'+host+'/%2f', 'https://'+host+'/?q=x', 'https://'+host+'/#x', 'https://'+host+'./', 'https://'+host+'\\/', 'https://éxample.com/'):
            self.assertFalse(valid_property(bad, host), bad)
        self.assertTrue(valid_property('sc-domain:xn--bcher-kva.example', 'xn--bcher-kva.example'))
    def test_whitelist_and_pinned_snapshot(self):
        first = self.call(); self.assertEqual((first['examined'], first['next_cursor'], first['omitted']), (2, 2, 0))
        self.assertEqual(set(first['rows'][0]), {'query','clicks','impressions','ctr','position'})
        self.req.update(snapshot_id=first['snapshot_id'], source_digest=first['source_digest'], cursor=first['next_cursor'])
        newer = dict(copy.deepcopy(self.snapshot), id='12', fetched_at='2026-10-28T12:00:00Z')
        last = page(self.req, 'owner', WEBSITE, [self.snapshot, newer])
        self.assertEqual(last['snapshot_id'], '11'); self.assertEqual(last['examined'], 1); self.assertIsNone(last['next_cursor'])
        changed_time = dict(self.snapshot, fetched_at='2026-10-27T13:00:00Z')
        self.assertEqual(page(self.req, 'owner', WEBSITE, [changed_time])['reason'], 'snapshot_changed')
        self.snapshot['data']['queries']['rows'][0]['keys'][0] = 'changed'
        self.assertEqual(self.call()['reason'], 'snapshot_changed')
        self.assertEqual(page(self.req, 'owner', WEBSITE, [newer])['reason'], 'snapshot_changed')
    def test_ownership_host_binding_and_no_snapshot(self):
        with self.assertRaises(PermissionError): page(self.req, 'other', WEBSITE, [self.snapshot])
        with self.assertRaises(PermissionError): page(self.req, None, WEBSITE, [self.snapshot])
        self.assertEqual(page(self.req, 'owner', dict(WEBSITE, host='new.example.com'), [self.snapshot])['reason'], 'unsupported_property')
        self.assertEqual(page(self.req, 'owner', WEBSITE, [])['reason'], 'no_snapshot')
    def test_omissions_empty_malformed_and_limits(self):
        invalid = dict(ROW, keys=['x'*257]); response = self.call([invalid, ROW, {'bad': 1}])
        self.assertEqual((response['examined'], response['omitted'], response['next_cursor']), (2,1,2))
        self.assertEqual(len(response['rows']),1)
        empty = self.call([]); self.assertEqual((empty['state'],empty['retained'],empty['rows']),('available',0,[]))
        self.assertEqual(self.call([ROW]*5001)['reason'], 'source_limit_exceeded')
        self.snapshot['data']['queries']['rows'] = {}
        self.assertEqual(page(self.req,'owner',WEBSITE,[self.snapshot])['reason'],'malformed_source')
    def test_wire_size_escaping_and_numeric_types(self):
        self.req['limit'] = 25
        noisy = dict(ROW, keys=['\x01'*256])
        result = self.call([noisy]*25)
        self.assertLessEqual(len(encode(result)),16384)
        self.assertEqual(result['omitted'], 25)  # escaped row exceeds 1024 bytes
        large_but_valid = dict(ROW, keys=['\x01'*150])
        bounded = self.call([large_but_valid]*25)
        self.assertTrue(bounded['has_more'])
        self.assertLess(bounded['examined'], 25)
        self.assertEqual(bounded['next_cursor'], bounded['examined'])
        self.assertLessEqual(len(encode(bounded)), 16384)
        for key, value in [('clicks',True),('impressions',-1),('ctr',float('inf')),('position',1.1234567),('clicks',9007199254740992)]:
            r = dict(ROW, **{key:value})
            # Non-JSON source is unavailable; representable invalid values are omitted.
            result = self.call([r])
            self.assertTrue(result['reason'] == 'malformed_source' or result['omitted'] == 1)
    def test_request_validation_and_duplicate_json(self):
        with self.assertRaises(ValueError): decode('{"a":1,"a":2}')
        for key, value in [('limit', True), ('limit', 26), ('cursor', 0), ('snapshot_id','1'), ('start_date','2026-02-30'), ('version','v2')]:
            r = dict(self.req, **{key:value})
            with self.assertRaises(ValueError, msg=key): page(r,'owner',WEBSITE,[self.snapshot])
        with self.assertRaises(ValueError): page(dict(self.req, unknown=1),'owner',WEBSITE,[self.snapshot])

if __name__ == '__main__': unittest.main()
