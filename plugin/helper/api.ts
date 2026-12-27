import type { SupabaseClient } from '@supabase/supabase-js'
import type { Api, ApiPath, HelperEvent, LoginInfo } from '../shared/protocol'
import { AuthStore, authState, ensureFreshSession, forgetSession, peekSession, revokeSession } from './auth'
import { existsSync } from 'node:fs'
import { isRemote, openBrowser, startLogin, type Login } from './login'
import { NicknameCache, RoomSession } from './room'
import { CoffeeError, codeOf, rpc } from './rpc'

export type Emit = (e: HelperEvent) => void

export type Ctx = {
  client: SupabaseClient
  store: AuthStore
  emit: Emit
  /** Created by the first room route; dropped on logout/delete-account. */
  room: RoomSession | null
  touch(): void
  /** Refresh margin in seconds for ensureFreshSession. */
  marginS: number
  /** Whether a session was present at the last check; route handlers that sign out reset it. */
  signedIn: boolean
  /** Random per helper process; sent with every join_room, heartbeat and leave_room. */
  sessionId: string
  /** The login in flight, if any; a second /login returns it. */
  login?: Promise<PendingLogin> | null
}

type PendingLogin = { info: LoginInfo; finish: Login['finish']; openedAt: number }

type Handler<P extends ApiPath> = (ctx: Ctx, req: Api[P]['req']) => Promise<Api[P]['res']>
export type Routes = { [P in ApiPath]?: Handler<P> }

/** Routes that work without a session. */
export const SIGNED_OUT_OK: ReadonlySet<string> = new Set(['/ping', '/status', '/login', '/login/finish'])

/**
 * Routes that must not wait for a session refresh: a logout has to work without a network, and a
 * refresh before it would fail (or hang) exactly then. `/logout` reads memory and the file itself.
 */
export const NO_REFRESH: ReadonlySet<string> = new Set(['/logout'])

/** Calls the github-age Edge Function once; failures are ignored (email test users get 400). */
export async function fetchGithubAge(client: SupabaseClient): Promise<void> {
  try {
    await client.functions.invoke('github-age')
  } catch {}
}

/** Once a profile is ready (rules accepted, not banned) without a github_created_at, calls github-age; errors ignored. */
export async function fetchGithubAgeIfNeeded(client: SupabaseClient): Promise<void> {
  try {
    const p = await rpc<{ rules_accepted_at: string | null; github_created_at: string | null; banned_at: string | null }>(client, 'my_profile')
    if (p.rules_accepted_at && !p.banned_at && !p.github_created_at) await fetchGithubAge(client)
  } catch {}
}

const LOGIN_TIMEOUT_MS = 5 * 60_000
const LOGIN_KEEPALIVE_MS = 10_000

/** A repeated /login opens the browser again, but not for calls that arrive together. */
const REOPEN_AFTER_MS = 1500

/**
 * Starts a login, or returns the pending one and opens its page in the browser again (the person
 * pressed Enter once more). The helper stays alive until it settles.
 */
function beginLogin(ctx: Ctx): Promise<PendingLogin> {
  // the promise is stored before any await, so concurrent /login calls share one flow
  if (ctx.login) {
    return ctx.login.then((l) => {
      if (Date.now() - l.openedAt >= REOPEN_AFTER_MS) {
        l.openedAt = Date.now()
        openBrowser(l.info.url)
      }
      return l
    })
  }
  const pending: Promise<PendingLogin> = (async () => {
    const { url, local, done, finish } = await startLogin(ctx.client, { open: openBrowser, timeoutMs: LOGIN_TIMEOUT_MS })
    const info: LoginInfo = { url, local, remote: isRemote(process.env, existsSync) }
    const keepAlive = setInterval(() => ctx.touch(), LOGIN_KEEPALIVE_MS)
    ctx.emit({ type: 'login', ...info })
    done
      .then(async (session) => {
        // false only for a login that a logout already ended: not signed in then
        if (!(await ctx.store.write(session))) throw new Error('signed out again before the sign-in finished')
        ctx.signedIn = true
        await emitAuth(ctx)
        await fetchGithubAgeIfNeeded(ctx.client)
      })
      .catch((e) => ctx.emit({ type: 'error', code: 'login_failed', message: e instanceof Error ? e.message : String(e) }))
      .finally(() => {
        clearInterval(keepAlive)
        ctx.touch()
        if (ctx.login === pending) ctx.login = null
      })
    return { info, finish, openedAt: Date.now() }
  })()
  ctx.login = pending
  pending.catch(() => {
    if (ctx.login === pending) ctx.login = null
  })
  return pending
}

/**
 * The pasted address of the page after the sign-in. Signed in, or an error the address itself
 * carries: `{}` (the `auth` or `error login_failed` event says which). Anything else is refused.
 */
async function finishLogin(ctx: Ctx, pasted: unknown): Promise<{}> {
  const login = await ctx.login?.catch(() => null)
  if (!login) throw new CoffeeError('login_expired')
  switch (await login.finish(typeof pasted === 'string' ? pasted : '')) {
    case 'invalid':
      throw new CoffeeError('login_link_invalid')
    case 'rejected':
      throw new CoffeeError('login_code_rejected')
    default:
      return {}
  }
}

/** Emits the current auth state; a transient failure is reported as an error event instead. */
export async function emitAuth(ctx: Pick<Ctx, 'client' | 'emit'>): Promise<void> {
  try {
    ctx.emit({ type: 'auth', ...(await authState(ctx.client)) })
  } catch (e) {
    ctx.emit({ type: 'error', code: codeOf(e) })
  }
}

/** How long a logout or an account deletion waits for leave_room. */
const LEAVE_WAIT_MS = 3000

/** Best effort: a failing or hanging leave must never block logout or account deletion. */
async function leaveIfJoined(ctx: Ctx): Promise<void> {
  const room = ctx.room
  ctx.room = null
  if (room) await Promise.race([room.leave().catch(() => {}), new Promise((r) => setTimeout(r, LEAVE_WAIT_MS))])
}

/** How long a logout waits for the server to end the session. */
const REVOKE_WAIT_MS = 5000
/** How long a logout waits for the store lock before it writes its marker without it. */
const LOGOUT_LOCK_WAIT_MS = 1000

/**
 * Ends the login on this machine first, whatever the network does: both the one this helper holds
 * and the one on file (they differ when the person signed in anew in another Claude Code session).
 * The file keeps only the ended session ids (`AuthStore.end`), so no helper process writes a login
 * back, and the client forgets the session. Then the server is asked to end each session, best
 * effort (`auth.signOut()` is not used: it keeps the session when the server cannot be reached).
 * `not_signed_in` when there is no login at all.
 */
async function signOutHere(ctx: Ctx): Promise<void> {
  const held = await peekSession(ctx.client)
  const mark = async () => {
    const s = await ctx.store.read()
    await ctx.store.end(held, s)
    return s
  }
  // under the lock when it is free, so no write of another helper lands between its check and our
  // marker; a short wait only, because a refresh that hangs on a dead network holds the lock, and
  // every later write re-reads the ended list anyway
  let onFile: Awaited<ReturnType<typeof mark>> = null
  let failed: unknown = null
  try {
    onFile = await ctx.store.withLock(mark, LOGOUT_LOCK_WAIT_MS)
  } catch {
    try {
      onFile = await mark()
    } catch (e) {
      failed = e // the file cannot be changed (read-only, full disk): still sign out here and on the server
      onFile = await ctx.store.read()
    }
  }
  forgetSession(ctx.client)
  const was = ctx.signedIn
  ctx.signedIn = false
  if (held || onFile || was) ctx.emit({ type: 'auth', state: 'signed_out' })
  const sessions = [held, onFile].filter((s, i, all): s is NonNullable<typeof s> => !!s && all.findIndex((o) => o?.refresh_token === s.refresh_token) === i)
  const revoke = Promise.all(sessions.map((s) => revokeSession(ctx.client, s)))
  await Promise.race([revoke, new Promise((r) => setTimeout(r, REVOKE_WAIT_MS))])
  if (failed) throw failed
  if (!held && !onFile) throw new CoffeeError('not_signed_in')
}

/** The room session for the signed-in user, created on first use. */
async function roomOf(ctx: Ctx): Promise<RoomSession> {
  const session = await peekSession(ctx.client)
  if (!session) throw new CoffeeError('not_signed_in')
  if (ctx.room?.userId === session.user.id) return ctx.room
  // another user signed in since this session was created: forget it locally (leave_room would hit the new user)
  ctx.room?.drop()
  ctx.room = new RoomSession({
    client: ctx.client,
    emit: ctx.emit,
    sessionId: ctx.sessionId,
    userId: session.user.id,
    cache: new NicknameCache(ctx.client),
    fresh: () => ensureFreshSession(ctx.client, ctx.store, ctx.marginS),
  })
  return ctx.room
}

export const routes: Routes = {
  '/ping': async () => ({}),
  '/status': async (ctx) => ({ auth: await authState(ctx.client), room: ctx.room?.current() ?? null }),
  '/login': async (ctx) => (await beginLogin(ctx)).info,
  '/login/finish': (ctx, { url }) => finishLogin(ctx, url),
  '/nickname/check': async (ctx, { nick }) => ({
    available: await rpc<boolean>(ctx.client, 'nickname_available', { nick }),
  }),
  '/nickname/claim': async (ctx, { nick }) => {
    const p = await rpc<{ nickname: string; github_created_at: string | null }>(ctx.client, 'claim_nickname', { nick })
    if (!p.github_created_at) await fetchGithubAge(ctx.client)
    await emitAuth(ctx)
    return { nickname: p.nickname }
  },
  '/rules/accept': async (ctx) => {
    await rpc(ctx.client, 'accept_rules')
    await emitAuth(ctx)
    return {}
  },
  '/logout': async (ctx) => {
    await leaveIfJoined(ctx)
    await signOutHere(ctx)
    return {}
  },
  '/delete-account': async (ctx) => {
    await leaveIfJoined(ctx)
    await rpc(ctx.client, 'delete_my_account')
    await signOutHere(ctx)
    return {}
  },
  '/join': async (ctx, { room, instance }) => (await roomOf(ctx)).join(room, instance),
  '/leave': async (ctx) => {
    if (ctx.room) await ctx.room.leave()
    else await rpc(ctx.client, 'leave_room', { session_id: ctx.sessionId }).catch(() => {})
    return {}
  },
  '/send': async (ctx, { body }) => (await roomOf(ctx)).send(body),
  '/report': async (ctx, { nickname, message_id, reason }) => (await roomOf(ctx)).report(nickname, message_id, reason),
  '/mod/delete': async (ctx, { message_id, reason }) => {
    await (await roomOf(ctx)).modDelete(message_id, reason)
    return {}
  },
  '/mod/mute': async (ctx, { nickname, minutes, reason }) => {
    await (await roomOf(ctx)).modMute(nickname, minutes, reason)
    return {}
  },
  '/mod/ban': async (ctx, { nickname, reason }) => {
    await (await roomOf(ctx)).modBan(nickname, reason)
    return {}
  },
}

const json = (body: unknown, status = 200) => Response.json(body, { status })

export function createFetchHandler(ctx: Ctx, table: Routes = routes) {
  return async (req: Request): Promise<Response> => {
    ctx.touch()
    const path = new URL(req.url).pathname
    const handler = table[path as ApiPath] as Handler<ApiPath> | undefined
    if (req.method !== 'POST' || !handler) return json({ ok: false, code: 'not_found' }, 404)
    let body: unknown
    try {
      const text = await req.text()
      body = text ? JSON.parse(text) : {}
    } catch {
      return json({ ok: false, code: 'bad_request' }, 400)
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return json({ ok: false, code: 'bad_request' }, 400)
    try {
      if (NO_REFRESH.has(path)) {
        // no refresh: see NO_REFRESH
      } else if (!SIGNED_OUT_OK.has(path)) {
        // supabase-js refreshes on its own if the token expired, outside our lock: refresh under the lock first
        const session = await ensureFreshSession(ctx.client, ctx.store, ctx.marginS)
        if (!session) return json({ ok: false, code: 'not_signed_in' })
      } else if (await peekSession(ctx.client)) {
        // liveness routes must not fail on a transient refresh error; the tick retries
        await ensureFreshSession(ctx.client, ctx.store, ctx.marginS).catch(() => {})
      }
      return json({ ok: true, data: await handler(ctx, body as never) })
    } catch (e) {
      const message = e instanceof Error && !(e instanceof CoffeeError && e.message === e.code) ? e.message : undefined
      return json({ ok: false, code: codeOf(e), ...(message ? { message } : {}) })
    }
  }
}

export function startServer(socketPath: string, ctx: Ctx) {
  return Bun.serve({ unix: socketPath, fetch: createFetchHandler(ctx) })
}
