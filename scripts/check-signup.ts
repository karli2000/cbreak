// Checks from the outside, as a stranger's browser would, that a new person can sign in to the
// hosted backend with GitHub, and that the dashboard settings nothing in the repo can see are
// closed where they must be. Usage: bun run check:signup   (no credentials needed; exit 1 on a failure)
//
// Why it exists: for six weeks after launch only the owner could sign in, because the GitHub App
// behind the sign-in was private (GitHub then answers 404 to everyone but its owner). Nothing in
// the repo or in the backend can see that setting; this can. Since 0.3.12 it also fails when the
// redirect allow-list lets a sign-in leave for another host (the entry `http://127.0.0.1:*/callback*`
// did: it also matches `http://127.0.0.1:x@other-host/callback`), when accounts can be made without
// GitHub, or when anyone holding the public key can open Realtime channels.
//
// It starts a handful of sign-ins and cancels them (`error=access_denied`), which stores nothing but
// short-lived flow rows in Supabase Auth, as any visitor pressing "sign in" and closing the tab does,
// and joins one public Realtime channel of a random name without a login.
import { createClient } from '@supabase/supabase-js'
import { SUPABASE_ANON_KEY, SUPABASE_URL } from '../plugin/shared/backend'

export type Check = { name: string; ok: boolean | null; detail: string }
type Fetch = (url: string, init?: RequestInit) => Promise<Response>
/** What an anonymous join of a public Realtime channel got. */
export type PublicJoin = 'joined' | 'refused' | 'unknown'

/**
 * Addresses on other hosts that a sign-in must never be sent to. The first two are what a `*` in
 * the port of a 127.0.0.1 entry lets through: everything before `@` is a user name, the host comes
 * after it (`0x1020304` is how a browser also reads the IP address 1.2.3.4).
 */
export const FOREIGN = [
  'http://127.0.0.1:x@0x1020304/callback',
  'http://127.0.0.1:54321@example.com/callback?n=1',
  'http://127.0.0.1.example.com:54321/callback',
  'https://example.com/callback',
]

/** cbreakd's callback, as `plugin/helper/login.ts` builds it (a random port of the system's five-digit range). */
const CALLBACK = 'http://127.0.0.1:54555/callback?n=0123456789abcdef0123456789abcdef'
const UA = { 'user-agent': 'Mozilla/5.0 (cbreak sign-up check)' }

/** GitHub derives an app's public address from its name: `Coffee Break app` → `coffee-break-app`. */
export function appSlug(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

/** The app's name on GitHub's sign-in page (`Sign in to GitHub to continue to <strong>NAME</strong>`). */
export function appName(html: string): string | null {
  const m = /to continue to\s*<strong[^>]*>([^<]+)</i.exec(html)
  return m ? m[1]!.trim().replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"') : null
}

/** Where Supabase sends the browser after a cancelled sign-in that asked for `redirectTo`. */
async function redirectAfterCancel(fetchFn: Fetch, base: string, redirectTo: string): Promise<{ github: URL | null; back: string | null }> {
  const start = await fetchFn(`${base}/auth/v1/authorize?provider=github&redirect_to=${encodeURIComponent(redirectTo)}`, { redirect: 'manual' })
  const loc = start.headers.get('location')
  const github = loc && /^https:\/\/github\.com\/login\/oauth\/authorize\?/.test(loc) ? new URL(loc) : null
  const state = github?.searchParams.get('state')
  if (!state) return { github, back: null }
  const cancel = await fetchFn(`${base}/auth/v1/callback?error=access_denied&error_description=probe&state=${encodeURIComponent(state)}`, { redirect: 'manual' })
  return { github, back: cancel.headers.get('location') }
}

export async function checkSignup(
  fetchFn: Fetch = fetch,
  base = SUPABASE_URL,
  anonKey = SUPABASE_ANON_KEY,
  joinPublic?: () => Promise<PublicJoin>,
): Promise<Check[]> {
  const out: Check[] = []

  const settings = (await (await fetchFn(`${base}/auth/v1/settings`, { headers: { apikey: anonKey } })).json()) as {
    external?: Record<string, boolean>
    disable_signup?: boolean
  }
  out.push({
    name: 'GitHub provider',
    ok: settings.external?.github === true && settings.disable_signup !== true,
    detail:
      settings.external?.github !== true ? 'the GitHub provider is off (Supabase dashboard → Auth → Providers)'
      : settings.disable_signup ? 'new sign-ups are disabled (Supabase dashboard → Auth → Sign In / Providers → Allow new users to sign up)'
      : 'enabled, new users allowed',
  })
  // every account must be a GitHub account: bans and the account memory are keyed on the GitHub id
  const others = Object.entries(settings.external ?? {}).filter(([k, on]) => on === true && k !== 'github').map(([k]) => k)
  out.push({
    name: 'Only GitHub accounts',
    ok: others.length === 0,
    detail: others.length
      ? `accounts can also be made with: ${others.join(', ')} (Supabase dashboard → Auth → Sign In / Providers: turn it off; such an account cannot chat, but it can read every nickname)`
      : 'no other way to get an account',
  })

  if (joinPublic) {
    const got = await joinPublic().catch((): PublicJoin => 'unknown')
    out.push({
      name: 'Realtime private only',
      ok: got === 'refused' ? true : got === 'joined' ? false : null,
      detail:
        got === 'refused' ? 'a public channel is refused without a login'
        : got === 'joined'
          ? 'anyone with the public key can open channels and use up the connection quota: turn off "Allow public access" (Supabase dashboard → Realtime → Settings); cbreak uses private channels only'
          : 'Realtime did not answer the join',
    })
  }

  const { github, back } = await redirectAfterCancel(fetchFn, base, CALLBACK)
  if (!github) {
    out.push({ name: 'Sign-in redirect', ok: false, detail: 'Supabase did not send the browser to github.com/login/oauth/authorize' })
    return out
  }
  out.push({
    name: 'Helper callback allowed',
    ok: back?.startsWith('http://127.0.0.1:54555/callback?') === true && back.includes('n=0123456789abcdef0123456789abcdef'),
    detail: back?.startsWith('http://127.0.0.1:54555/callback?')
      ? 'http://127.0.0.1:<port>/callback?n=… is accepted'
      : `Supabase falls back to ${back ? new URL(back).origin : 'nothing'}: add http://127.0.0.1:[0-9][0-9][0-9][0-9][0-9]/callback* to Auth → URL Configuration → Redirect URLs (never with a * as the port: that also matches addresses on other hosts)`,
  })

  // A sign-in asked to come back to another host must fall back to the Site URL.
  const leaks: string[] = []
  let unknown = 0
  for (const to of FOREIGN) {
    const res = await redirectAfterCancel(fetchFn, base, to)
    if (res.back === null) unknown++
    else if (res.back.startsWith(to.split('?')[0]!)) leaks.push(to)
  }
  out.push({
    name: 'Foreign redirects refused',
    ok: leaks.length ? false : unknown ? null : true,
    detail: leaks.length
      ? `Supabase would send a finished sign-in to ${leaks.join(' and ')} (what stands before an @ is only a user name; the host comes after it): ` +
        'whoever sends someone such a link gets their login. Remove the entry that matches it from Auth → URL Configuration → Redirect URLs, ' +
        'in particular any 127.0.0.1 entry with * as the port (Supabase accepts real loopback addresses by itself)'
      : unknown ? `${unknown} of ${FOREIGN.length} probes got no answer`
      : `${FOREIGN.length} addresses on other hosts all fall back to the Site URL`,
  })

  const clientId = github.searchParams.get('client_id') ?? ''
  if (!clientId.startsWith('Iv')) {
    out.push({ name: 'GitHub app open to everyone', ok: true, detail: `client ${clientId} is an OAuth App: any GitHub account can authorize it` })
    return out
  }
  // A GitHub App: only a public one can be authorized by accounts other than its owner.
  const name = appName(await (await fetchFn(github.toString(), { headers: UA })).text())
  if (!name) {
    out.push({ name: 'GitHub app open to everyone', ok: null, detail: `could not read the app's name for client ${clientId} from GitHub's sign-in page` })
    return out
  }
  const slug = appSlug(name)
  const api = await fetchFn(`https://api.github.com/apps/${slug}`, { headers: { ...UA, accept: 'application/vnd.github+json' } })
  if (api.status === 200) {
    out.push({ name: 'GitHub app open to everyone', ok: true, detail: `"${name}" is public: any GitHub account can authorize it` })
    return out
  }
  const page = await (await fetchFn(`https://github.com/apps/${slug}`, { headers: UA })).text()
  if (/is\s+a\s+private\s+GitHub\s+App/i.test(page)) { // the page breaks the sentence over two lines
    out.push({
      name: 'GitHub app open to everyone',
      ok: false,
      detail:
        `"${name}" is a PRIVATE GitHub App: GitHub answers 404 to everyone but its owner, so nobody else can sign in. ` +
        `Fix: github.com → Settings → Developer settings → GitHub Apps → ${name} → Advanced → Make public.`,
    })
  } else {
    out.push({ name: 'GitHub app open to everyone', ok: null, detail: `could not tell whether "${name}" (github.com/apps/${slug}) is public (GitHub API ${api.status})` })
  }
  return out
}

/** Joins a public channel of a random name without a login, as anyone holding the public key can try. */
export async function joinPublicChannel(base = SUPABASE_URL, anonKey = SUPABASE_ANON_KEY, waitMs = 12_000): Promise<PublicJoin> {
  const client = createClient(base, anonKey, { auth: { persistSession: false, autoRefreshToken: false } })
  try {
    return await new Promise<PublicJoin>((resolve) => {
      const timer = setTimeout(() => resolve('unknown'), waitMs)
      client.channel(`check-${crypto.randomUUID().slice(0, 8)}`, { config: { private: false } }).subscribe((status, err) => {
        if (status === 'SUBSCRIBED') resolve('joined')
        else if (status === 'CHANNEL_ERROR' && /PrivateOnly/i.test(err?.message ?? '')) resolve('refused')
        else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') resolve('unknown')
        else return
        clearTimeout(timer)
      })
    })
  } finally {
    await client.removeAllChannels().catch(() => {})
  }
}

if (import.meta.main) {
  const checks = await checkSignup(fetch, SUPABASE_URL, SUPABASE_ANON_KEY, () => joinPublicChannel())
  for (const c of checks) console.log(`${c.ok === true ? '✓' : c.ok === false ? '✗' : '?'} ${c.name}: ${c.detail}`)
  const failed = checks.filter((c) => c.ok === false).length
  console.log(failed ? `\n${failed} problem${failed > 1 ? 's' : ''} found.` : '\nNothing found that keeps a new person from signing in, and nothing left open.')
  process.exit(failed ? 1 : 0)
}
