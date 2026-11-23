"""Independent synthetic verifier process; not production signing infrastructure."""
import base64, hashlib, hmac, json, os, sys, time, uuid
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, utils


def unb64(value):
    raw=base64.b64decode(value + '=' * (-len(value) % 4),altchars=b'-_',validate=True)
    if base64.urlsafe_b64encode(raw).rstrip(b'=').decode() != value: raise ValueError('noncanonical encoding')
    return raw
def pairs_unique(pairs):
    result = {}
    for key, value in pairs:
        if key in result: raise ValueError('duplicate')
        result[key] = value
    return result

def issue(payload):
    if set(payload) != {'token','request'}: raise ValueError('invalid input')
    request = payload['request']
    if not isinstance(request,dict) or set(request) != {'site','property','first_day','last_day','snapshot','projection','cursor','limit'}: raise ValueError('invalid request')
    if not isinstance(payload['token'],str) or len(payload['token']) > 4096: raise ValueError('bad token')
    parts=payload['token'].split('.')
    if len(parts)!=3: raise ValueError('bad token')
    header=json.loads(unb64(parts[0]),object_pairs_hook=pairs_unique)
    claims=json.loads(unb64(parts[1]),object_pairs_hook=pairs_unique)
    if header != {'alg':'ES256','kid':'fixture','typ':'JWT'}: raise ValueError('bad header')
    if claims.get('iss')!='fixture-issuer' or claims.get('aud')!='authenticated' or claims.get('role')!='authenticated' or claims.get('is_anonymous') is not False or type(claims.get('exp')) is not int or claims['exp'] <= int(time.time()): raise ValueError('bad claims')
    if 'nbf' in claims and (type(claims['nbf']) is not int or claims['nbf'] > int(time.time())): raise ValueError('bad nbf')
    subject=str(uuid.UUID(claims['sub']))
    if subject != claims['sub'] or subject == str(uuid.UUID(int=0)): raise ValueError('bad subject')
    sig=unb64(parts[2])
    if len(sig)!=64: raise ValueError('bad signature')
    public=serialization.load_pem_public_key(os.environ['LAB_JWT_PUBLIC'].encode())
    public.verify(utils.encode_dss_signature(int.from_bytes(sig[:32],'big'),int.from_bytes(sig[32:],'big')),('.'.join(parts[:2])).encode(),ec.ECDSA(hashes.SHA256()))
    if type(request['site']) is not int or not 1 <= request['site'] <= 2**31-1 or type(request['snapshot']) is not int or not 1 <= request['snapshot'] <= 2**63-1 or type(request['cursor']) is not int or not 0 <= request['cursor'] <= 5000 or type(request['limit']) is not int or not 1 <= request['limit'] <= 25: raise ValueError('bad bound')
    if str(uuid.UUID(request['projection'])) != request['projection']: raise ValueError('bad projection')
    if any(not isinstance(request[k],str) or '|' in request[k] for k in ('property','first_day','last_day')): raise ValueError('bad text')
    expiry=min(int(time.time())+9,claims['exp']); nonce=str(uuid.uuid4())
    message='|'.join(map(str,['v1',subject,request['site'],request['property'],request['first_day'],request['last_day'],request['snapshot'],request['projection'],request['cursor'],request['limit'],expiry,nonce]))
    signature=hmac.new(bytes.fromhex(os.environ['LAB_ASSERTION_KEY']),message.encode(),hashlib.sha256).hexdigest()
    return {'subject':subject, **request, 'expiry':expiry,'nonce':nonce,'signature':signature}

try:
    raw=sys.stdin.buffer.read(8193)
    if len(raw)>8192: raise ValueError('input limit')
    print(json.dumps(issue(json.loads(raw,object_pairs_hook=pairs_unique)),separators=(',',':')))
except Exception:
    print('{"error":"invalid"}')
    sys.exit(1)
