// The GitHub Actions workflows: four that deploy on a merge into main (docs/deploy.md "Automatic deploys")
// and one that checks every pull request (docs/deploy.md "Checks on pull requests").
import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { SUPABASE_URL } from '../../plugin/shared/backend.ts'

const root = join(import.meta.dir, '../..')
const dir = join(root, '.github/workflows')
const FILES = ['deploy-database.yml', 'deploy-functions.yml', 'deploy-homepage.yml', 'deploy-mod-site.yml']
const CHECKS = 'checks.yml'

type Step = { name?: string; uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, string>; 'working-directory'?: string }
type Job = { needs?: string | string[]; steps: Step[]; environment?: string; env?: Record<string, string>; if?: string }
type Workflow = {
  on: { push: { branches: string[]; paths: string[] }; workflow_dispatch: unknown }
  permissions: Record<string, string>
  concurrency: { group: string; 'cancel-in-progress': boolean }
  env?: Record<string, string>
  jobs: Record<string, Job>
}

const text = (f: string) => readFileSync(join(dir, f), 'utf8')
const load = (f: string) => Bun.YAML.parse(text(f)) as Workflow
const runs = (w: Workflow, job: string) => w.jobs[job]!.steps.map((s) => s.run ?? '').join('\n')
const PROJECT_REF = new URL(SUPABASE_URL).hostname.split('.')[0]!

test('exactly the four deploy workflows and the pull-request checks exist', () => {
  expect(readdirSync(dir).sort()).toEqual([CHECKS, ...FILES])
})

test('every workflow installs the Bun the committed helper bundle was built with', () => {
  const built = /built with bun (\S+)/.exec(readFileSync(join(root, 'plugin/dist/cbreakd.js'), 'utf8').split('\n')[1]!)![1]!
  for (const f of [CHECKS, ...FILES]) {
    const setups = Object.values(load(f).jobs).flatMap((j) => j.steps.filter((s) => s.uses?.startsWith('oven-sh/setup-bun@')))
    expect(setups.length).toBeGreaterThan(0)
    for (const s of setups) expect(String(s.with!['bun-version'])).toBe(built)
  }
})

describe.each(FILES)('%s', (f) => {
  const w = load(f)

  test('runs on a push to main and by hand, one run at a time, never cancelled', () => {
    expect(w.on.push.branches).toEqual(['main'])
    expect(w.on.push.paths.length).toBeGreaterThan(0)
    expect('workflow_dispatch' in w.on).toBe(true)
    expect(w['concurrency']['cancel-in-progress']).toBe(false)
  })

  test('reads the repo only', () => {
    expect(w.permissions).toEqual({ contents: 'read' })
  })

  test('every action is pinned to a commit', () => {
    const uses = Object.values(w.jobs).flatMap((j) => j.steps.flatMap((s) => (s.uses ? [s.uses] : [])))
    expect(uses.length).toBeGreaterThan(0)
    for (const u of uses) expect(u).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/)
  })

  test('never pushes the Supabase config (dashboard auth settings would be overwritten)', () => {
    for (const job of Object.keys(w.jobs)) expect(runs(w, job)).not.toMatch(/config\s+push/)
  })

  test('the deploy job runs in the production environment, only from main, and checks its secrets first', () => {
    const deploy = w.jobs['deploy']!
    expect(deploy.environment).toBe('production')
    expect(deploy.if).toBe("github.ref == 'refs/heads/main'")
    const first = deploy.steps.find((s) => s.run)!.run!
    expect(first).toContain('::error::')
  })
})

test('database: migrations are tested with pgTAP before they are pushed to the hosted project', () => {
  const w = load('deploy-database.yml')
  expect(w.on.push.paths).toEqual(['supabase/migrations/**'])
  expect(runs(w, 'test')).toContain('bun run db:test')
  expect(w.jobs['deploy']!.needs).toBe('test')
  expect(w.env!['PROJECT_REF']).toBe(PROJECT_REF)
  const push = runs(w, 'deploy')
  expect(push).toContain('bunx supabase db push --remote="$PROJECT_REF" --skip-vault --yes')
  expect(push).not.toContain('--include-seed')
  expect(push).not.toContain('--include-all')
})

test('functions: github-age is deployed to the hosted project', () => {
  const w = load('deploy-functions.yml')
  expect(w.on.push.paths).toEqual(['supabase/functions/**'])
  expect(w.env!['PROJECT_REF']).toBe(PROJECT_REF)
  expect(runs(w, 'deploy')).toContain('bunx supabase functions deploy github-age --use-api --remote="$PROJECT_REF" --yes')
})

/** Files outside `home` that the TypeScript under `dir` imports (relative imports, followed transitively), sorted. */
function importsOutside(dir: string, home: string): string[] {
  const outside = new Set<string>()
  const scan = (p: string) => {
    for (const m of readFileSync(p, 'utf8').matchAll(/from '(\.[^']+)'/g)) {
      const target = relative(root, resolve(dirname(p), m[1]!))
      if (target.startsWith(home) || outside.has(target)) continue
      outside.add(target)
      if (existsSync(join(root, target))) scan(join(root, target)) // what an imported file imports ships too
    }
  }
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (/\.tsx?$/.test(e.name)) scan(p)
    }
  }
  walk(join(root, dir))
  for (const p of outside) expect(existsSync(join(root, p))).toBe(true)
  return [...outside].sort()
}

test('moderator site: the paths cover every file outside site/ that the site imports', () => {
  const outside = importsOutside('site/src', 'site/')
  expect(outside.length).toBeGreaterThan(0)
  expect(load('deploy-mod-site.yml').on.push.paths).toEqual(['site/**', ...outside])
})

test('moderator site: tested, then deployed with the package scripts (one wrangler pin)', () => {
  const w = load('deploy-mod-site.yml')
  expect(runs(w, 'deploy')).toContain('bun test src/headers.test.ts')
  expect(runs(w, 'deploy')).toContain('bun run site:upload')
})

test('homepage: the paths cover web/ and every file outside it that its function imports', () => {
  const outside = importsOutside('web/functions', 'web/')
  expect(outside).toEqual(['plugin/shared/backend.ts'])
  expect(load('deploy-homepage.yml').on.push.paths).toEqual(['web/**', ...outside])
})

test('homepage: tested, then deployed with the package script', () => {
  const w = load('deploy-homepage.yml')
  expect(runs(w, 'deploy')).toContain('bun test tests/unit/web.test.ts tests/unit/web-stats.test.ts')
  expect(runs(w, 'deploy')).toContain('bun run web:deploy')
})

test('the Cloudflare deploys install the root packages (wrangler is a root dev dependency) before deploying', () => {
  for (const f of ['deploy-homepage.yml', 'deploy-mod-site.yml']) {
    const steps = load(f).jobs['deploy']!.steps
    const install = steps.findIndex((s) => s.run === 'bun install --frozen-lockfile' && !s['working-directory'])
    const deploy = steps.findIndex((s) => /bun run (web:deploy|site:upload)/.test(s.run ?? ''))
    expect(install).toBeGreaterThan(-1)
    expect(install).toBeLessThan(deploy)
  }
})

const SUPABASE = { SUPABASE_ACCESS_TOKEN: '${{ secrets.SUPABASE_ACCESS_TOKEN }}' }
const CLOUDFLARE = {
  CLOUDFLARE_API_TOKEN: '${{ secrets.CLOUDFLARE_API_TOKEN }}',
  CLOUDFLARE_ACCOUNT_ID: '${{ secrets.CLOUDFLARE_ACCOUNT_ID }}',
}
/** Per workflow: the secrets, and the commands that talk to the provider (the only steps, next to the check, that get them). */
const SECRETS: Record<string, { env: Record<string, string>; commands: RegExp }> = {
  'deploy-database.yml': { env: SUPABASE, commands: /^bunx supabase db push / },
  'deploy-functions.yml': { env: SUPABASE, commands: /^bunx supabase functions deploy / },
  'deploy-homepage.yml': { env: CLOUDFLARE, commands: /^bun run web:deploy$/ },
  'deploy-mod-site.yml': { env: CLOUDFLARE, commands: /^bun run site:upload$/ },
}

describe.each(FILES)('%s secrets', (f) => {
  const w = load(f)
  const { env, commands } = SECRETS[f]!

  test('no secret is set for a whole workflow or job (an install, test or build step must not see one)', () => {
    expect(JSON.stringify(w.env ?? {})).not.toContain('secrets.')
    for (const j of Object.values(w.jobs)) expect(JSON.stringify(j.env ?? {})).not.toContain('secrets.')
  })

  test('only the secrets check and the provider commands get them, and each of those gets all of them', () => {
    const steps = Object.values(w.jobs).flatMap((j) => j.steps)
    const needs = (s: Step) => (s.run ?? '').includes('::error::') || commands.test(s.run ?? '')
    expect(steps.filter(needs).length).toBeGreaterThan(1)
    for (const s of steps) {
      if (needs(s)) expect(s.env).toEqual(env)
      else expect(JSON.stringify(s)).not.toContain('secrets.')
    }
    // nothing else in the file names a secret (a `with:` input, an expression in a script)
    expect(text(f).match(/secrets\./g)!.length).toBe(steps.filter(needs).length * Object.keys(env).length)
  })
})

test('moderator site: built without the secrets, then uploaded; the package scripts hold the one wrangler command', () => {
  const steps = load('deploy-mod-site.yml').jobs['deploy']!.steps
  const build = steps.findIndex((s) => s.run === 'bun run site:build')
  const upload = steps.findIndex((s) => s.run === 'bun run site:upload')
  expect(build).toBeGreaterThan(-1)
  expect(build).toBeLessThan(upload)
  const scripts = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts
  expect(scripts['site:upload']).toBe('wrangler pages deploy site/dist --project-name coffeebreak-mod --branch main')
  expect(scripts['site:deploy']).toBe('bun run site:build && bun run site:upload')
})

describe('checks.yml', () => {
  const raw = text(CHECKS).replace(/^\s*#.*$/gm, '') // without the comments, which name what must not be in here
  const w = Bun.YAML.parse(raw) as {
    on: Record<string, unknown>
    permissions: Record<string, string>
    jobs: Record<string, Job & { name?: string }>
  }
  const steps = () => w.jobs['checks']!.steps

  test('runs on every pull request and on nothing else', () => {
    // no branch or path filter: a required check that does not run would block the merge for ever
    expect(Object.keys(w.on)).toEqual(['pull_request'])
    expect(w.on['pull_request']).toBeNull()
    // pull_request_target would run with the repository's secrets and a write token on a stranger's code
    expect(raw).not.toContain('pull_request_target')
  })

  test('has no secrets, no environment and a read-only token', () => {
    expect(raw).not.toContain('secrets.')
    expect(raw).not.toContain('environment')
    expect(w.permissions).toEqual({ contents: 'read' })
    const checkout = steps().find((s) => s.uses?.startsWith('actions/checkout@'))!
    expect(checkout.with).toEqual({ 'persist-credentials': false })
  })

  test('one job named checks (the name the ruleset for main requires)', () => {
    expect(Object.keys(w.jobs)).toEqual(['checks'])
    expect(w.jobs['checks']!.name).toBeUndefined()
  })

  test('nothing can skip the job or a step, or let a failure pass', () => {
    // GitHub counts a skipped job as passed: a stray `if:` would quietly switch the required check off
    const job = w.jobs['checks']! as unknown as Record<string, unknown>
    expect(Object.keys(job).sort()).toEqual(['runs-on', 'steps', 'timeout-minutes'])
    for (const s of steps()) {
      for (const key of Object.keys(s)) expect(['name', 'uses', 'with', 'run', 'working-directory']).toContain(key)
    }
    expect(raw).not.toMatch(/continue-on-error|\|\|\s*true/)
  })

  test('every action is pinned to a commit', () => {
    const uses = steps().flatMap((s) => (s.uses ? [s.uses] : []))
    expect(uses.length).toBeGreaterThan(0)
    for (const u of uses) expect(u).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/)
  })

  test('installs from the lockfiles, then: unit tests (bundle comparison included), type-checks, secret scan, site tests', () => {
    const at = (run: string, cwd?: string) => steps().findIndex((s) => s.run === run && s['working-directory'] === cwd)
    const order = [
      at('bun install --frozen-lockfile'),
      at('bun run test:unit'),
      at('bunx tsc --noEmit'),
      at('scripts/prepublish-audit.sh'),
      at('bun install --frozen-lockfile', 'site'),
      at('bun test', 'site'),
      at('bunx tsc -p .', 'site'),
    ]
    expect(order).not.toContain(-1)
    expect(order).toEqual([...order].sort((a, b) => a - b))
    expect(existsSync(join(root, 'tests/unit/helper-bundle.test.ts'))).toBe(true)
  })

  test('never deploys or touches the hosted project', () => {
    expect(runs(w as unknown as Workflow, 'checks')).not.toMatch(/deploy|db push|config\s+push|wrangler|--remote/)
  })
})

test('the edge function pins its one import to an exact version (the deploy bundles whatever the specifier resolves to)', () => {
  const src = readFileSync(join(root, 'supabase/functions/github-age/index.ts'), 'utf8')
  const specs = [...src.matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]!)
  expect(specs.length).toBeGreaterThan(0)
  for (const s of specs) expect(s).toMatch(/^(jsr|npm):@?[\w./-]+@\d+\.\d+\.\d+$/)
})
