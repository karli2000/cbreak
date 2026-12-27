import { createClient, type Session, type SupabaseClient } from '@supabase/supabase-js'
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { SUPABASE_URL } from '../shared/backend'
import type { AuthState, Role } from '../shared/protocol'
import { CoffeeError, rpc } from './rpc'

const LOCK_RETRY_MS = 100
const LOCK_WAIT_MS = 10_000
const LOCK_STALE_MS = 30_000
/** How many ended session ids the login file remembers. */
const ENDED_KEPT = 8

/**
 * The login file for a backend: `auth.json` for the hosted project, `auth-<host>.json` for any other
 * (a dev run against a local stack must never read, refresh or delete the hosted login).
 */
export function authFileName(url: string): string {
  const origin = new URL(url).origin
  if (origin === new URL(SUPABASE_URL).origin) return 'auth.json'
  return `auth-${new URL(url).host.toLowerCase().replace(/[^a-z0-9.-]/g, '_')}.json`
}

/**
 * The Supabase session an access token belongs to (its `session_id` claim, the same through every
 * refresh). null for a token without one.
 */
export function sessionIdOf(s: Pick<Session, 'access_token'> | null | undefined): string | null {
  try {
    const part = s?.access_token.split('.')[1]
    if (!part) return null
    const id = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))?.session_id
    return typeof id === 'string' && id ? id : null
  } catch {
    return null
  }
}

export class AuthStore {
  private file: string
  private lock: string
  private url: string
  constructor(
    private dataDir: string,
    url: string = SUPABASE_URL,
  ) {
    this.url = new URL(url).origin
    this.file = join(dataDir, authFileName(url))
    this.lock = join(dataDir, 'auth.lock')
  }

  private async ensureDir() {
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 })
    await chmod(this.dataDir, 0o700)
  }

  /**
   * What the file says for this backend: the login, and the sessions a logout ended. A file of
   * another backend (or none, or garbage) reads as signed out and is left alone.
   */
  async state(): Promise<{ session: Session | null; ended: string[] }> {
    try {
      const j = JSON.parse(await readFile(this.file, 'utf8'))
      if (j?.version !== 1 || j.url !== this.url) return { session: null, ended: [] }
      const ended = Array.isArray(j.ended) ? j.ended.filter((x: unknown): x is string => typeof x === 'string' && !!x) : []
      return { session: (j.session as Session | null | undefined) || null, ended }
    } catch {
      return { session: null, ended: [] }
    }
  }

  async read(): Promise<Session | null> {
    return (await this.state()).session
  }

  /**
   * Writes are queued, so they land in call order (the last write wins), and each uses its own tmp
   * name, so two writes in flight can never rename each other's file away. A login that a logout
   * ended (see `end`) is never written again: false.
   */
  write(s: Session): Promise<boolean> {
    return this.queue(async () => {
      const { ended } = await this.state()
      const id = sessionIdOf(s)
      if (id && ended.includes(id)) return false
      await this.put(s, ended)
      this.lastWritten = s.refresh_token
      return true
    })
  }

  /** True when `refreshToken` is the one this process last wrote to the file. */
  written(refreshToken: string): boolean {
    return this.lastWritten === refreshToken
  }

  /**
   * A logout, for every helper process: the file keeps no token, only the ids of the sessions
   * that were signed out (the given ones and the one on file; the newest ENDED_KEPT). Another
   * process that still holds one of them in memory (a second Claude Code session) finds its id
   * here, drops the session and can never write it back, so a logout sticks even when the server
   * could not be told (offline). The list survives a new login and `clear`.
   */
  end(...sessions: (Pick<Session, 'access_token'> | null)[]): Promise<void> {
    return this.queue(async () => {
      const now = await this.state()
      const ids = [...sessions, now.session].map(sessionIdOf).filter((id): id is string => !!id)
      this.lastWritten = null
      await this.put(null, [...now.ended.filter((id) => !ids.includes(id)), ...new Set(ids)])
    })
  }

  /** True when `s` is a login that a logout ended (here or in another helper process). */
  async ended(s: Pick<Session, 'access_token'> | null): Promise<boolean> {
    const id = sessionIdOf(s)
    return !!id && (await this.state()).ended.includes(id)
  }

  /**
   * Drops the login on file (a refresh token the server refused). Ended sessions stay ended. Given
   * the refused session, a file that meanwhile holds another login (someone signed in anew while
   * the refresh was in flight) is left alone.
   */
  clear(refused?: Pick<Session, 'access_token'> | null): Promise<void> {
    return this.queue(async () => {
      const now = await this.state()
      const a = sessionIdOf(now.session)
      const b = sessionIdOf(refused)
      if (a && b && a !== b) return
      this.lastWritten = null
      await this.put(null, now.ended)
    })
  }

  private queue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writes.then(fn)
    this.writes = run.then(
      () => {},
      () => {},
    )
    return run
  }

  /** The file with this login and these ended ids; no file at all when there is neither. */
  private async put(session: Session | null, ended: string[]): Promise<void> {
    const kept = ended.slice(-ENDED_KEPT)
    if (!session && !kept.length) return rm(this.file, { force: true })
    await this.writeNow({ version: 1, url: this.url, session, ...(kept.length ? { ended: kept } : {}) })
  }

  private writes: Promise<void> = Promise.resolve()
  private lastWritten: string | null = null
  private tmpSeq = 0

  private async writeNow(content: object): Promise<void> {
    await this.ensureDir()
    const tmp = `${this.file}.${process.pid}.${++this.tmpSeq}.tmp`
    try {
      await writeFile(tmp, JSON.stringify(content), { mode: 0o600 })
      await chmod(tmp, 0o600)
      await rename(tmp, this.file)
    } catch (e) {
      await rm(tmp, { force: true })
      throw e
    }
  }

  /** Runs `fn` holding the lock; `lock_timeout` when it is not free within `waitMs`. */
  async withLock<T>(fn: () => Promise<T>, waitMs = LOCK_WAIT_MS): Promise<T> {
    await this.ensureDir()
    const deadline = Date.now() + waitMs
    for (;;) {
      try {
        await mkdir(this.lock)
        break
      } catch (e) {
        if ((e as { code?: string }).code !== 'EEXIST') throw e
        try {
          if (Date.now() - (await stat(this.lock)).mtimeMs > LOCK_STALE_MS) {
            await rm(this.lock, { recursive: true, force: true })
            continue
          }
        } catch {
          continue // lock vanished, retry immediately
        }
        if (Date.now() > deadline) throw new CoffeeError('lock_timeout')
        await new Promise((r) => setTimeout(r, LOCK_RETRY_MS))
      }
    }
    try {
      return await fn()
    } finally {
      await rm(this.lock, { recursive: true, force: true })
    }
  }
}

// Per-client in-memory storage, so the session can be read without supabase-js refreshing it
// (auth.getSession() refreshes an expired session outside our lock and never persists it).
const storages = new WeakMap<object, Map<string, string>>()
/** Where each helper client points, for the throwaway client `revokeSession` makes. */
const backends = new WeakMap<object, { url: string; key: string }>()

/** The client's current session exactly as stored, never triggering a refresh. */
export async function peekSession(client: SupabaseClient): Promise<Session | null> {
  const mem = storages.get(client)
  if (!mem) return (await client.auth.getSession()).data.session
  for (const [k, v] of mem) {
    if (!k.endsWith('-auth-token')) continue
    try {
      const s = JSON.parse(v)
      if (s?.access_token && s?.refresh_token) return s as Session
    } catch {}
  }
  return null
}

/**
 * Drops the client's session from memory without asking the server. `auth.signOut()` keeps the
 * session when the server cannot be reached, which would leave a helper signed in after a logout.
 */
export function forgetSession(client: SupabaseClient): void {
  const mem = storages.get(client)
  if (!mem) return
  for (const k of [...mem.keys()]) if (k.endsWith('-auth-token') || k.endsWith('-auth-token-user')) mem.delete(k)
}

/**
 * Asks the server to end `s`, this session only. Never throws and never touches the helper's own
 * client or the login file: an access token that ran out is renewed through a throwaway client
 * first (the server only takes a valid one), so a logout after a day away still ends the session.
 */
export async function revokeSession(client: SupabaseClient, s: Session): Promise<void> {
  try {
    let jwt = s.access_token
    const b = backends.get(client)
    if (b && s.refresh_token && !fresh(s, 30)) {
      const tmp = createClient(b.url, b.key, { auth: { persistSession: false, autoRefreshToken: false } })
      const { data } = await tmp.auth.refreshSession({ refresh_token: s.refresh_token })
      if (data.session) jwt = data.session.access_token
    }
    await client.auth.admin.signOut(jwt, 'local')
  } catch {}
}

/** Snapshots the client's PKCE verifier entries; the returned function puts them back (auth-js deletes them even after a failed exchange). */
export function snapshotPkce(client: SupabaseClient): () => void {
  const mem = storages.get(client)
  if (!mem) return () => {}
  const saved = [...mem].filter(([k]) => k.includes('code-verifier'))
  return () => {
    for (const [k, v] of saved) mem.set(k, v)
  }
}

type AuthErr = { name?: string; status?: number; code?: string; message?: string }

/** Revoked/invalid token (4xx except 429): drop the login. Retryable (5xx, 429, network, unknown): keep the file. */
async function failRefresh(
  client: SupabaseClient,
  store: AuthStore,
  error: AuthErr,
  refused: Session | null | undefined,
): Promise<null> {
  const st = error.status
  const invalid =
    error.name !== 'AuthRetryableFetchError' &&
    ((typeof st === 'number' && st >= 400 && st < 500 && st !== 429) ||
      ['refresh_token_not_found', 'refresh_token_already_used', 'invalid_grant', 'session_not_found'].includes(error.code ?? ''))
  if (!invalid) throw new CoffeeError('network', error.message)
  await store.clear(refused)
  // the client must not keep a login the server refused (auth-js usually drops it itself)
  const held = await peekSession(client)
  if (held && refused && held.refresh_token === refused.refresh_token) forgetSession(client)
  return null
}

const nowS = () => Math.floor(Date.now() / 1000)

/** auth-js refreshes on its own when a token expires within 90 s (EXPIRY_MARGIN_MS); keep 30 s of slack. */
const SELF_REFRESH_S = 120

/**
 * Whether supabase-js can use the session without refreshing it on its own (outside the store lock,
 * never persisted). Used where a refresh is not affordable, e.g. the best-effort leave_room on shutdown.
 */
export function usableWithoutRefresh(s: Session, nowMs = Date.now()): boolean {
  return (s.expires_at ?? 0) * 1000 - nowMs > SELF_REFRESH_S * 1000
}
const fresh = (s: Session | null | undefined, marginS: number): boolean =>
  !!s && (s.expires_at ?? 0) > nowS() + marginS

/**
 * The login this call worked with was ended by a logout: the client drops it, unless it holds
 * another login by now (a sign-in that finished while a refresh of the old one was in flight).
 */
async function loggedOut(client: SupabaseClient, store: AuthStore): Promise<null> {
  const held = await peekSession(client)
  if (!held || sessionIdOf(held) === null || (await store.ended(held))) forgetSession(client)
  return null
}

/**
 * Keeps the client's session fresh. Refreshes are serialized across processes by the store lock;
 * a process that finds a newer session in the file adopts it instead of refreshing again
 * (refresh tokens rotate, so a second refresh would invalidate the first process's token).
 */
export async function ensureFreshSession(
  client: SupabaseClient,
  store: AuthStore,
  marginS: number,
): Promise<Session | null> {
  const current = await peekSession(client)
  // signed out in another helper process (or here, offline): this login is over for us too. Signed
  // out is the answer for this call even when a new login is on file: the caller acted as the old
  // one; the next call starts from the file, as a helper that has just started does.
  if (current && (await store.ended(current))) return loggedOut(client, store)
  if (current && fresh(current, marginS)) return current

  return store.withLock(async () => {
    if (current && (await store.ended(current))) return loggedOut(client, store)
    const onDisk = await store.read()
    // adopt if fresh, or if another process already rotated the token (newer than ours)
    const newer =
      !!onDisk &&
      (!current || (onDisk.refresh_token !== current.refresh_token && (onDisk.expires_at ?? 0) >= (current.expires_at ?? 0)))
    if (onDisk && (fresh(onDisk, marginS) || newer)) {
      if (current?.access_token !== onDisk.access_token) {
        const { error } = await client.auth.setSession({
          access_token: onDisk.access_token,
          refresh_token: onDisk.refresh_token,
        })
        if (error) return failRefresh(client, store, error, onDisk)
        // setSession refreshes an expired access token itself: persist whatever the client ended up with
        const actual = (await client.auth.getSession()).data.session
        if (actual && actual.access_token !== onDisk.access_token) {
          if (!(await store.write(actual))) return loggedOut(client, store)
          await client.realtime.setAuth(actual.access_token)
          return actual
        }
        // a logout may have come in while the server was asked
        if (await store.ended(onDisk)) return loggedOut(client, store)
        await client.realtime.setAuth(onDisk.access_token)
      }
      return onDisk
    }
    // spend the newest refresh token we know of: memory can be ahead of the file after a refresh
    // supabase-js did on its own; persist it first, so a failed refresh never leaves a spent token on disk
    const base = !onDisk || (current && (current.expires_at ?? 0) > (onDisk.expires_at ?? 0)) ? current : onDisk
    const refresh_token = base?.refresh_token
    if (!refresh_token) return null
    if (base !== onDisk) await store.write(base!)
    const { data, error } = await client.auth.refreshSession({ refresh_token })
    if (error) return failRefresh(client, store, error, base)
    if (!data.session) return failRefresh(client, store, { status: 500, message: 'no session returned' }, base)
    // refused = a logout came in while the server was asked: the refreshed session is over too
    if (!(await store.write(data.session))) return loggedOut(client, store)
    await client.realtime.setAuth(data.session.access_token)
    return data.session
  })
}

/**
 * Persists every session supabase-js reports as refreshed or signed in, so a refresh it does on its
 * own (outside ensureFreshSession) still reaches the file and the next process never reads a spent token.
 */
export function persistRefreshes(client: SupabaseClient, store: AuthStore): void {
  client.auth.onAuthStateChange((event, session) => {
    if ((event !== 'TOKEN_REFRESHED' && event !== 'SIGNED_IN') || !session) return
    // never await inside the callback (auth-js holds its lock while notifying); the locked paths
    // (ensureFreshSession, login) write their own sessions, so skip one that is already on file
    setTimeout(() => {
      if (!store.written(session.refresh_token)) void store.write(session).catch(() => {})
    }, 0)
  })
}

type Profile = {
  nickname: string
  role: Role
  muted_until: string | null
  banned_at: string | null
  ban_reason: string | null
  rules_accepted_at: string | null
}

export async function authState(client: SupabaseClient): Promise<AuthState> {
  const session = await peekSession(client)
  if (!session) return { state: 'signed_out' }
  let p: Profile
  try {
    p = await rpc<Profile>(client, 'my_profile')
  } catch (e) {
    if (e instanceof CoffeeError && e.code === 'no_profile') return { state: 'needs_nickname' }
    throw e
  }
  if (p.banned_at) return { state: 'banned', nickname: p.nickname, ban_reason: p.ban_reason ?? null }
  if (!p.rules_accepted_at) return { state: 'needs_rules', nickname: p.nickname }
  return { state: 'ready', nickname: p.nickname, role: p.role, muted_until: p.muted_until ?? null }
}

export function createHelperClient(url: string, key: string): SupabaseClient {
  const mem = new Map<string, string>() // holds the PKCE verifier; auth.json is the only durable copy
  const client = createClient(url, key, {
    auth: {
      flowType: 'pkce',
      autoRefreshToken: false,
      persistSession: true,
      storage: {
        getItem: (k) => mem.get(k) ?? null,
        setItem: (k, v) => void mem.set(k, v),
        removeItem: (k) => void mem.delete(k),
      },
    },
  })
  storages.set(client, mem)
  backends.set(client, { url, key })
  return client
}
