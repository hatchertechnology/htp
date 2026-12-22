import { expect, it, vi } from 'vitest'
import { createDataClient } from '../app/utils/data-client'

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const headers = (call: unknown[]) => new Headers((call[1] as RequestInit).headers)

it('adds the bearer to PostgREST reads and RPCs, and never an apikey', async () => {
  const fetch = vi.fn(async (..._args: unknown[]) => json([{ id: 1 }]))
  const data = createDataClient('https://data.example/', async () => 'access-1', fetch as unknown as typeof globalThis.fetch)
  expect(await data.from('website_form_hosts').select('id,hostname').eq('website_id', 'w').order('hostname')).toMatchObject({ data: [{ id: 1 }], error: null })
  expect(await data.rpc('save_website_form', { p_name: 'Contact' })).toMatchObject({ error: null })
  expect(fetch.mock.calls.map(call => String(call[0]))).toEqual([
    'https://data.example/rest/v1/website_form_hosts?select=id%2Chostname&website_id=eq.w&order=hostname.asc',
    'https://data.example/rest/v1/rpc/save_website_form',
  ])
  expect(JSON.parse((fetch.mock.calls[1]![1] as RequestInit).body as string)).toEqual({ p_name: 'Contact' })
  for (const call of fetch.mock.calls) {
    expect(headers(call).get('Authorization')).toBe('Bearer access-1')
    expect(headers(call).has('apikey')).toBe(false)
  }
})

it('sends no Authorization header when there is no session', async () => {
  const fetch = vi.fn(async (..._args: unknown[]) => json({ message: 'JWT required' }, 401))
  const data = createDataClient('https://data.example', async () => null, fetch as unknown as typeof globalThis.fetch)
  const result = await data.from('websites').select('id')
  expect(result.data).toBeNull()
  expect(result.error).toMatchObject({ message: 'JWT required' })
  expect(headers(fetch.mock.calls[0]!).has('Authorization')).toBe(false)
})

it('invokes a function with a JSON body and the bearer', async () => {
  const fetch = vi.fn(async (..._args: unknown[]) => json({ ok: true }))
  const data = createDataClient('https://data.example', async () => 'access-1', fetch as unknown as typeof globalThis.fetch)
  expect(await data.functions.invoke('form-verify', { body: { host_id: 'h', token: 't' } })).toEqual({ data: { ok: true }, error: null })
  const [url, init] = fetch.mock.calls[0]! as [string, RequestInit]
  expect(url).toBe('https://data.example/functions/v1/form-verify')
  expect(init.method).toBe('POST')
  expect(JSON.parse(init.body as string)).toEqual({ host_id: 'h', token: 't' })
  expect(headers(fetch.mock.calls[0]!).get('Authorization')).toBe('Bearer access-1')
  expect(headers(fetch.mock.calls[0]!).get('Content-Type')).toBe('application/json')
  expect(headers(fetch.mock.calls[0]!).has('apikey')).toBe(false)
})

it('maps a non-2xx function response and a transport failure to { data: null, error }', async () => {
  const fetch = vi.fn(async (..._args: unknown[]) => json({ ok: false }, 422))
  const data = createDataClient('https://data.example', async () => 'access-1', fetch as unknown as typeof globalThis.fetch)
  const refused = await data.functions.invoke('form-verify', { body: {} })
  expect(refused.data).toBeNull()
  expect(refused.error).toMatchObject({ name: 'FunctionsHttpError', status: 422 })
  expect(typeof refused.error!.message).toBe('string')

  fetch.mockRejectedValueOnce(new TypeError('network down'))
  const lost = await data.functions.invoke('form-verify', { body: {} })
  expect(lost).toEqual({ data: null, error: { name: 'FunctionsFetchError', message: 'network down' } })
})

it('returns plain text when a function does not answer with JSON', async () => {
  const fetch = vi.fn(async (..._args: unknown[]) => new Response('done', { status: 200 }))
  const data = createDataClient('https://data.example', async () => 'access-1', fetch as unknown as typeof globalThis.fetch)
  expect(await data.functions.invoke('ping')).toEqual({ data: 'done', error: null })
})
