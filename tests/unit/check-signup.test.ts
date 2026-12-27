import { expect, test } from 'bun:test'
import { appName, appSlug, checkSignup } from '../../scripts/check-signup'

const BASE = 'https://proj.supabase.co'
const LOGIN_PAGE = '<p>Sign in to GitHub\n to continue to <strong class="x">Coffee Break app</strong></p>'

type World = {
  github?: boolean
  disableSignup?: boolean
  clientId?: string
  back?: string
  apiStatus?: number
  appPage?: string
  loginPage?: string
  /** Other switches of `/auth/v1/settings`, e.g. `{ email: true }`. */
  external?: Record<string, boolean>
  /** Redirect patterns that accept everything they are asked for (a hole in the allow-list). */
  open?: RegExp
  /** What an anonymous join of a public Realtime channel gets; absent = the check is not run. */
  join?: 'joined' | 'refused' | 'unknown'
}
const SITE = 'https://mod.cbreak.dev'

/** A fake internet: Supabase Auth, GitHub's sign-in page, GitHub's app API and app page. */
function world(w: World = {}) {
  const calls: string[] = []
  const asked: string[] = []
  const fetchFn = async (url: string): Promise<Response> => {
    calls.push(url)
    const u = new URL(url)
    if (u.origin === BASE && u.pathname === '/auth/v1/settings') {
      return Response.json({
        external: { github: w.github ?? true, email: false, phone: false, anonymous_users: false, google: false, ...w.external },
        disable_signup: w.disableSignup ?? false,
      })
    }
    if (u.origin === BASE && u.pathname === '/auth/v1/authorize') {
      // the state stands for the address this sign-in asked to come back to
      const state = `st-${asked.push(u.searchParams.get('redirect_to') ?? '')}`
      const location = `https://github.com/login/oauth/authorize?client_id=${w.clientId ?? 'Iv23liABC'}&state=${state}`
      return new Response(null, { status: 302, headers: { location } })
    }
    if (u.origin === BASE && u.pathname === '/auth/v1/callback') {
      expect(u.searchParams.get('error')).toBe('access_denied') // the sign-in is cancelled, never completed
      const to = asked[Number(u.searchParams.get('state')!.slice(3)) - 1]!
      const helper = to.startsWith('http://127.0.0.1:54555/callback?')
      const accepted = helper ? w.back === undefined : w.open?.test(to) === true
      const location = accepted ? `${to}${to.includes('?') ? '&' : '?'}error=access_denied#error=access_denied` : (helper && w.back) || `${SITE}?error=access_denied`
      return new Response(null, { status: 302, headers: { location } })
    }
    if (u.origin === 'https://github.com' && u.pathname === '/login/oauth/authorize') return new Response(w.loginPage ?? LOGIN_PAGE)
    if (u.origin === 'https://api.github.com' && u.pathname === '/apps/coffee-break-app') return new Response('{}', { status: w.apiStatus ?? 200 })
    if (u.origin === 'https://github.com' && u.pathname === '/apps/coffee-break-app') return new Response(w.appPage ?? '<h1>Coffee Break app</h1>')
    throw new Error(`unexpected request: ${url}`)
  }
  const join = w.join
  return { calls, asked, run: () => checkSignup(fetchFn, BASE, 'anon', join ? async () => join : undefined) }
}

test('appSlug and appName', () => {
  expect(appSlug('Coffee Break app')).toBe('coffee-break-app')
  expect(appSlug('  cbreak  ')).toBe('cbreak')
  expect(appSlug("Max's App!")).toBe('max-s-app')
  expect(appName(LOGIN_PAGE)).toBe('Coffee Break app')
  expect(appName('<p>Sign in</p>')).toBeNull()
})

test('a public GitHub App with the callback allowed passes every check', async () => {
  const checks = await world().run()
  expect(checks.map((c) => [c.name, c.ok])).toEqual([
    ['GitHub provider', true],
    ['Only GitHub accounts', true],
    ['Helper callback allowed', true],
    ['Foreign redirects refused', true],
    ['GitHub app open to everyone', true],
  ])
})

test('another way to get an account (email, anonymous, another provider) fails', async () => {
  for (const key of ['email', 'anonymous_users', 'phone', 'google']) {
    const only = (await world({ external: { [key]: true } }).run()).find((c) => c.name === 'Only GitHub accounts')!
    expect(only.ok).toBe(false)
    expect(only.detail).toContain(key)
  }
})

test('a redirect allow-list that lets a sign-in leave for another host fails, and names the address', async () => {
  // what `http://127.0.0.1:*/callback*` did until 2026-12-27: the part before @ is only a user name
  const checks = await world({ open: /^http:\/\/127\.0\.0\.1:[^/]*\/callback/ }).run()
  const r = checks.find((c) => c.name === 'Foreign redirects refused')!
  expect(r.ok).toBe(false)
  expect(r.detail).toContain('@')
  expect(r.detail).toContain('Redirect URLs')
  // and the plain case: any address at all
  expect((await world({ open: /^https:\/\/example\.com\// }).run()).find((c) => c.name === 'Foreign redirects refused')!.ok).toBe(false)
})

test('every foreign address the check tries is on another host than the helper', async () => {
  const w = world()
  await w.run()
  const foreign = w.asked.filter((a) => !a.startsWith('http://127.0.0.1:54555/callback?'))
  expect(foreign.length).toBeGreaterThanOrEqual(3)
  for (const a of foreign) expect(['127.0.0.1', 'localhost', '[::1]']).not.toContain(new URL(a).hostname)
})

test('public Realtime channels: open fails, private-only passes, no answer is unknown, no probe no line', async () => {
  const line = async (join?: 'joined' | 'refused' | 'unknown') => (await world({ join }).run()).find((c) => c.name === 'Realtime private only')
  expect(await line()).toBeUndefined()
  expect((await line('refused'))!.ok).toBe(true)
  expect((await line('unknown'))!.ok).toBeNull()
  const open = (await line('joined'))!
  expect(open.ok).toBe(false)
  expect(open.detail).toContain('Allow public access')
})

test('a private GitHub App fails, and says how to fix it', async () => {
  const checks = await world({ apiStatus: 404, appPage: '<p> Coffee Break app is a private\n      GitHub App.\n    </p>' }).run()
  const app = checks.at(-1)!
  expect(app.ok).toBe(false)
  expect(app.detail).toContain('PRIVATE GitHub App')
  expect(app.detail).toContain('Make public')
})

test('an app whose visibility cannot be read is unknown, not a failure', async () => {
  expect((await world({ apiStatus: 403 }).run()).at(-1)!.ok).toBeNull()
  expect((await world({ loginPage: '<p>Sign in</p>' }).run()).at(-1)!.ok).toBeNull()
})

test('a classic OAuth App needs no visibility check', async () => {
  const w = world({ clientId: 'Ov23liXYZ' })
  const checks = await w.run()
  expect(checks.at(-1)).toMatchObject({ ok: true })
  expect(w.calls.some((u) => u.includes('/apps/'))).toBe(false)
})

test('a callback that falls back to the Site URL fails', async () => {
  const checks = await world({ back: 'https://mod.cbreak.dev?error=access_denied' }).run()
  const cb = checks.find((c) => c.name === 'Helper callback allowed')!
  expect(cb.ok).toBe(false)
  expect(cb.detail).toContain('https://mod.cbreak.dev')
  // the advice must never be the pattern that let sign-ins leave for other hosts
  expect(cb.detail).not.toContain('127.0.0.1:*')
  expect(cb.detail).toContain('http://127.0.0.1:[0-9][0-9][0-9][0-9][0-9]/callback*')
})

test('a disabled provider or closed sign-up fails', async () => {
  expect((await world({ github: false }).run())[0]).toMatchObject({ ok: false })
  expect((await world({ disableSignup: true }).run())[0]).toMatchObject({ ok: false })
})
