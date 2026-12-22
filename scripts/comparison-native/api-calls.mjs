// The dashboard reaches comparison data through the API's independent-* routes;
// each route runs exactly one database function (apps/api/src/independent_audit.rs).
// Returns that function's name for a browser request to the API, or null.
export function rpcFor(request, url) {
  const match = /^\/websites\/[0-9a-f-]{36}\/(independent-[a-z]+)(?:\/([^/]+))?$/.exec(url.pathname)
  if (!match || request.method() === 'OPTIONS') return null
  const [, kind, item] = match, method = request.method()
  if (kind === 'independent-audits') return method === 'POST' ? 'import_independent_audit' : 'independent_audit_history'
  if (kind === 'independent-comparisons') {
    if (method === 'POST') return request.postDataJSON()?.semantics ? 'save_independent_comparison_versioned' : 'save_independent_comparison'
    return item ? 'independent_comparison_detail' : 'independent_comparison_history'
  }
  if (kind === 'independent-evidence') return item === 'fingerprint' ? 'independent_evidence_fingerprint' : method === 'DELETE' ? 'delete_independent_audit_evidence' : null
  return null
}
// A stand-in answer the page can read from the dashboard's origin.
export const answer = (route, web, json) => route.fulfill({ json, headers: { 'access-control-allow-origin': web } })
