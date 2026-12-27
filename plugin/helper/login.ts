// GitHub login through Supabase Auth (PKCE) with a one-shot 127.0.0.1 callback server. Approach from spike S3 (spikes/FINDINGS.md).
import type { Session, SupabaseClient } from '@supabase/supabase-js'
import { spawn } from 'node:child_process'
import { snapshotPkce } from './auth'
import { existsSync, readFileSync } from 'node:fs'

/**
 * `browser`: `$BROWSER`. On Linux it is used when it names one program (VS Code's remote terminals
 * set it to a script that opens the page on the person's own machine, where `xdg-open` may be
 * missing); a list (`a:b`) or a template (`%s`) is left to `xdg-open`, which reads it itself.
 */
export function browserCommand(url: string, platform: NodeJS.Platform, isWsl: boolean, browser?: string): [string, string[]] {
  if (isWsl) return ['powershell.exe', ['-NoProfile', '-Command', `Start-Process '${url.replace(/'/g, "''")}'`]]
  if (platform === 'darwin') return ['open', [url]]
  if (browser && !/[:%\s]/.test(browser)) return [browser, [url]]
  return ['xdg-open', [url]]
}

/**
 * Whether the helper runs on another machine than the person's browser (SSH, Codespaces, a dev
 * container, Docker): the callback to 127.0.0.1 may then never reach it, so the mod offers the
 * paste-back path first. `CBREAK_REMOTE=1|0` overrides the guess.
 */
export function isRemote(env: Record<string, string | undefined>, exists: (path: string) => boolean): boolean {
  if (env.CBREAK_REMOTE === '1') return true
  if (env.CBREAK_REMOTE === '0') return false
  if (env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT) return true
  if (env.CODESPACES === 'true' || env.REMOTE_CONTAINERS) return true
  try {
    return exists('/.dockerenv')
  } catch {
    return false
  }
}

function detectWsl(): boolean {
  try {
    return existsSync('/proc/version') && /microsoft/i.test(readFileSync('/proc/version', 'utf8'))
  } catch {
    return false
  }
}

/** Opens the system browser; a no-op with CBREAK_NO_BROWSER=1. Failures are ignored (the URL is also emitted). */
export function openBrowser(url: string): void {
  if (process.env.CBREAK_NO_BROWSER === '1') return
  try {
    const [cmd, args] = browserCommand(url, process.platform, detectWsl(), process.env.BROWSER)
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true })
    child.on('error', () => {})
    child.unref()
  } catch {}
}

/** Code exchanges one login tries before giving up (a real callback needs one). */
const MAX_EXCHANGES = 3

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

/** The callback page: self-contained (no script, nothing loaded), in the brand colors. */
const page = (title: string, status = 200, detail = '') =>
  new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
      `<title>cbreak</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#F6EFE6;color:#2A1C15;` +
      `font:16px/1.5 system-ui,sans-serif}main{max-width:32rem;padding:2rem;text-align:center}h1{font-size:1.4rem;margin:0 0 .5rem}` +
      `p{margin:0;opacity:.8}@media(prefers-color-scheme:dark){body{background:#2A1C15;color:#F6EFE6}}</style>` +
      `<main><h1>${title}</h1>${detail ? `<p>${detail}</p>` : ''}</main></html>`,
    { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } },
  )

const TRY_AGAIN = 'Go back to Claude Code and press Enter in the cbreak pane to try again.'

/** What a callback (the browser's request, or its address pasted into the pane) came to. */
export type CallbackOutcome =
  /** The code was exchanged: signed in. */
  | 'signed_in'
  /** The address carried an error, or the attempts ran out: the login is over (reported through `done`). */
  | 'failed'
  /** Not this login's callback (wrong path or nonce, no code, or the login is over): nothing changed. */
  | 'invalid'
  /** The code did not exchange; the login stays pending. */
  | 'rejected'

export type Login = {
  /** The GitHub sign-in URL (long: it carries the PKCE challenge). */
  url: string
  /** A short link on this machine that redirects to `url`: easy to click or type, never wraps. */
  local: string
  done: Promise<Session>
  /**
   * Completes the login from the address of the page GitHub sent the browser to, pasted by the
   * person: the way in when the browser runs on another machine and that page cannot load.
   */
  finish(pasted: string): Promise<CallbackOutcome>
}

export async function startLogin(
  client: SupabaseClient,
  opts: { open: (url: string) => void; timeoutMs: number },
): Promise<Login> {
  let settle!: (r: { ok: true; session: Session } | { ok: false; error: Error }) => void
  const outcome = new Promise<{ ok: true; session: Session } | { ok: false; error: Error }>((r) => (settle = r))
  let settled = false
  const finish: typeof settle = (r) => {
    if (settled) return
    settled = true
    settle(r)
  }

  // The callback carries a nonce only this login knows (`?n=`), so a request from another local
  // process or a web page that found the port cannot end, flood or substitute the login. Supabase
  // sends the browser back to the redirect URL with its query intact.
  const nonce = crypto.randomUUID().replace(/-/g, '')
  // The short link has a token of its own: the sign-in URL it redirects to holds the nonce, so it
  // must not be handed to whoever finds the port either.
  const go = crypto.randomUUID().replace(/-/g, '').slice(0, 10)
  let oauthUrl: string | null = null
  let exchanges = 0
  let restorePkce: () => void = () => {}

  /** One callback, from the browser or pasted: the same checks and the same exchange limit. */
  const callback = async (q: URLSearchParams): Promise<{ outcome: CallbackOutcome; message?: string }> => {
    if (settled) return { outcome: 'invalid', message: 'this login is no longer active.' }
    const code = q.get('code')
    const err = q.get('error_description') ?? q.get('error')
    if (err && !code) {
      finish({ ok: false, error: new Error(err) })
      return { outcome: 'failed', message: err }
    }
    // a stray request (no code, no error) or a code that does not exchange must not end a pending login
    if (!code) return { outcome: 'invalid', message: 'no code in this request.' }
    if (++exchanges > MAX_EXCHANGES) {
      finish({ ok: false, error: new Error('too many callback attempts') })
      return { outcome: 'failed', message: 'too many attempts.' }
    }
    const { data, error } = await client.auth.exchangeCodeForSession(code)
    if (error || !data.session) {
      restorePkce() // a stray code must not consume the verifier the real callback needs
      return { outcome: 'rejected', message: error?.message ?? 'no session' }
    }
    finish({ ok: true, session: data.session })
    return { outcome: 'signed_in' }
  }

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const u = new URL(req.url)
      if (u.pathname === `/go/${go}` && oauthUrl && !settled) {
        return new Response(null, { status: 302, headers: { location: oauthUrl, 'cache-control': 'no-store' } })
      }
      if (u.pathname !== '/callback' || u.searchParams.get('n') !== nonce) return new Response('not found', { status: 404 })
      if (settled) return page('Login failed: this login is no longer active.', 410, TRY_AGAIN)
      const r = await callback(u.searchParams)
      if (r.outcome === 'signed_in') {
        return page('☕ Signed in to cbreak.', 200, 'Go back to Claude Code to pick your nickname. You can close this tab.')
      }
      const status = r.outcome === 'failed' ? (r.message === 'too many attempts.' ? 429 : 200) : 400
      return page(`Login failed: ${escapeHtml(r.message ?? 'unknown')}`, status, TRY_AGAIN)
    },
  })

  const timer = setTimeout(() => finish({ ok: false, error: new Error('login timed out') }), opts.timeoutMs)
  const stop = () => {
    clearTimeout(timer)
    void server.stop() // graceful: the callback response still goes out
  }

  try {
    const redirectTo = `http://127.0.0.1:${server.port}/callback?n=${nonce}`
    const { data, error } = await client.auth.signInWithOAuth({
      provider: 'github',
      options: { redirectTo, skipBrowserRedirect: true },
    })
    if (error || !data.url) throw error ?? new Error('no oauth url')
    oauthUrl = data.url
    restorePkce = snapshotPkce(client)
    const done = outcome.then((r) => {
      stop()
      if (!r.ok) throw r.error
      return r.session
    })
    done.catch(() => {}) // callers attach their own handler; never an unhandled rejection
    opts.open(data.url)
    return {
      url: data.url,
      local: `http://127.0.0.1:${server.port}/go/${go}`,
      done,
      finish: async (pasted) => {
        let u: URL
        try {
          u = new URL(pasted.trim())
        } catch {
          return 'invalid'
        }
        // only the page this login's sign-in leads to: its path and its nonce (the host is not
        // compared: a forwarded port or `localhost` shows another one)
        if (u.pathname !== '/callback' || u.searchParams.get('n') !== nonce) return 'invalid'
        return (await callback(u.searchParams)).outcome
      },
    }
  } catch (e) {
    stop()
    throw e
  }
}
