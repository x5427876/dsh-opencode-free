// The plugin under test, loaded into an offline sandbox. `apply()` reads and
// writes the catalogue cache under `DSH_HOME` (default `~/.dsh`) and fetches the
// official list through `globalThis.fetch`, so both point away from the
// developer's machine before any test body runs.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after } from 'node:test'

const sandboxHome = await mkdtemp(join(tmpdir(), 'opf-hermetic-'))
const realDshHome = process.env.DSH_HOME
const realFetch = globalThis.fetch
process.env.DSH_HOME = sandboxHome
globalThis.fetch = async () => new Response('offline in unit tests', { status: 503 })
after(async () => {
  globalThis.fetch = realFetch
  if (realDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = realDshHome
  await rm(sandboxHome, { recursive: true, force: true })
})

// The source, not `lib/`: running one test file does not rebuild, so importing the
// build here would silently test a stale one.
export const plugin = await import('../src/index.ts')

// pi-ai's built-in opencode table can lack a responses-channel model; the
// transport follows `model.api`, so a derived record exercises the same path.
export const modelFor = (provider, api) =>
  provider.getModels().find((m) => m.api === api) ?? { ...provider.getModels()[0], api }
