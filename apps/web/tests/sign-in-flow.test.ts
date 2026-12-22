import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { expect, it, vi } from 'vitest'
import * as returnPath from '../shared/utils/return-path'
import * as publicRoutes from '../shared/utils/public-routes'
import { returnPathFromState, signInState, toAuthUser } from '../app/utils/identity'

// Runs a component's real <script setup> at synthetic Nuxt/Vue boundaries.
function script(path: string, expose: string, context: Record<string, unknown>) {
  const source = readFileSync(new URL(path, import.meta.url), 'utf8').split('<script setup lang="ts">')[1]!.split('</script>')[0]!
  const js = ts.transpileModule(`${source}\nglobalThis.demo={${expose}};`, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const sandbox: Record<string, any> = { exports: {}, require: () => ({ ...returnPath, ...publicRoutes }), ref: (value: unknown) => ({ value }), ...context }
  runInNewContext(js, sandbox)
  return sandbox.demo
}

it('maps the provider profile to the dashboard user', () => {
  expect(toAuthUser({ profile: { sub: '42', email: 'a@example.invalid' } })).toEqual({ id: '42', email: 'a@example.invalid', is_anonymous: false })
  expect(toAuthUser({ profile: { sub: '42' } })).toEqual({ id: '42', email: null, is_anonymous: false })
  for (const value of [null, undefined, {}, { profile: {} }, { profile: { sub: '' } }, { profile: { sub: 7 } }]) expect(toAuthUser(value as never)).toBeNull()
})

it('passes a safe return path through the sign-in state and validates it on the way back', () => {
  for (const path of ['/', '/websites', '/websites/?tab=x#y', '/forms/confirm#r:t']) {
    expect(returnPathFromState(JSON.parse(JSON.stringify(signInState(path))))).toBe(path)
  }
  for (const bad of ['https://evil.test', 'http://evil.test/x', '//evil.test', '/\\evil.test', '/%2F%2Fevil.test', 'javascript:alert(1)', 'websites', '', '/sign-in', '/SIGN-IN?redirect=/', '/auth/callback', '/auth/callback/?code=1', '/Auth/Callback', null, undefined, 3, {}]) {
    expect(signInState(bad), String(bad)).toEqual({ returnPath: '/' })
    expect(returnPathFromState({ returnPath: bad }), String(bad)).toBe('/')
  }
  for (const state of [null, undefined, 'https://evil.test', '//evil.test', 5, [], {}]) expect(returnPathFromState(state)).toBe('/')
})

it('the sign-in button hands only a validated return path to the provider redirect', async () => {
  for (const [redirect, expected] of [['/websites?tab=x', '/websites?tab=x'], ['https://evil.test', '/'], ['//evil.test', '/'], ['/sign-in', '/'], [undefined, '/'], [['/connections', '/other'], '/connections']] as const) {
    const signIn = vi.fn(async () => {})
    const form = script('../app/components/SignInForm.vue', 'submit,busy,error', { useAuth: () => ({ ready: { value: true }, signIn }), useRoute: () => ({ query: { redirect } }) })
    await form.submit()
    expect(signIn, String(redirect)).toHaveBeenCalledExactlyOnceWith(expected)
    expect(form.error.value).toBe('')
  }
})

it('the sign-in button reports a provider that cannot be reached and can be retried', async () => {
  const signIn = vi.fn(async () => { throw new Error('discovery failed') })
  const form = script('../app/components/SignInForm.vue', 'submit,busy,error', { useAuth: () => ({ ready: { value: true }, signIn }), useRoute: () => ({ query: {} }) })
  await form.submit()
  expect(form.error.value).toContain('Could not reach the sign-in service')
  expect(form.busy.value).toBe(false)
})

async function callback(completeSignIn: () => Promise<string>) {
  const mounted: (() => Promise<void>)[] = []
  const navigateTo = vi.fn(async () => {})
  const page = script('../app/pages/auth/callback.vue', 'error', {
    useHead: () => {}, definePageMeta: () => {}, useNuxtApp: () => ({ $identity: { completeSignIn } }), navigateTo,
    onMounted: (fn: () => Promise<void>) => mounted.push(fn),
  })
  await mounted[0]!()
  return { page, navigateTo }
}

it('the callback page replaces itself with the return path the session layer validated', async () => {
  const { page, navigateTo } = await callback(async () => '/websites?tab=x')
  expect(navigateTo).toHaveBeenCalledExactlyOnceWith('/websites?tab=x', { replace: true })
  expect(page.error.value).toBe('')
})

it('the callback page shows a plain error and does not navigate when the exchange fails', async () => {
  const { page, navigateTo } = await callback(async () => { throw new Error('No matching state found in storage') })
  expect(navigateTo).not.toHaveBeenCalled()
  expect(page.error.value).toContain('Sign-in could not be completed')
  expect(page.error.value).not.toContain('state')
})
