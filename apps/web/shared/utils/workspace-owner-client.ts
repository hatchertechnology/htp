import { websiteApiOrigin } from './websites-client'

const PROPERTY = /^\/api(\/websites\/[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}\/analytics\/property)$/

const REPORT = /^\/api(\/websites\/[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}\/(?:analytics\/dashboard|bing\/dashboard|insights\/(?:report|history)|business\/location))$/

const REPOSITORY = /^\/api(\/websites\/[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}\/repository)(?:\/(history|issues))?$/

// Real user monitoring: the settings resource, and four reads that take only a time range.
const RUM = /^\/api(\/websites\/[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}\/rum(\/(?:summary|pages|errors|forms)(?:\?from=[0-9A-Za-z%.:+-]+&to=[0-9A-Za-z%.:+-]+)?)?)$/

// Site scans: read the status, or ask for one.
const SCANS = /^\/api(\/websites\/[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}\/scans)$/

// Closed owner REST mappings used by the workspace. Query/body/response shapes
// match the Nitro proxies; the history alias also proxies to the base resource.
export function resolveWorkspaceOwnerPath(path: string, method: unknown, staticDashboard: boolean, apiBaseUrl: unknown): string {
  if (!staticDashboard) return path
  if (method === 'GET' && /^\/api\/websites(?:\?(?:limit|offset)=\d+(?:&(?:limit|offset)=\d+)*)?$/.test(path)) {
    return `${websiteApiOrigin(apiBaseUrl)}${path.slice(4)}`
  }
  // Saved Search reads are pure owner proxies. Evidence routes retain an
  // additional Nitro rollout gate. Live inspection uses the owner bridge.
  if (method === 'POST' && /^\/api\/websites\/[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}\/search\/(?:properties|dashboard|inspection-history)$/.test(path)) {
    return `${websiteApiOrigin(apiBaseUrl)}${path.slice(4)}`
  }
  if (method === 'POST' && /^\/api\/websites\/[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}\/search\/inspect$/.test(path)) {
    return `${websiteApiOrigin(apiBaseUrl)}${path.slice(4).replace(/\/inspect$/, '/owner-inspect')}`
  }
  const report = REPORT.exec(path)
  if (report && method === (path.endsWith('/business/location') ? 'PUT' : 'POST')) {
    return `${websiteApiOrigin(apiBaseUrl)}${report[1]}`
  }
  const property = PROPERTY.exec(path)
  if (property && method === 'PUT') return `${websiteApiOrigin(apiBaseUrl)}${property[1]}`
  const rum = RUM.exec(path)
  if (rum && (method === 'GET' || (method === 'PUT' && !rum[2]))) return `${websiteApiOrigin(apiBaseUrl)}${rum[1]}`
  const scans = SCANS.exec(path)
  if (scans && (method === 'GET' || method === 'POST')) return `${websiteApiOrigin(apiBaseUrl)}${scans[1]}`
  const match = REPOSITORY.exec(path)
  if (!match || !(method === 'GET' || (method === 'PUT' && !match[2]))) return path
  return `${websiteApiOrigin(apiBaseUrl)}${match[1]}${match[2] === 'issues' ? '/issues' : ''}`
}

// Match Nitro's binding contract before REST can interpret null/omission as clear.
export function workspaceOwnerBody(path: string, method: unknown, staticDashboard: boolean, body: unknown): unknown {
  if (!staticDashboard || method !== 'PUT' || !PROPERTY.test(path)) return body
  const property = (body as { property_id?: unknown } | null)?.property_id
  if (typeof property !== 'string' || !/^[1-9][0-9]{0,19}$/.test(property)) {
    throw Object.assign(new Error('Enter a numeric GA4 property ID.'), { statusCode: 400 })
  }
  return { property_id: property }
}
