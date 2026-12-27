// Checks from the outside, as a stranger's browser would, that a new person can sign in to the
// hosted backend with GitHub. Usage: bun run check:signup   (no credentials needed; exit 1 on a failure)
//
// Why it exists: for six weeks after launch only the owner could sign in, because the GitHub App
// behind the sign-in was private (GitHub then answers 404 to everyone but its owner). Nothing in
// the repo or in the backend can see that setting; this can.
//
// It starts two sign-ins and cancels them (`error=access_denied`), which stores nothing but two
// short-lived flow rows in Supabase Auth, as any visitor pressing "sign in" and closing the tab does.
import { SUPABASE_ANON_KEY, SUPABASE_URL } from '../plugin/shared/backend'

export type Check = { name: string; ok: boolean | null; detail: string }
type Fetch = (url: string, init?: RequestInit) => Promise<Response>

/** cbreakd's callback, as `plugin/helper/login.ts` builds it. */
const CALLBACK = 'http://127.0.0.1:5555/callback?n=0123456789abcdef0123456789abcdef'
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

export async function checkSignup(fetchFn: Fetch = fetch, base = SUPABASE_URL, anonKey = SUPABASE_ANON_KEY): Promise<Check[]> {
  const out: Check[] = []

  const settings = (await (await fetchFn(`${base}/auth/v1/settings`, { headers: { apikey: anonKey } })).json()) as {
    external?: { github?: boolean }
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

  const { github, back } = await redirectAfterCancel(fetchFn, base, CALLBACK)
  if (!github) {
    out.push({ name: 'Sign-in redirect', ok: false, detail: 'Supabase did not send the browser to github.com/login/oauth/authorize' })
    return out
  }
  out.push({
    name: 'Helper callback allowed',
    ok: back?.startsWith('http://127.0.0.1:5555/callback?') === true && back.includes('n=0123456789abcdef0123456789abcdef'),
    detail: back?.startsWith('http://127.0.0.1:5555/callback?')
      ? 'http://127.0.0.1:<port>/callback?n=… is accepted'
      : `Supabase falls back to ${back ? new URL(back).origin : 'nothing'}: add http://127.0.0.1:*/callback* to Auth → URL Configuration → Redirect URLs`,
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

if (import.meta.main) {
  const checks = await checkSignup()
  for (const c of checks) console.log(`${c.ok === true ? '✓' : c.ok === false ? '✗' : '?'} ${c.name}: ${c.detail}`)
  const failed = checks.filter((c) => c.ok === false).length
  console.log(failed ? `\n${failed} problem${failed > 1 ? 's' : ''}: new people cannot sign in.` : '\nNothing found that keeps a new person from signing in.')
  process.exit(failed ? 1 : 0)
}
