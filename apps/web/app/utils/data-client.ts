import { PostgrestClient } from '@supabase/postgrest-js'

type Fetch = typeof fetch
export type FunctionError = { name: string; message: string; status?: number }
export type FunctionResult<T = any> = { data: T; error: null } | { data: null; error: FunctionError }

// PostgREST and platform functions behind the data API. Every request carries
// the identity provider's access token; there is no project API key.
export function createDataClient(dataUrl: string, accessToken: () => Promise<string | null>, baseFetch: Fetch = (...args) => fetch(...args)) {
  const base = dataUrl.replace(/\/+$/, '')

  const authorized: Fetch = async (input, init) => {
    const headers = new Headers(init?.headers)
    headers.delete('apikey')
    const token = await accessToken()
    if (token) headers.set('Authorization', `Bearer ${token}`)
    else headers.delete('Authorization')
    return baseFetch(input, { ...init, headers })
  }

  const rest = new PostgrestClient(`${base}/rest/v1`, { fetch: authorized })

  async function invoke<T = any>(name: string, options: { body?: unknown } = {}): Promise<FunctionResult<T>> {
    try {
      const response = await authorized(`${base}/functions/v1/${encodeURIComponent(name)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(options.body ?? {}),
      })
      if (!response.ok) return { data: null, error: { name: 'FunctionsHttpError', message: `Function returned status ${response.status}`, status: response.status } }
      const text = await response.text()
      let data: unknown = text
      try { data = text ? JSON.parse(text) : null } catch { /* not JSON: keep the text */ }
      return { data: data as T, error: null }
    } catch (cause) {
      return { data: null, error: { name: 'FunctionsFetchError', message: cause instanceof Error ? cause.message : 'Could not reach the function.' } }
    }
  }

  return {
    from: (relation: string) => rest.from(relation),
    rpc: (fn: string, args: Record<string, unknown> = {}) => rest.rpc(fn, args),
    functions: { invoke },
  }
}

export type DataClient = ReturnType<typeof createDataClient>
