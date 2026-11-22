import copy
import unittest
from reference import VERSION, Projection, decode, encode, materialize, page, valid_property

SITE = '00000000-0000-4000-8000-000000000001'
PROJECTION = '00000000-0000-4000-8000-000000000011'
WEBSITE = {'id': SITE, 'owner': 'owner', 'host': 'www.example.com'}
REQUEST = {'version': VERSION, 'website_id': SITE, 'property': 'sc-domain:www.example.com', 'start_date': '2026-10-01', 'end_date': '2026-10-27', 'snapshot_id': None, 'projection_id': None, 'cursor': None, 'limit': 2}
ROW = {'keys': ['query'], 'clicks': 1, 'impressions': 2, 'ctr': .5, 'position': 2, 'secret': 'never return'}
HEADER = {'id': '11', 'site': SITE, 'host': 'www.example.com', 'property': REQUEST['property'], 'start': REQUEST['start_date'], 'end': REQUEST['end_date'], 'kind': 'search', 'fetched_at': '2026-10-27T12:00:00Z'}

class Contract(unittest.TestCase):
    def setUp(self):
        self.req, self.header = copy.deepcopy(REQUEST), copy.deepcopy(HEADER)
        self.rows = copy.deepcopy([ROW, ROW, ROW])
    def projection(self, rows=None): return materialize('11', self.header['fetched_at'], PROJECTION, self.rows if rows is None else rows)
    def call(self, rows=None): return page(self.req, 'owner', WEBSITE, [self.header], {'11': self.projection(rows)})
    def test_property_corpus(self):
        host = WEBSITE['host']
        for good in ('sc-domain:' + host, 'https://' + host + '/'):
            self.assertTrue(valid_property(good, host), good)
        for bad in ('sc-domain:example.com', 'sc-domain:badexample.com', 'SC-domain:'+host, 'https://WWW.example.com/', 'https://'+host+':443/', 'https://'+host+':444/', 'http://'+host+'/', 'https://u@'+host+'/', 'https://'+host, 'https://'+host+'/a/', 'https://'+host+'/a/../', 'https://'+host+'/%2f', 'https://'+host+'/?q=x', 'https://'+host+'/#x', 'https://'+host+'./', 'https://'+host+'\\/', 'https://éxample.com/'):
            self.assertFalse(valid_property(bad, host), bad)
        for host in ('127.0.0.1', '127.1', '127.0.0.01', '256.256.256.256', '0x7f.0.0.1', '2130706433', '[::1]', '::1', 'example.123', 'localhost', 'example..com', '-bad.example', 'bad-.example', 'EXAMPLE.com', 'bücher.example'):
            for prefix, suffix in (('sc-domain:', ''), ('https://', '/')): self.assertFalse(valid_property(prefix + host + suffix, host), host)
        for host in ('xn--bcher-kva.example', '123.example', 'a'*63 + '.example'):
            self.assertTrue(valid_property('sc-domain:' + host, host), host)
        self.assertFalse(valid_property('sc-domain:' + 'a'*64 + '.example', 'a'*64 + '.example'))
    def test_whitelist_pinning_latest_and_invalidation(self):
        projection = self.projection(); first = page(self.req, 'owner', WEBSITE, [self.header], {'11': projection})
        self.assertEqual((first['examined'], first['next_cursor'], first['omitted']), (2, 2, 0))
        self.assertEqual(set(first['rows'][0]), {'query','clicks','impressions','ctr','position'})
        self.req.update(snapshot_id=first['snapshot_id'], projection_id=first['projection_id'], cursor=first['next_cursor'])
        newer = dict(self.header, id='12', fetched_at='2026-10-28T12:00:00Z')
        last = page(self.req, 'owner', WEBSITE, [self.header, newer], {'11': projection})
        self.assertEqual((last['snapshot_id'], last['examined'], last['next_cursor']), ('11', 1, None))
        self.assertEqual(page(self.req, 'owner', WEBSITE, [newer], {'11': projection})['reason'], 'snapshot_changed')
        replaced = materialize('11', self.header['fetched_at'], '00000000-0000-4000-8000-000000000012', self.rows)
        self.assertEqual(page(self.req, 'owner', WEBSITE, [self.header], {'11': replaced})['reason'], 'snapshot_changed')
        changed = dict(self.header, fetched_at='2026-10-27T13:00:00Z')
        self.assertEqual(page(self.req, 'owner', WEBSITE, [changed], {'11': projection})['reason'], 'snapshot_changed')
        self.req = copy.deepcopy(REQUEST)
        self.assertEqual(page(self.req, 'owner', WEBSITE, [self.header,newer], {'11':projection})['reason'], 'index_pending')
    def test_ownership_host_binding_and_no_snapshot(self):
        with self.assertRaises(PermissionError): page(self.req, 'other', WEBSITE, [self.header], {})
        with self.assertRaises(PermissionError): page(self.req, None, WEBSITE, [self.header], {})
        self.assertEqual(page(self.req, 'owner', dict(WEBSITE, host='new.example.com'), [self.header], {})['reason'], 'unsupported_property')
        first = self.call(); self.req.update(snapshot_id=first['snapshot_id'], projection_id=first['projection_id'], cursor=first['next_cursor'])
        self.assertEqual(page(self.req, 'owner', dict(WEBSITE, host='new.example.com'), [self.header], {})['reason'], 'snapshot_changed')
        self.req = copy.deepcopy(REQUEST)
        self.assertEqual(page(self.req, 'owner', WEBSITE, [], {})['reason'], 'no_snapshot')
    def test_omissions_and_bounded_publication(self):
        invalid = dict(ROW, keys=['x'*257]); response = self.call([invalid, ROW, {'bad': 1}])
        self.assertEqual((response['examined'], response['omitted'], response['next_cursor']), (2,1,2))
        self.assertEqual(len(response['rows']),1)
        empty = self.call([]); self.assertEqual((empty['state'],empty['retained'],empty['rows']),('available',0,[]))
        self.assertIsNone(self.projection([ROW]*5001)); self.assertIsNone(self.projection({}))
        self.assertEqual(self.call([ROW]*5001)['reason'], 'index_pending')
    def test_wire_size_escaping_and_numeric_types(self):
        self.req['limit'] = 25
        noisy = dict(ROW, keys=['\x01'*256]); result = self.call([noisy]*25)
        self.assertLessEqual(len(encode(result)),16384); self.assertEqual(result['omitted'], 25)
        result = self.call([dict(ROW, keys=['\x01'*150])]*25)
        self.assertTrue(result['has_more']); self.assertLess(result['examined'],25)
        self.assertEqual(result['next_cursor'],result['examined']); self.assertLessEqual(len(encode(result)),16384)
        for key, value in [('clicks',True),('impressions',-1),('ctr',float('inf')),('position',1.1234567),('clicks',9007199254740992)]: self.assertEqual(self.call([dict(ROW, **{key:value})])['omitted'], 1)
    def test_read_uses_only_metadata_and_at_most_page_positions(self):
        class CountingRows:
            def __init__(self, values): self.values, self.accesses = values, []
            def __len__(self): return len(self.values)
            def __getitem__(self, index): self.accesses.append(index); return self.values[index]
        records = CountingRows(self.projection().rows)
        projection = Projection(PROJECTION, '11', self.header['fetched_at'], records)
        # Opaque data sentinel cannot be serialized or inspected by the read path.
        header = dict(self.header, data=object())
        result = page(self.req, 'owner', WEBSITE, [header], {'11':projection})
        self.assertEqual(records.accesses, [0,1]); self.assertEqual(result['examined'],2)
        # Simulates a separately enforced source-change invalidation, not a DB trigger test.
        self.req.update(snapshot_id='11', projection_id=PROJECTION, cursor=2)
        self.assertEqual(page(self.req, 'owner', WEBSITE, [header], {})['reason'], 'snapshot_changed')
    def test_gateway_request_cap_and_parser_limits(self):
        self.assertEqual(decode(encode(self.req)),self.req)
        with self.assertRaises(ValueError): decode(b'{"a":1,"a":2}')
        self.assertEqual(decode(b'{}' + b' '*4094), {})
        with self.assertRaises(ValueError): decode(b'{}' + b' '*4095)
        with self.assertRaises(UnicodeDecodeError): decode(b'\xff')
        for key, value in [('limit', True), ('limit', 26), ('cursor', 0), ('snapshot_id','1'), ('start_date','2026-02-30'), ('version','v2'), ('website_id','NOT-UUID')]:
            with self.assertRaises(ValueError, msg=key): page(dict(self.req, **{key:value}),'owner',WEBSITE,[self.header],{})
        with self.assertRaises(ValueError): page(dict(self.req, unknown=1),'owner',WEBSITE,[self.header],{})
        for update in ({'snapshot_id':'1'*20, 'projection_id':PROJECTION, 'cursor':1}, {'snapshot_id':'11', 'projection_id':'invalid', 'cursor':1}, {'snapshot_id':'11','projection_id':PROJECTION,'cursor':5001}):
            with self.assertRaises(ValueError): page(dict(self.req, **update),'owner',WEBSITE,[self.header],{})

if __name__ == '__main__': unittest.main()
