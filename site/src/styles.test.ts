// The layout rules that keep one person's message from reading like two (security analysis, item 11).
// happy-dom computes no layout, so this checks the rules; the rendering was measured in headless Chrome
// (320 to 1280 px, a message padded with no-break spaces, a 20-character name of the widest letter).
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const css = readFileSync(join(import.meta.dir, 'styles.css'), 'utf8')
const rule = (selector: string): string => {
  const m = new RegExp(`(?:^|\\})\\s*${selector.replace('.', '\\.')}\\s*\\{([^}]*)\\}`, 'm').exec(css)
  if (!m) throw new Error(`no rule for ${selector}`)
  return m[1]!.replace(/\s+/g, ' ')
}

test('a message row is a grid: the text has a column of its own that no name can take away', () => {
  // time, name, text, button. The name gets at most 40 % of the row (a wider one breaks inside its own column)
  // and the text every pixel that is left, never less than nothing: it cannot end up under the name.
  expect(rule('.msg-row')).toContain('display: grid;')
  expect(rule('.msg-row')).toContain('grid-template-columns: auto fit-content(40%) minmax(0, 1fr) auto;')
  expect(rule('.msg-time')).toContain('grid-column: 1;')
  expect(rule('.msg-who')).toContain('grid-column: 2;')
  expect(rule('.msg-who')).toContain('overflow-wrap: anywhere;')
  expect(rule('.msg-body')).toContain('grid-column: 3;')
  expect(rule('.msg-body')).toContain('overflow-wrap: anywhere;')
  expect(rule('.msg-row > button')).toContain('grid-column: 4;')
  // nothing may turn the row back into a wrapping flex line, where a wide name pushed the text below it,
  // or stop a name from breaking: an unbreakable name wider than its column would overlap the text
  for (const sel of ['.msg-who', '.msg-body']) expect(rule(sel)).not.toContain('nowrap')
  expect(rule('.msg-row')).not.toContain('flex')
})

test('on a narrow screen the time takes the row above and the three other columns stay', () => {
  const narrow = /@media \(max-width: 600px\) \{([\s\S]*?)\n\}/.exec(css)![1]!.replace(/\s+/g, ' ')
  expect(narrow).toContain('.msg-time { grid-column: 1 / -1; grid-row: 1;')
  expect(narrow).not.toContain('grid-template-columns')
})
