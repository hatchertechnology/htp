#!/usr/bin/env python3
"""Generate the offline FixtureTransport crawl; no network fallback is possible.

generate_fixture.py OUT [RESOURCES] [HOST=PAGES:RESOURCES ...]

The first site is always https://fixture.example with 57 pages and RESOURCES files.
"""
import json
import sys


def entry(status, mime, body):
    return {'status': status, 'headers': {'content-type': mime}, 'body': body}


def site(name, pages, resources):
    host = f'https://{name}'
    responses = {host + '/robots.txt': entry(404, 'text/plain', ''), host + '/sitemap.xml': entry(404, 'text/plain', '')}
    for i in range(pages):
        assets = ''.join(f'<link rel="stylesheet" href="/r{k}.css">' for k in range(i, resources, pages))
        links = ''.join(f'<a href="/p{(i+j)%pages}">page</a>' for j in range(1, 4))
        external = ''.join(f'<a href="https://outside.example/{i}/{j}">external</a>' for j in range(8))
        body = f'<html lang="en"><head><title>Fixture page {i}</title>{assets}</head><body><h1>Fixture {i}</h1>{links}{external}</body></html>'
        responses[host + ('/' if i == 0 else f'/p{i}')] = entry(200, 'text/html', body)
    # Links to /p0 must resolve to the home page too.
    responses[host + '/p0'] = responses[host + '/']
    for i in range(resources):
        responses[f'{host}/r{i}.css'] = entry(200, 'text/css', 'body { color: #222; }')
    return responses


if __name__ == '__main__':
    responses = site('fixture.example', 57, int(sys.argv[2]) if len(sys.argv) > 2 else 400)
    for extra in sys.argv[3:]:
        name, size = extra.split('=')
        responses |= site(name, *map(int, size.split(':')))
    with open(sys.argv[1], 'w') as f:
        json.dump(responses, f, separators=(',', ':'))
