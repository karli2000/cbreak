// A logout must stick: on this machine whatever the network does, and for every other helper
// process that still holds the same login (another Claude Code session).
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createFetchHandler, routes, type Ctx } from '../../plugin/helper/api'
import { AuthStore, authFileName, createHelperClient, ensureFreshSession, peekSession } from '../../plugin/helper/auth'
import type { HelperEvent } from '../../plugin/shared/protocol'

const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
const exp = Math.floor(Date.now() / 1000) + 3600
const ACCESS = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: 'u1', session_id: 'sess-1', exp, role: 'authenticated' })}.sig`
const REFRESH = 'refresh-1'

type Auth = {
  url: string
  calls: string[]
  logouts: string[]
  hang: boolean
  /** The access token a refresh answers with; absent = refreshes are refused. */
  refreshTo?: string
  /** Runs once while a refresh request is being answered. */
  onRefresh?: () => Promise<void>
  release(): void
  stop(): Promise<void>
}

/** A fake Supabase: the auth routes a helper touches, plus the account-deletion RPC. */
function fakeBackend(): Auth {
  let waiting: (() => void)[] = []
  const a: Auth = {
    url: '',
    calls: [],
    logouts: [],
    hang: false,
    release: () => {
      a.hang = false
      for (const w of waiting.splice(0)) w()
    },
    stop: async () => {
      a.release()
      await server.stop(true)
    },
  }
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const u = new URL(req.url)
      a.calls.push(`${req.method} ${u.pathname}${u.search}`)
      if (u.pathname === '/auth/v1/user') return Response.json({ id: 'u1', aud: 'authenticated', role: 'authenticated', email: 'x@test.local' })
      if (u.pathname === '/auth/v1/logout') {
        if (a.hang) await new Promise<void>((r) => waiting.push(r))
        a.logouts.push(`${u.searchParams.get('scope')} ${req.headers.get('authorization')}`)
        return new Response(null, { status: 204 })
      }
      if (u.pathname === '/auth/v1/token' && a.onRefresh) {
        const run = a.onRefresh
        a.onRefresh = undefined
        await run()
        return Response.json({ code: 400, error_code: 'refresh_token_not_found', msg: 'Invalid Refresh Token: Refresh Token Not Found' }, { status: 400 })
      }
      if (u.pathname === '/auth/v1/token' && a.refreshTo) {
        return Response.json({ access_token: a.refreshTo, refresh_token: 'refresh-next', token_type: 'bearer', expires_in: 900, user: { id: 'u1', aud: 'authenticated' } })
      }
      if (u.pathname === '/rest/v1/rpc/delete_my_account') return new Response(null, { status: 204 })
      return Response.json({ message: 'not here' }, { status: 404 })
    },
  })
  a.url = `http://127.0.0.1:${server.port}`
  return a
}

let root: string, dir: string, backend: Auth
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cb-logout-'))
  dir = join(root, 'data')
  backend = fakeBackend()
})
afterEach(async () => {
  await backend.stop()
  rmSync(root, { recursive: true, force: true })
})

/** One helper process: its own client and store over the shared data folder, signed in. */
async function helper() {
  const client = createHelperClient(backend.url, 'anon')
  const store = new AuthStore(dir, backend.url)
  const { error } = await client.auth.setSession({ access_token: ACCESS, refresh_token: REFRESH })
  if (error) throw error
  await store.write((await peekSession(client))!)
  const events: HelperEvent[] = []
  const ctx: Ctx = { client, store, emit: (e) => void events.push(e), room: null, touch: () => {}, marginS: 120, signedIn: true, sessionId: 'p1' }
  return { client, store, ctx, events }
}
const fileText = () => readFileSync(join(dir, authFileName(backend.url)), 'utf8')
const holdsLogin = async (c: SupabaseClient) => !!(await peekSession(c))

test('signed in, the file holds the login', async () => {
  const h = await helper()
  expect(await holdsLogin(h.client)).toBe(true)
  expect(fileText()).toContain(REFRESH)
})

test('a logout without a network still signs this helper out, and it stays signed out', async () => {
  const h = await helper()
  await backend.stop() // offline: every request is refused
  await routes['/logout']!(h.ctx, {})
  expect(await holdsLogin(h.client)).toBe(false)
  expect(await h.store.read()).toBeNull()
  expect(h.ctx.signedIn).toBe(false)
  expect(h.events).toContainEqual({ type: 'auth', state: 'signed_out' })
  // the next tick neither revives the login nor writes it back
  expect(await ensureFreshSession(h.client, h.store, 120)).toBeNull()
  expect(fileText()).not.toContain(REFRESH)
})

test('another helper with the same login is signed out at its next check and never writes it back', async () => {
  const a = await helper()
  const b = await helper()
  await backend.stop()
  await routes['/logout']!(a.ctx, {})
  // b's token is about to expire (a huge margin): before 0.3.12 it wrote its login back, then refreshed
  expect(await ensureFreshSession(b.client, b.store, 999_999)).toBeNull()
  expect(await holdsLogin(b.client)).toBe(false)
  expect(fileText()).not.toContain(REFRESH)
  expect(await b.store.read()).toBeNull()
})

test('another helper notices the logout even while its own token is still fresh', async () => {
  const a = await helper()
  const b = await helper()
  await routes['/logout']!(a.ctx, {})
  expect(await ensureFreshSession(b.client, b.store, 120)).toBeNull()
  expect(await holdsLogin(b.client)).toBe(false)
})

test('online, the logout also ends the session on the server', async () => {
  const h = await helper()
  await routes['/logout']!(h.ctx, {})
  expect(backend.logouts).toEqual([`local Bearer ${ACCESS}`])
  expect(await holdsLogin(h.client)).toBe(false)
})

test('the login is gone from this machine before the server answers', async () => {
  const h = await helper()
  backend.hang = true
  const done = routes['/logout']!(h.ctx, {})
  await Bun.sleep(150)
  expect(await holdsLogin(h.client)).toBe(false)
  expect(fileText()).not.toContain(REFRESH)
  backend.release()
  await done
})

test('deleting the account ends the login the same way', async () => {
  const a = await helper()
  const b = await helper()
  await routes['/delete-account']!(a.ctx, {})
  expect(backend.calls).toContain('POST /rest/v1/rpc/delete_my_account')
  expect(await holdsLogin(a.client)).toBe(false)
  expect(fileText()).not.toContain(REFRESH)
  expect(await ensureFreshSession(b.client, b.store, 120)).toBeNull()
})

test('a new login after a logout is written and read as usual', async () => {
  const a = await helper()
  await routes['/logout']!(a.ctx, {})
  const NEW = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: 'u1', session_id: 'sess-2', exp, role: 'authenticated' })}.sig`
  const { error } = await a.client.auth.setSession({ access_token: NEW, refresh_token: 'refresh-2' })
  expect(error).toBeNull()
  expect(await a.store.write((await peekSession(a.client))!)).toBe(true)
  expect((await a.store.read())?.refresh_token).toBe('refresh-2')
  expect((await ensureFreshSession(a.client, a.store, 120))?.refresh_token).toBe('refresh-2')
})

// ---- through the real request path, and with a new login in between (review of 0.3.12) ----
const post = (ctx: Ctx, path: string) => createFetchHandler(ctx, routes)(new Request('http://x' + path, { method: 'POST', body: '{}' }))
const token = (sid: string, expS = exp) => `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: 'u1', session_id: sid, exp: expS, role: 'authenticated' })}.sig`

/** A helper process that has just started: the login is in the file, its own memory is empty. */
function coldHelper() {
  const client = createHelperClient(backend.url, 'anon')
  const store = new AuthStore(dir, backend.url)
  const events: HelperEvent[] = []
  const ctx: Ctx = { client, store, emit: (e) => void events.push(e), room: null, touch: () => {}, marginS: 120, signedIn: false, sessionId: 'p2' }
  return { client, store, ctx, events }
}
/** Signs `h` in as another session (a new login in that helper). */
async function loginAs(h: { client: SupabaseClient; store: AuthStore }, sid: string, refresh: string) {
  const { error } = await h.client.auth.setSession({ access_token: token(sid), refresh_token: refresh })
  if (error) throw error
  expect(await h.store.write((await peekSession(h.client))!)).toBe(true)
}

test('offline, /logout through the socket works for a helper that has only just started', async () => {
  await helper() // someone signed in earlier: the login is in the file
  const cold = coldHelper()
  await backend.stop()
  const started = Date.now()
  expect(await (await post(cold.ctx, '/logout')).json()).toEqual({ ok: true, data: {} })
  expect(Date.now() - started).toBeLessThan(8000)
  expect(fileText()).not.toContain(REFRESH)
  expect(await cold.store.read()).toBeNull()
  expect(cold.events).toContainEqual({ type: 'auth', state: 'signed_out' })
}, 15_000)

test('offline, /logout through the socket works when the token is about to expire', async () => {
  const h = await helper()
  h.ctx.marginS = 999_999 // "about to expire": the request path would want a refresh first
  await backend.stop()
  expect(await (await post(h.ctx, '/logout')).json()).toEqual({ ok: true, data: {} })
  expect(await holdsLogin(h.client)).toBe(false)
  expect(fileText()).not.toContain(REFRESH)
}, 15_000)

test('/logout without any login answers not_signed_in and writes nothing', async () => {
  const cold = coldHelper()
  expect(await (await post(cold.ctx, '/logout')).json()).toMatchObject({ ok: false, code: 'not_signed_in' })
  expect(() => fileText()).toThrow()
})

test('online, a logout of an expired login still ends the session on the server', async () => {
  // the file holds a login whose access token ran out (Claude Code was closed for a day)
  const store = new AuthStore(dir, backend.url)
  const old = Math.floor(Date.now() / 1000) - 3600
  await store.write({ access_token: token('sess-1', old), refresh_token: REFRESH, expires_at: old, expires_in: 900, token_type: 'bearer', user: { id: 'u1' } } as never)
  backend.refreshTo = token('sess-1')
  const cold = coldHelper()
  expect(await (await post(cold.ctx, '/logout')).json()).toEqual({ ok: true, data: {} })
  expect(backend.logouts).toEqual([`local Bearer ${backend.refreshTo}`])
  expect(fileText()).not.toContain(REFRESH)
})

test('a new login right after the logout: the other helper drops the old login and follows the new one', async () => {
  const a = await helper()
  const b = await helper() // holds the old login in memory, still fresh
  await routes['/logout']!(a.ctx, {})
  await loginAs(a, 'sess-2', 'refresh-2')
  // the call that finds the old login ended answers "signed out": its caller acted as the old login
  expect(await ensureFreshSession(b.client, b.store, 120)).toBeNull()
  expect(await holdsLogin(b.client)).toBe(false)
  expect((await b.store.read())?.refresh_token).toBe('refresh-2') // the new login is untouched
  // the next one starts from the file, as a helper that has just started does
  expect((await ensureFreshSession(b.client, b.store, 120))?.refresh_token).toBe('refresh-2')
  expect((await peekSession(b.client))?.refresh_token).toBe('refresh-2')
})

test('delete-account in a helper whose login was ended never deletes the account that signed in since', async () => {
  const a = await helper()
  const b = await helper()
  await routes['/logout']!(a.ctx, {})
  await loginAs(a, 'sess-2', 'refresh-2') // possibly another person's account
  expect(await (await post(b.ctx, '/delete-account')).json()).toMatchObject({ ok: false, code: 'not_signed_in' })
  expect(backend.calls).not.toContain('POST /rest/v1/rpc/delete_my_account')
  expect((await a.store.read())?.refresh_token).toBe('refresh-2')
})

test('a fresh login is never replaced by an older login that is still on file', async () => {
  // the file holds a login this helper could not load (the network was down at its start)
  const stale = new AuthStore(dir, backend.url)
  await stale.write({ access_token: token('sess-0'), refresh_token: 'refresh-0', expires_at: exp, expires_in: 900, token_type: 'bearer', user: { id: 'u1' } } as never)
  const h = coldHelper()
  // the person signs in: the client holds the new login, its write has not landed yet
  const { error } = await h.client.auth.setSession({ access_token: token('sess-9'), refresh_token: 'refresh-9' })
  expect(error).toBeNull()
  expect((await ensureFreshSession(h.client, h.store, 120))?.refresh_token).toBe('refresh-9')
  expect(await h.store.write((await peekSession(h.client))!)).toBe(true)
  expect((await h.store.read())?.refresh_token).toBe('refresh-9')
})

test('a refresh the server refuses does not erase a login someone made meanwhile', async () => {
  const a = await helper()
  const b = await helper()
  // while b's refresh of the old login is on its way, a signs out and in again
  backend.onRefresh = async () => {
    await routes['/logout']!(a.ctx, {})
    await loginAs(a, 'sess-2', 'refresh-2')
  }
  expect(await ensureFreshSession(b.client, b.store, 999_999)).toBeNull()
  expect((await a.store.read())?.refresh_token).toBe('refresh-2')
  expect(await holdsLogin(b.client)).toBe(false)
})

test('when the login file cannot be changed, the logout still signs out here and on the server, and says it failed', async () => {
  const h = await helper()
  const f = join(dir, authFileName(backend.url))
  rmSync(f)
  mkdirSync(join(f, 'x'), { recursive: true }) // the file's place is taken: neither read nor rename works
  const res = (await (await post(h.ctx, '/logout')).json()) as { ok: boolean }
  expect(res.ok).toBe(false)
  expect(await holdsLogin(h.client)).toBe(false)
  expect(h.ctx.signedIn).toBe(false)
  expect(h.events).toContainEqual({ type: 'auth', state: 'signed_out' })
  expect(backend.logouts).toEqual([`local Bearer ${ACCESS}`])
})

test('the old login can never be written over a newer one', async () => {
  const a = await helper()
  const b = await helper()
  const oldSession = (await peekSession(b.client))!
  await routes['/logout']!(a.ctx, {})
  await loginAs(a, 'sess-2', 'refresh-2')
  // b's client refreshed the old login on its own and wants it on file
  expect(await b.store.write({ ...oldSession, refresh_token: 'rotated' })).toBe(false)
  expect((await a.store.read())?.refresh_token).toBe('refresh-2')
  // and after the new login is ended too, the old one still stays out
  await routes['/logout']!(a.ctx, {})
  expect(await b.store.write({ ...oldSession, refresh_token: 'rotated-2' })).toBe(false)
  expect(await b.store.read()).toBeNull()
  expect(fileText()).not.toContain('rotated')
})

test('a logout in a helper that still holds an older login ends the login on file too', async () => {
  const a = await helper()
  const b = await helper()
  await routes['/logout']!(a.ctx, {})
  await loginAs(a, 'sess-2', 'refresh-2')
  // b never noticed (no request, no tick yet) and the person logs out there
  expect(await (await post(b.ctx, '/logout')).json()).toEqual({ ok: true, data: {} })
  expect(await b.store.read()).toBeNull()
  expect(fileText()).not.toContain('refresh-2')
  // a, which holds the new login, is signed out as well and does not write it back
  expect(await ensureFreshSession(a.client, a.store, 999_999)).toBeNull()
  expect(await holdsLogin(a.client)).toBe(false)
  expect(fileText()).not.toContain('refresh-2')
})

test('a rejected refresh of some login does not lift the logout of another', async () => {
  const a = await helper()
  await routes['/logout']!(a.ctx, {})
  await a.store.clear() // what a rejected refresh does
  expect(await a.store.ended({ access_token: ACCESS })).toBe(true)
  expect(await a.store.write({ access_token: ACCESS, refresh_token: 'rotated' } as never)).toBe(false)
})
