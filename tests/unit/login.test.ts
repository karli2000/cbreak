import { expect, test } from 'bun:test'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createHelperClient } from '../../plugin/helper/auth'
import { startLogin } from '../../plugin/helper/login'
import { browserCommand, isRemote } from '../../plugin/helper/login'

test('WSL opens the browser through powershell and doubles single quotes', () => {
  expect(browserCommand('https://x/?a=1', 'linux', true)).toEqual([
    'powershell.exe',
    ['-NoProfile', '-Command', "Start-Process 'https://x/?a=1'"],
  ])
  expect(browserCommand("https://x/?a='b", 'linux', true)[1][2]).toBe("Start-Process 'https://x/?a=''b'")
})

test('darwin uses open, linux uses xdg-open', () => {
  expect(browserCommand('https://x', 'darwin', false)).toEqual(['open', ['https://x']])
  expect(browserCommand('https://x', 'linux', false)).toEqual(['xdg-open', ['https://x']])
})


const fake = (exchange: () => Promise<unknown>) =>
  ({
    auth: {
      signInWithOAuth: async ({ options }: { options: { redirectTo: string } }) => ({
        data: { url: `https://auth.example/authorize?redirect_to=${encodeURIComponent(options.redirectTo)}` },
        error: null,
      }),
      exchangeCodeForSession: exchange,
    },
  }) as unknown as SupabaseClient

test('startLogin resolves with the exchanged session', async () => {
  const session = { access_token: 'a' }
  const opened: string[] = []
  const { url, done } = await startLogin(fake(async () => ({ data: { session }, error: null })), {
    open: (u) => void opened.push(u),
    timeoutMs: 5000,
  })
  expect(opened).toEqual([url])
  const redirect = new URL(url).searchParams.get('redirect_to')!
  expect(redirect).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback\?n=[0-9a-f]{32}$/)
  const page = await (await fetch(`${redirect}&code=abc`)).text()
  expect(page).toContain('Signed in to cbreak')
  expect(await done).toBe(session as never)
})

test('a callback without the nonce is a 404 and changes nothing, even with an error', async () => {
  const { url, done } = await startLogin(fake(async () => ({ data: {}, error: null })), { open: () => {}, timeoutMs: 5000 })
  const redirect = new URL(url).searchParams.get('redirect_to')!
  const bare = redirect.replace(/\?n=.*$/, '')
  expect((await fetch(`${bare}?error=access_denied`)).status).toBe(404)
  expect((await fetch(`${bare}?n=0000&code=abc`)).status).toBe(404)
  expect((await fetch(`${bare}?code=abc`)).status).toBe(404)
  let settled = false
  done.then(() => (settled = true), () => (settled = true))
  await Bun.sleep(20)
  expect(settled).toBe(false)
  // the real error (with the nonce) still ends it
  expect((await fetch(`${redirect}&error=access_denied`)).status).toBe(200)
  await expect(done).rejects.toThrow('access_denied')
})

test('after three failed exchanges the login gives up', async () => {
  const { url, done } = await startLogin(fake(async () => ({ data: {}, error: new Error('bad') })), { open: () => {}, timeoutMs: 5000 })
  const redirect = new URL(url).searchParams.get('redirect_to')!
  for (let i = 0; i < 3; i++) expect((await fetch(`${redirect}&code=junk${i}`)).status).toBe(400)
  expect((await fetch(`${redirect}&code=junk3`)).status).toBe(429)
  await expect(done).rejects.toThrow('too many callback attempts')
})

test('startLogin rejects on timeout', async () => {
  const { done } = await startLogin(fake(async () => ({ data: {}, error: null })), { open: () => {}, timeoutMs: 30 })
  await expect(done).rejects.toThrow('login timed out')
})

test('a bad code does not consume the PKCE verifier; the real callback still signs in', async () => {
  // mimics auth-js: signInWithOAuth stores the verifier, every exchange removes it, only a good code succeeds
  const client = createHelperClient('http://127.0.0.1:1', 'k')
  const storage = (client.auth as unknown as { storage: Storage }).storage
  const session = { access_token: 'a' }
  client.auth.signInWithOAuth = (async ({ options }: { options: { redirectTo: string } }) => {
    await storage.setItem('sb-x-code-verifier', 'verifier')
    return { data: { url: `https://auth.example/?redirect_to=${encodeURIComponent(options.redirectTo)}` }, error: null }
  }) as never
  client.auth.exchangeCodeForSession = (async (code: string) => {
    const v = await storage.getItem('sb-x-code-verifier')
    await storage.removeItem('sb-x-code-verifier')
    return v && code === 'good' ? { data: { session }, error: null } : { data: {}, error: new Error('bad') }
  }) as never
  const { url, done } = await startLogin(client, { open: () => {}, timeoutMs: 5000 })
  const redirect = new URL(url).searchParams.get('redirect_to')!
  expect((await fetch(`${redirect}&code=bogus`)).status).toBe(400)
  expect((await fetch(`${redirect}&code=good`)).status).toBe(200)
  expect(await done).toBe(session as never)
})

// ---- 0.3.11: short local link, paste-back, remote sessions ----

test('linux uses $BROWSER when it names one program (VS Code remote sets it), else xdg-open', () => {
  expect(browserCommand('https://x', 'linux', false, '/vscode/helpers/browser.sh')).toEqual(['/vscode/helpers/browser.sh', ['https://x']])
  expect(browserCommand('https://x', 'linux', false, 'firefox:chromium')).toEqual(['xdg-open', ['https://x']])
  expect(browserCommand('https://x', 'linux', false, 'firefox %s')).toEqual(['xdg-open', ['https://x']])
  expect(browserCommand('https://x', 'linux', false, '')).toEqual(['xdg-open', ['https://x']])
  // WSL and macOS keep their own way
  expect(browserCommand('https://x', 'linux', true, 'firefox')[0]).toBe('powershell.exe')
  expect(browserCommand('https://x', 'darwin', false, 'firefox')).toEqual(['open', ['https://x']])
})

test('isRemote: SSH, Codespaces, dev containers and Docker count; CBREAK_REMOTE overrides', () => {
  const no = () => false
  expect(isRemote({}, no)).toBe(false)
  expect(isRemote({ SSH_CONNECTION: '10.0.0.2 51234 10.0.0.1 22' }, no)).toBe(true)
  expect(isRemote({ SSH_TTY: '/dev/pts/3' }, no)).toBe(true)
  expect(isRemote({ CODESPACES: 'true' }, no)).toBe(true)
  expect(isRemote({ REMOTE_CONTAINERS: 'true' }, no)).toBe(true)
  expect(isRemote({}, (p) => p === '/.dockerenv')).toBe(true)
  expect(isRemote({ SSH_TTY: '/dev/pts/3', CBREAK_REMOTE: '0' }, no)).toBe(false)
  expect(isRemote({ CBREAK_REMOTE: '1' }, no)).toBe(true)
})

test('the short local link redirects to the sign-in URL; a wrong token is a 404', async () => {
  const { url, local, done } = await startLogin(fake(async () => ({ data: {}, error: null })), { open: () => {}, timeoutMs: 5000 })
  done.catch(() => {})
  expect(local).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/go\/[0-9a-f]{10}$/)
  const res = await fetch(local, { redirect: 'manual' })
  expect(res.status).toBe(302)
  expect(res.headers.get('location')).toBe(url)
  expect(res.headers.get('cache-control')).toBe('no-store')
  expect((await fetch(local.replace(/[0-9a-f]{10}$/, '0000000000'), { redirect: 'manual' })).status).toBe(404)
  expect((await fetch(local.replace(/\/go\/.*$/, '/go/'), { redirect: 'manual' })).status).toBe(404)
  // the short link gives away nothing a callback needs to be accepted without the nonce
  expect(local).not.toContain(new URL(new URL(url).searchParams.get('redirect_to')!).searchParams.get('n')!)
})

test('finish: the pasted callback address signs in (a browser on another machine)', async () => {
  const session = { access_token: 'a' }
  const codes: string[] = []
  const { url, done, finish } = await startLogin(
    fake(async (...a: unknown[]) => (codes.push(String(a[0])), { data: { session }, error: null })),
    { open: () => {}, timeoutMs: 5000 },
  )
  const redirect = new URL(url).searchParams.get('redirect_to')!
  expect(await finish(`  ${redirect}&code=abc  `)).toBe('signed_in')
  expect(codes).toEqual(['abc'])
  expect(await done).toBe(session as never)
})

test('finish: anything but this login\'s callback address is invalid and changes nothing', async () => {
  let exchanges = 0
  const { url, done, finish } = await startLogin(fake(async () => (exchanges++, { data: {}, error: new Error('bad') })), {
    open: () => {},
    timeoutMs: 5000,
  })
  const redirect = new URL(url).searchParams.get('redirect_to')!
  expect(await finish('hello')).toBe('invalid')
  expect(await finish('')).toBe('invalid')
  expect(await finish(url)).toBe('invalid') // the sign-in link itself, not the page after it
  expect(await finish(redirect)).toBe('invalid') // no code
  expect(await finish(`${redirect.replace(/n=[0-9a-f]+/, 'n=00')}&code=abc`)).toBe('invalid')
  expect(await finish(`${redirect.replace('/callback', '/other')}&code=abc`)).toBe('invalid')
  expect(exchanges).toBe(0)
  // a code that does not exchange is rejected and leaves the login pending
  expect(await finish(`${redirect}&code=junk`)).toBe('rejected')
  let settled = false
  done.then(() => (settled = true), () => (settled = true))
  await Bun.sleep(20)
  expect(settled).toBe(false)
  // an explicit error in the pasted address ends the login, as the callback page would
  expect(await finish(`${redirect}&error=access_denied`)).toBe('failed')
  await expect(done).rejects.toThrow('access_denied')
  expect(await finish(`${redirect}&code=abc`)).toBe('invalid') // over
})

test('pasted and browser callbacks share the three-exchange limit', async () => {
  const { url, done, finish } = await startLogin(fake(async () => ({ data: {}, error: new Error('bad') })), { open: () => {}, timeoutMs: 5000 })
  const redirect = new URL(url).searchParams.get('redirect_to')!
  expect(await finish(`${redirect}&code=j1`)).toBe('rejected')
  expect((await fetch(`${redirect}&code=j2`)).status).toBe(400)
  expect(await finish(`${redirect}&code=j3`)).toBe('rejected')
  expect(await finish(`${redirect}&code=j4`)).toBe('failed')
  await expect(done).rejects.toThrow('too many callback attempts')
})

test('the callback page says what to do next', async () => {
  const { url, done } = await startLogin(fake(async () => ({ data: { session: { access_token: 'a' } }, error: null })), { open: () => {}, timeoutMs: 5000 })
  const redirect = new URL(url).searchParams.get('redirect_to')!
  const res = await fetch(`${redirect}&code=abc`)
  const html = await res.text()
  expect(html).toContain('Signed in to cbreak')
  expect(html).toContain('Go back to Claude Code')
  expect(html).not.toMatch(/<script|https?:\/\//) // self-contained: no script, nothing loaded from anywhere
  expect(res.headers.get('cache-control')).toBe('no-store')
  await done
})
