import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dir, '../..')
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8')

// Claude Code's plugin page warns "A hook may approve or rewrite every tool call before you're
// asked" for every plugin whose hooks are a module, whatever the module does. The README tells
// people that cbreak hooks no tool call; this keeps that sentence true.
test('the mod hooks no tool call, as the README says', () => {
  const events = [...read('plugin/hooks/register.ts').matchAll(/\bon\(\s*'([^']+)'/g)].map((m) => m[1]!)
  expect(events.sort()).toEqual([
    'command.run',
    'prompt.submit',
    'session.end',
    'session.start',
    'turn.complete',
    'turn.start',
    'ui.close',
    'ui.render',
  ])

  const readme = read('README.md')
  // Booleans, so a failure does not print the whole README.
  expect(readme.includes("A hook may approve or rewrite every tool call before you're asked")).toBe(true)
  expect(readme.includes('claude plugin validate plugin')).toBe(true)
})
