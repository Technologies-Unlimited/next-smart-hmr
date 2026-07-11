import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RouteMapper, detectAppDir } from '../src/server/route-mapper'
import { normalizePath } from '../src/server/resolver'
import { DEFAULT_CONFIG } from '../src/shared/types'

/**
 * SAME-BATCH ORDERING — a confirmed stale-risk defect (audit 2026-07-11).
 *
 * When an agent creates util.ts AND page.tsx importing it inside ONE debounce
 * batch, processChanges handles files in batch order. If the importer is
 * processed BEFORE its new dependency enters knownFiles, resolveImport
 * returns null and the edge is silently never built — and nothing re-resolves
 * the importer afterwards. Every subsequent edit to the dependency then maps
 * to [] ("affects nothing"), so the importing route's tab is NEVER told to
 * refresh: the silent-stale failure mode, permanent until the importer file
 * itself is edited again.
 *
 * fs.watch delivers creation events in arbitrary order, so roughly half of
 * multi-file scaffolds (a very common agent operation) hit the broken order.
 *
 * The importer-first cases are test.failing: they PIN the intended behavior
 * and go red-on-pass the moment the defect is fixed (then remove .failing).
 * The dependency-first cases pass today and guard against regression.
 */

let projectDir: string

function writeProjectFile(relativePath: string, content: string): string {
  const fullPath = join(projectDir, relativePath)
  mkdirSync(join(fullPath, '..'), { recursive: true })
  writeFileSync(fullPath, content)
  return normalizePath(fullPath)
}

async function buildMapper(): Promise<RouteMapper> {
  const appDir = await detectAppDir(projectDir)
  const mapper = new RouteMapper(normalizePath(projectDir), appDir, { ...DEFAULT_CONFIG })
  await mapper.build()
  return mapper
}

beforeEach(() => {
  projectDir = normalizePath(mkdtempSync(join(tmpdir(), 'smart-hmr-batch-')))
  writeProjectFile('src/app/layout.tsx', `export default function L({children}) { return children }\n`)
  writeProjectFile('src/app/alpha/page.tsx', `export default function A() { return null }\n`)
  writeFileSync(join(projectDir, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { paths: { '@/*': ['./src/*'] } },
  }))
})

afterEach(() => {
  rmSync(projectDir, { recursive: true, force: true })
})

describe('same-batch file creation — dependency-first order (works today; regression guard)', () => {
  test('edge is built when the dependency precedes its importer in the batch', async () => {
    const mapper = await buildMapper()
    const page = writeProjectFile(
      'src/app/beta/page.tsx',
      `import '@/lib/fresh-util'\nexport default function B() { return null }\n`
    )
    const util = writeProjectFile('src/lib/fresh-util.ts', `export const u = 1\n`)

    await mapper.processChanges([util, page])

    writeProjectFile('src/lib/fresh-util.ts', `export const u = 2\n`)
    const result = await mapper.processChanges([util])
    expect(result.routes).toEqual(['/beta'])
  })
})

describe('same-batch file creation — importer-first order (confirmed defect: silent stale)', () => {
  test.failing('edge must be built even when the importer precedes its new dependency in the batch', async () => {
    const mapper = await buildMapper()
    const page = writeProjectFile(
      'src/app/beta/page.tsx',
      `import '@/lib/fresh-util'\nexport default function B() { return null }\n`
    )
    const util = writeProjectFile('src/lib/fresh-util.ts', `export const u = 1\n`)

    // Importer first — the order fs.watch can and does produce
    await mapper.processChanges([page, util])

    writeProjectFile('src/lib/fresh-util.ts', `export const u = 2\n`)
    const result = await mapper.processChanges([util])
    // Intended behavior: the util edit maps to the page that imports it.
    // Actual behavior today: [] — the edge was silently never built.
    expect(result.routes).toEqual(['/beta'])
  })

  test.failing('rename delivered as delete+create in one batch must preserve importer edges', async () => {
    const mapper = await buildMapper()
    // Existing dependency with an importer
    const util = writeProjectFile('src/lib/util-old.ts', `export const u = 1\n`)
    const page = writeProjectFile(
      'src/app/beta/page.tsx',
      `import '@/lib/util-new'\nexport default function B() { return null }\n`
    )
    await mapper.processChanges([util, page]) // settle: page imports util-new (not yet existing)

    // Agent renames util-old.ts -> util-new.ts: fs.watch emits delete(old) + create(new),
    // and the page (edited to the new specifier) can land in the same batch in any order.
    rmSync(join(projectDir, 'src/lib/util-old.ts'))
    const utilNew = writeProjectFile('src/lib/util-new.ts', `export const u = 1\n`)
    const pageEdited = writeProjectFile(
      'src/app/beta/page.tsx',
      `import '@/lib/util-new'\nexport default function B2() { return null }\n`
    )
    // Worst-case order: importer re-scanned before the new file exists in knownFiles
    await mapper.processChanges([pageEdited, util, utilNew])

    writeProjectFile('src/lib/util-new.ts', `export const u = 2\n`)
    const result = await mapper.processChanges([utilNew])
    expect(result.routes).toEqual(['/beta'])
  })
})
