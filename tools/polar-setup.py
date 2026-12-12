#!/usr/bin/env python3
"""Replayable Polar store setup for Rain on Glass.

Creates: organization, one-time $4.99 product, downloadable DMG file,
downloadables benefit attached to the product, and a checkout link.
Usage: python3 polar_setup.py [sandbox|production]
Tokens live in this directory as <env>-token.json; created IDs in <env>-state.json.
"""
import json, os, sys, subprocess, hashlib, base64

HERE = os.path.expanduser('~/.config/rain-on-glass-polar')  # tokens and state, never in the repo
ENV = sys.argv[1] if len(sys.argv) > 1 else 'sandbox'
API = 'https://sandbox-api.polar.sh' if ENV == 'sandbox' else 'https://api.polar.sh'
DMG = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'macos', 'build', 'Rain-on-Glass-1.0.0.dmg')
SUCCESS_URL = 'https://rain-on-glass.longmaba.workers.dev/?thanks=1' + ('&env=sandbox' if ENV == 'sandbox' else '')
RETURN_URL = 'https://rain-on-glass.longmaba.workers.dev/'

def token():
    return json.load(open(os.path.join(HERE, f'{ENV}-token.json')))['access_token']

def api(method, path, body=None):
    args = ['curl', '-sS', '-X', method, f'{API}{path}',
            '-H', f'Authorization: Bearer {token()}',
            '-H', 'Content-Type: application/json', '-w', '\nHTTP %{http_code}']
    if body is not None:
        args += ['--data', json.dumps(body)]
    p = subprocess.run(args, capture_output=True, text=True)
    out, code = p.stdout.rsplit('\nHTTP ', 1)
    if code.strip() not in ('200', '201'):
        raise SystemExit(f'{method} {path} failed HTTP {code.strip()}: {out[:600]}')
    return json.loads(out)

state_path = os.path.join(HERE, f'{ENV}-state.json')
state = json.load(open(state_path)) if os.path.exists(state_path) else {}

def save():
    json.dump(state, open(state_path, 'w'), indent=2)
    os.chmod(state_path, 0o600)

# 1. Organization
if 'organization_id' not in state:
    for slug in ('rain-on-glass', 'rain-on-glass-app', 'rainglass'):
        try:
            org = api('POST', '/v1/organizations/', {'name': 'Rain on Glass', 'slug': slug})
            state['organization_id'] = org['id']; state['organization_slug'] = org['slug']
            save(); print('org created:', org['slug'], org['id']); break
        except SystemExit as e:
            if 'slug' in str(e).lower() and 'taken' in str(e).lower() or 'already' in str(e).lower():
                print('slug taken:', slug); continue
            raise
    else:
        raise SystemExit('no slug available')
else:
    print('org exists:', state['organization_slug'])

org = state['organization_id']

# 2. Product
if 'product_id' not in state:
    prod = api('POST', '/v1/products/', {
        'organization_id': org,
        'name': 'Rain on Glass for Mac',
        'description': ('Live rain-on-glass wallpaper for your Mac desktop. Animated rain, mist and '
                        'lightning behind your desktop icons, with menu-bar controls, presets, '
                        'image or video backgrounds, and battery-aware rendering. Requires macOS 14 or later. '
                        'One-time purchase, universal build for Apple silicon and Intel.'),
        'recurring_interval': None,
        'prices': [{'amount_type': 'fixed', 'price_amount': 499, 'price_currency': 'usd'}],
    })
    state['product_id'] = prod['id']; save()
    print('product created:', prod['id'])
else:
    print('product exists:', state['product_id'])

# 3. File upload (always re-upload if DMG changed, keyed by sha256)
data = open(DMG, 'rb').read()
sha = hashlib.sha256(data).digest()
sha_b64 = base64.b64encode(sha).decode()
size = len(data)
if state.get('file_sha256') != sha.hex() or 'file_id' not in state:
    created = api('POST', '/v1/files/', {
        'organization_id': org,
        'name': 'Rain-on-Glass-1.0.0.dmg',
        'mime_type': 'application/x-apple-diskimage',
        'size': size,
        'checksum_sha256_base64': sha_b64,
        'service': 'downloadable',
        'upload': {'parts': [{'number': 1, 'chunk_start': 0, 'chunk_end': size, 'checksum_sha256_base64': sha_b64}]},
    })
    fid = created['id']
    uparts = created['upload']['parts']
    etag = None
    for part in uparts:
        headers = []
        for hk, hv in (part.get('headers') or {}).items():
            headers += ['-H', f'{hk}: {hv}']
        chunk = data[part['chunk_start']:part['chunk_end']]
        tmpf = os.path.join(HERE, '.upload-part')
        open(tmpf, 'wb').write(chunk)
        hdrf = os.path.join(HERE, '.upload-hdrs')
        p = subprocess.run(['curl', '-sS', '-X', 'PUT', part['url'], '--data-binary', f'@{tmpf}',
                            '-D', hdrf, '-o', os.devnull, '-w', '%{http_code}'] + headers,
                           capture_output=True, text=True)
        os.remove(tmpf)
        if p.stdout.strip() != '200':
            raise SystemExit(f'part upload failed HTTP {p.stdout}: {p.stderr[:300]}')
        import re
        hdrs = open(hdrf).read()
        os.remove(hdrf)
        m = re.search(r'(?im)^etag:\s*"?([^"\r\n]+)"?\s*$', hdrs)
        etag = m.group(1) if m else None
        if not etag:
            raise SystemExit('no ETag in upload response headers: ' + hdrs[:300])
        print('part', part['number'], 'uploaded, etag:', etag)
    done = api('POST', f"/v1/files/{fid}/uploaded", {
        'id': created['upload']['id'],
        'path': created['upload']['path'],
        'parts': [{'number': 1, 'checksum_etag': etag, 'checksum_sha256_base64': sha_b64}],
    })
    state['file_id'] = fid; state['file_sha256'] = sha.hex()
    state['file_stale'] = True
    save()
    print('file uploaded:', fid, done.get('is_uploaded'))
else:
    print('file unchanged:', state['file_id'])

# 4. Benefit
if state.get('file_stale') and 'benefit_id' in state:
    api('PATCH', f"/v1/benefits/{state['benefit_id']}", {
        'type': 'downloadables',
        'properties': {'files': [state['file_id']], 'archived': {}},
    })
    state.pop('file_stale'); save()
    print('benefit updated to new file')
if 'benefit_id' not in state:
    ben = api('POST', '/v1/benefits/', {
        'organization_id': org,
        'type': 'downloadables',
        'description': 'Rain on Glass for Mac — macOS app',
        'properties': {'files': [state['file_id']], 'archived': {}},
    })
    state['benefit_id'] = ben['id']; save()
    print('benefit created:', ben['id'])
else:
    print('benefit exists:', state['benefit_id'])

# 5. Attach benefit to product
if not state.get('benefit_attached'):
    api('POST', f"/v1/products/{state['product_id']}/benefits", {'benefits': [state['benefit_id']]})
    state['benefit_attached'] = True; save()
    print('benefit attached to product')

# 6. Checkout link
if 'checkout_url' not in state:
    link = api('POST', '/v1/checkout-links/', {
        'payment_processor': 'stripe',
        'product_id': state['product_id'],
        'label': 'Website buy button',
        'success_url': SUCCESS_URL,
        'return_url': RETURN_URL,
        'allow_discount_codes': True,
    })
    state['checkout_url'] = link['url']; state['checkout_link_id'] = link['id']; save()
    print('checkout link created')
else:
    print('checkout link exists')

print()
print('ENV:', ENV)
print('org slug:', state['organization_slug'])
print('checkout url:', state['checkout_url'])
