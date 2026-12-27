import { expect, test } from 'bun:test'
import { appName, appSlug, checkSignup } from '../../scripts/check-signup'

const BASE = 'https://proj.supabase.co'
const LOGIN_PAGE = '<p>Sign in to GitHub\n to continue to <strong class="x">Coffee Break app</strong></p>'

type World = { github?: boolean; disableSignup?: boolean; clientId?: string; back?: string; apiStatus?: number; appPage?: string; loginPage?: string }

/** A fake internet: Supabase Auth, GitHub's sign-in page, GitHub's app API and app page. */
function world(w: World = {}) {
  const calls: string[] = []
  const fetchFn = async (url: string): Promise<Response> => {
    calls.push(url)
    const u = new URL(url)
    if (u.origin === BASE && u.pathname === '/auth/v1/settings') {
      return Response.json({ external: { github: w.github ?? true }, disable_signup: w.disableSignup ?? false })
    }
    if (u.origin === BASE && u.pathname === '/auth/v1/authorize') {
      const location = `https://github.com/login/oauth/authorize?client_id=${w.clientId ?? 'Iv23liABC'}&state=st-1`
      return new Response(null, { status: 302, headers: { location } })
    }
    if (u.origin === BASE && u.pathname === '/auth/v1/callback') {
      expect(u.searchParams.get('state')).toBe('st-1')
      expect(u.searchParams.get('error')).toBe('access_denied') // the sign-in is cancelled, never completed
      const location = w.back ?? 'http://127.0.0.1:5555/callback?error=access_denied&n=0123456789abcdef0123456789abcdef#error=access_denied'
      return new Response(null, { status: 302, headers: { location } })
    }
    if (u.origin === 'https://github.com' && u.pathname === '/login/oauth/authorize') return new Response(w.loginPage ?? LOGIN_PAGE)
    if (u.origin === 'https://api.github.com' && u.pathname === '/apps/coffee-break-app') return new Response('{}', { status: w.apiStatus ?? 200 })
    if (u.origin === 'https://github.com' && u.pathname === '/apps/coffee-break-app') return new Response(w.appPage ?? '<h1>Coffee Break app</h1>')
    throw new Error(`unexpected request: ${url}`)
  }
  return { calls, run: () => checkSignup(fetchFn, BASE, 'anon') }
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
    ['Helper callback allowed', true],
    ['GitHub app open to everyone', true],
  ])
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
  expect(cb.detail).toContain('http://127.0.0.1:*/callback*')
})

test('a disabled provider or closed sign-up fails', async () => {
  expect((await world({ github: false }).run())[0]).toMatchObject({ ok: false })
  expect((await world({ disableSignup: true }).run())[0]).toMatchObject({ ok: false })
})
