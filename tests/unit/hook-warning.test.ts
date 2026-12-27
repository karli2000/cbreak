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

// Claude Code hands a mod the prompt (`prompt.submit`, `turn.start`) and the answer
// (`turn.complete`) with the events cbreak listens to. The privacy texts say that the mod uses
// only the timing, and that it has no hook on tool calls (they used to say it "sees tool calls").
const PRIVACY_TEXTS = [
  'README.md',
  'plugin/skills/cbreak-help/SKILL.md',
  'web/public/index.html',
  'web/public/privacy.html',
]

test('the privacy texts say what the mod is handed, and none claims tool calls', () => {
  for (const path of PRIVACY_TEXTS) {
    const text = read(path)
    expect([path, /sees (your )?prompts and tool calls/.test(text)]).toEqual([path, false])
    expect([path, /Claude's answer/.test(text)]).toEqual([path, true])
    expect([path, /(no hook on|does not hook) tool calls/.test(text)]).toEqual([path, true])
  }
})

test("the README's privacy paragraph is the help skill's, word for word", () => {
  const skill = read('plugin/skills/cbreak-help/SKILL.md')
  const paragraph = /^## Privacy\n\n(.+)\n/m.exec(skill)?.[1] ?? ''
  expect(paragraph.length).toBeGreaterThan(100)
  expect(read('README.md').includes(`## Privacy\n\n${paragraph}\n`)).toBe(true)
})

test('the hooks read no prompt and no answer', () => {
  const src = read('plugin/hooks/register.ts')
  expect(src.match(/\be\.(text|answer|attachments|context)\b/g) ?? []).toEqual([])
})
