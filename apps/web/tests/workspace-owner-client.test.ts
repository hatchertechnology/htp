import { afterEach, expect, it, vi } from 'vitest'
import { computed, effectScope, nextTick, ref, watch } from 'vue'
import { useWorkspace } from '../app/composables/useWorkspace'
import { resolveWorkspaceOwnerPath } from '../shared/utils/workspace-owner-client'
const id = '00000000-0000-0000-0000-000000000001'
const base = 'https://api.example.test'
const reports = ['analytics/dashboard', 'bing/dashboard', 'insights/report', 'insights/history', 'business/location', 'analytics/property']
const repository = `/api/websites/${id}/repository`
afterEach(() => vi.unstubAllGlobals())
it('maps only implemented owner operations and preserves legacy paths', () => {
  for (const [path, method, target] of [
    ...reports.map(resource => [`/api/websites/${id}/${resource}`, ['business/location', 'analytics/property'].includes(resource) ? 'PUT' : 'POST', `/websites/${id}/${resource}`]),
    ['/api/websites?limit=100', 'GET', '/websites?limit=100'],
    ['/api/websites?limit=50&offset=100', 'GET', '/websites?limit=50&offset=100'],
    ...['properties', 'dashboard', 'inspection-history'].map(action => [`/api/websites/${id}/search/${action}`, 'POST', `/websites/${id}/search/${action}`]),
    [`/api/websites/${id}/search/inspect`, 'POST', `/websites/${id}/search/owner-inspect`],
    [repository, 'GET', `/websites/${id}/repository`],
    [repository, 'PUT', `/websites/${id}/repository`],
    [`${repository}/history`, 'GET', `/websites/${id}/repository`],
    [`${repository}/issues`, 'GET', `/websites/${id}/repository/issues`],
  ]) {
    expect(resolveWorkspaceOwnerPath(path!, method, true, `${base}/`)).toBe(`${base}${target}`)
    expect(resolveWorkspaceOwnerPath(path!, method, false, undefined)).toBe(path)
    expect(() => resolveWorkspaceOwnerPath(path!, method, true, 'https://api.test/path')).toThrow()
  }
  for (const [path, method] of [
    ...['inspect/', 'inspect/extra', 'inspect?x=1', 'owner-inspect', 'dataset', 'crawl-evidence', 'unknown', 'dashboard/', 'dashboard/extra', 'dashboard?x=1'].map(action => [`/api/websites/${id}/search/${action}`, 'POST']),
    ...['GET', 'PUT', 'DELETE', 'post', undefined].map(method => [`/api/websites/${id}/search/dashboard`, method]),
    ...['GET', 'PUT', 'DELETE', 'post', undefined].map(method => [`/api/websites/${id}/search/inspect`, method]),
    ...['invalid', id.replaceAll('-', '')].map(value => [`/api/websites/${value}/search/inspect`, 'POST']),
    ['/api/websites/invalid/search/dashboard', 'POST'],
    ...reports.flatMap(resource => ['GET', 'DELETE', ['business/location', 'analytics/property'].includes(resource) ? 'POST' : 'PUT'].map(method => [`/api/websites/${id}/${resource}`, method])),
    ...reports.flatMap(resource => [`/api/websites/invalid/${resource}`, `/api/websites/${id.replaceAll('-', '')}/${resource}`, `/api/websites/${id}/${resource}/`, `/api/websites/${id}/${resource}/extra`, `/api/websites/${id}/${resource}?x=1`].map(path => [path, ['business/location', 'analytics/property'].includes(resource) ? 'PUT' : 'POST'])),
    [repository, 'POST'], [`${repository}/issues`, 'PUT'], [`${repository}/history`, 'PUT'],
    [`${repository}/other`, 'GET'], [`${repository}/issues/extra`, 'GET'],
    ['/api/websites/invalid/repository', 'GET'], ['/api/websites?target=https://evil.test', 'GET'],
    ['https://evil.test/api/websites', 'GET'], ['/api/websites/../repository', 'GET'],
    ['/api/websites', 'DELETE'], ['/api/google/connect', 'GET'], ['/api/bing/callback', 'GET'],
  ]) expect(resolveWorkspaceOwnerPath(path!, method, true, undefined)).toBe(path)
})
it.each([true, false])('workspace forwards owner payloads, query, signal and response (static=%s)', async staticDashboard => {
  const states = new Map(), user = ref<{id: string} | null>({id: 'owner'})
  const payload = {items: [{id, fqdn: 'example.test'}], has_more: false}
  const fetch = vi.fn().mockResolvedValue(payload)
  vi.stubGlobal('useAuth', () => ({user, ready: ref(true), accessToken: async () => 'owner-token'}))
  vi.stubGlobal('useRuntimeConfig', () => ({public: {staticDashboard, apiBaseUrl: base}}))
  vi.stubGlobal('useState', (key: string, init: () => unknown) => { if (!states.has(key)) states.set(key, ref(init())); return states.get(key) })
  Object.entries({computed, watch, onMounted: vi.fn(), $fetch: fetch}).forEach(([key, value]) => vi.stubGlobal(key, value))
  const scope = effectScope(), ws = scope.run(() => useWorkspace())!
  try {
    await nextTick(); await Promise.resolve(); await Promise.resolve()
    expect(fetch).toHaveBeenCalledWith(staticDashboard ? `${base}/websites?limit=100&offset=0` : '/api/websites?limit=100&offset=0', {headers: {Authorization: 'Bearer owner-token'}, retry: 0})
    await vi.waitFor(() => expect(ws.sites.value).toEqual(payload.items))
    expect(ws.selectedId.value).toBe(id)
    const signal = new AbortController().signal
    for (const [path, options] of [
      ...['properties', 'dashboard', 'inspection-history'].map(action => [`/api/websites/${id}/search/${action}`, {method: 'POST', body: {site_url: 'sc-domain:example.test', start_date: '2026-10-01', end_date: '2026-10-30', url: 'https://example.test/', before_id: 12}, signal}]),
      [`/api/websites/${id}/search/inspect`, {method: 'POST', body: {site_url: 'sc-domain:example.test', url: 'https://example.test/'}, signal}],
      ...reports.map(resource => [`/api/websites/${id}/${resource}`, {method: ['business/location', 'analytics/property'].includes(resource) ? 'PUT' : 'POST', body: resource === 'analytics/property' ? {property_id: '123'} : resource === 'business/location' ? {location_id: 'locations/123', linked: false} : {start_date: '2026-10-01', end_date: '2026-10-30', ...(resource.startsWith('bing/') ? {} : {property_id: '123'}), ...(resource.startsWith('insights/') ? {kind: 'conversions', before_id: 12} : {})}, signal}]),
      [repository, {query: {start_date: '2026-10-01', end_date: '2026-10-30', before_id: 12}, signal}],
      [`${repository}/issues`, {query: {state: 'closed', page: 2}, signal}],
      ...[true, false].map(enabled => [repository, {method: 'PUT', body: {repository_url: enabled ? 'https://github.com/example/site' : null, branch: null, enabled}}]),
    ] as [string, Record<string, unknown>][]) {
      expect(await ws.request(path, options)).toBe(payload)
      expect(fetch).toHaveBeenLastCalledWith(resolveWorkspaceOwnerPath(path, options.method ?? 'GET', staticDashboard, base), {...options, headers: {Authorization: 'Bearer owner-token'}, retry: 0})
    }
    const propertyPath = `/api/websites/${id}/analytics/property`
    if (staticDashboard) {
      fetch.mockClear()
      await expect(ws.request(propertyPath, {method: 'PUT'})).rejects.toMatchObject({statusCode: 400})
      expect(fetch).not.toHaveBeenCalled()
    }
    for (const property_id of ['1', '12345678901234567890']) {
      const body = {property_id, extra: 'discard only in static mode'}
      expect(await ws.request(propertyPath, {method: 'PUT', body, signal})).toBe(payload)
      expect(fetch).toHaveBeenLastCalledWith(staticDashboard ? `${base}/websites/${id}/analytics/property` : propertyPath, {method: 'PUT', body: staticDashboard ? {property_id} : body, signal, headers: {Authorization: 'Bearer owner-token'}, retry: 0})
    }
    for (const body of [undefined, null, {}, {property_id: null}, ...['', '0', '01', ' 1', '1 ', '+1', '1.0', '1e2', '１２', '123456789012345678901', 123, true].map(property_id => ({property_id}))]) {
      fetch.mockClear()
      const result = ws.request(propertyPath, {method: 'PUT', body})
      if (staticDashboard) {
        await expect(result).rejects.toMatchObject({statusCode: 400, message: 'Enter a numeric GA4 property ID.'})
        expect(fetch).not.toHaveBeenCalled()
      } else {
        await result
        expect(fetch).toHaveBeenLastCalledWith(propertyPath, {method: 'PUT', body, headers: {Authorization: 'Bearer owner-token'}, retry: 0})
      }
    }
    const failure = Object.assign(new Error('No access'), {statusCode: 403, data: {error: 'No access'}})
    fetch.mockRejectedValueOnce(failure)
    await expect(ws.request(`/api/websites/${id}/insights/report`, {method: 'POST', body: {}})).rejects.toBe(failure)
    user.value = null; fetch.mockClear()
    await expect(ws.request(repository, {method: 'PUT'})).rejects.toThrow(/session has ended/)
    expect(fetch).not.toHaveBeenCalled()
  } finally { scope.stop() }
})

const rumSite = '7b0d7f0e-5a43-4c57-9a4e-0d1c2b3a4f5e', rumApi = 'https://api.example.test'
it('static dashboard: sends the RUM settings and data reads to the API', () => {
  expect(resolveWorkspaceOwnerPath(`/api/websites/${rumSite}/rum`, 'GET', true, rumApi)).toBe(`${rumApi}/websites/${rumSite}/rum`)
  expect(resolveWorkspaceOwnerPath(`/api/websites/${rumSite}/rum`, 'PUT', true, rumApi)).toBe(`${rumApi}/websites/${rumSite}/rum`)
  for (const part of ['summary', 'pages', 'errors', 'forms']) {
    const path = `/api/websites/${rumSite}/rum/${part}?from=2026-12-01T00%3A00%3A00Z&to=2026-12-08T00%3A00%3A00Z`
    expect(resolveWorkspaceOwnerPath(path, 'GET', true, rumApi)).toBe(`${rumApi}${path.slice(4)}`)
  }
})
it('static dashboard: leaves every other RUM-shaped path alone', () => {
  for (const [path, method] of [
    [`/api/websites/${rumSite}/rum/summary`, 'POST'],
    [`/api/websites/${rumSite}/rum/other`, 'GET'],
    [`/api/websites/${rumSite}/rum/summary?from=x&evil=1`, 'GET'],
    [`/api/websites/${rumSite}/rum`, 'DELETE'],
    [`/api/websites/not-a-uuid/rum`, 'GET'],
  ] as const) expect(resolveWorkspaceOwnerPath(path, method, true, rumApi)).toBe(path)
  expect(resolveWorkspaceOwnerPath(`/api/websites/${rumSite}/rum`, 'GET', false, rumApi)).toBe(`/api/websites/${rumSite}/rum`)
})

it('static dashboard: sends a site’s scan status and scan request to the API', () => {
  const path = `/api/websites/${id}/scans`
  for (const method of ['GET', 'POST']) {
    expect(resolveWorkspaceOwnerPath(path, method, true, `${base}/`)).toBe(`${base}/websites/${id}/scans`)
    expect(resolveWorkspaceOwnerPath(path, method, false, undefined)).toBe(path)
  }
})
it('static dashboard: leaves every other scan-shaped path alone', () => {
  for (const [other, method] of [
    ...['PUT', 'PATCH', 'DELETE', 'post', undefined].map(method => [`/api/websites/${id}/scans`, method]),
    ...[`/api/websites/${id}/scans/`, `/api/websites/${id}/scans/extra`, `/api/websites/${id}/scans?x=1`, `/api/websites/${id}/scan`, '/api/websites/not-a-uuid/scans']
      .flatMap(other => [[other, 'GET'], [other, 'POST']]),
  ]) expect(resolveWorkspaceOwnerPath(other!, method, true, base)).toBe(other)
})
