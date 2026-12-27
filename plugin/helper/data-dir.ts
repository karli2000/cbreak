// The helper's data folder: $CBREAK_DATA_DIR, else <config>/cbreak (XDG_CONFIG_HOME or ~/.config);
// both must be absolute paths.
// Coffee Break was renamed to cbreak in 0.3.0: an old <config>/coffeebreak folder (login, nothing
// else) is moved over once, so people stay signed in. An existing cbreak folder is never touched.
import { existsSync, renameSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

/**
 * Only an absolute path counts. An empty or relative one (the XDG spec calls it invalid) would put
 * the login file under whatever directory the helper was started in.
 */
const absolute = (v: string | undefined): string | null => (v && isAbsolute(v) ? v : null)

export function dataDirFor(env: Record<string, string | undefined>, home: string): string {
  const own = absolute(env.CBREAK_DATA_DIR)
  if (own) return own
  const config = absolute(env.XDG_CONFIG_HOME) ?? join(home, '.config')
  const dir = join(config, 'cbreak')
  const legacy = join(config, 'coffeebreak')
  if (!existsSync(dir) && existsSync(legacy)) {
    try {
      renameSync(legacy, dir)
    } catch {} // another helper moved it first, or it is not movable: start signed out
  }
  return dir
}
