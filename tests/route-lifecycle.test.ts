import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RouteMapper, detectAppDir } from '../src/server/route-mapper'
import { normalizePath } from '../src/server/resolver'
import { pathToRouteId } from '../src/server/routes'
import { DEFAULT_CONFIG } from '../src/shared/types'

/**
 * Route/graph lifecycle pins from the 2026-07-11 perfection audit.
 * All confirmed by probes against the real implementation. The test.failing
 * cases are UNFIXED stale-class defects: they document intended behavior and
 * flip red the moment a fix lands (then remove .failing).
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
  projectDir = normalizePath(mkdtempSync(join(tmpdir(), 'smart-hmr-lifecycle-')))
  writeProjectFile('src/app/layout.tsx', `export default function L({children}) { return children }\n`)
  // Filler pages so a single affected page stays under the 75% '*'-collapse
  writeProjectFile('src/app/fill-one/page.tsx', `export default function F1() { return null }\n`)
  writeProjectFile('src/app/fill-two/page.tsx', `export default function F2() { return null }\n`)
  writeProjectFile('src/app/fill-three/page.tsx', `export default function F3() { return null }\n`)
  writeFileSync(join(projectDir, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { paths: { '@/*': ['./src/*'] } },
  }))
})

afterEach(() => {
  rmSync(projectDir, { recursive: true, force: true })
})

describe('delete-then-recreate of a dependency (confirmed defect: silent stale)', () => {
  test('recreating a deleted dependency must reconnect its importers\' edges', async () => {
    // page imports util (edge exists at build). Agent deletes util, then
    // recreates it later (codegen regeneration, git checkout of a file).
    // addFile only resolves the NEW file's own imports — nothing re-scans
    // the still-present importer, so page→util is never rebuilt: every later
    // util edit maps to [] and the /beta tab is silently stale forever.
    writeProjectFile(
      'src/app/beta/page.tsx',
      `import '@/lib/dep'\nexport default function B() { return null }\n`
    )
    const dep = writeProjectFile('src/lib/dep.ts', `export const d = 1\n`)
    const mapper = await buildMapper()

    rmSync(join(projectDir, 'src/lib/dep.ts'))
    await mapper.processChanges([dep]) // delete batch — blast radius correct here

    writeProjectFile('src/lib/dep.ts', `export const d = 2\n`)
    await mapper.processChanges([dep]) // recreate batch

    writeProjectFile('src/lib/dep.ts', `export const d = 3\n`)
    const result = await mapper.processChanges([dep]) // plain edit
    expect(result.routes).toEqual(['/beta'])
  })
})

describe('layout created after build (confirmed defect: silent stale)', () => {
  test('a new layout.tsx must map to its descendant routes', async () => {
    // Adding a layout to wrap an existing section is a routine agent
    // operation. Layouts are wired by convention (no import edge), and
    // deriveRouteEntry only handles page/route entries — the new layout
    // never enters layoutToDescendantRoutes, so every edit to it broadcasts
    // [] and the section's tabs never refresh for layout changes.
    writeProjectFile('src/app/dash/page.tsx', `export default function D() { return null }\n`)
    const mapper = await buildMapper()

    const layout = writeProjectFile(
      'src/app/dash/layout.tsx',
      `export default function DL({children}) { return children }\n`
    )
    await mapper.processChanges([layout]) // creation

    writeProjectFile(
      'src/app/dash/layout.tsx',
      `export default function DL2({children}) { return children }\n`
    )
    const result = await mapper.processChanges([layout]) // edit
    expect(result.routes).toContain('/dash')
  })
})

describe('pathToRouteId — route group edge cases (confirmed defect: unmatchable routeIds)', () => {
  test('nested route groups with trailing segments strip correctly (works today)', () => {
    expect(pathToRouteId('(public)/pricing/page.tsx')).toBe('/pricing')
    expect(pathToRouteId('dashboard/(admin)/users/page.tsx')).toBe('/dashboard/users')
  })

  test('a route group as the TERMINAL directory must strip to its parent path', () => {
    // app/(marketing)/page.tsx is served at '/' by Next, but the group regex
    // requires a trailing slash so the terminal group survives into the
    // routeId. '/(marketing)' can never match a real pathname → any tab on
    // that route is wrong-suppressed (stale).
    expect(pathToRouteId('(marketing)/page.tsx')).toBe('/')
    expect(pathToRouteId('dashboard/(overview)/page.tsx')).toBe('/dashboard')
  })

  test('a parenthesized NON-group segment survives (re-audit S7: foo(1) is not a route group)', () => {
    // Only WHOLE segments of the form (name) are Next route groups. A
    // directory like report(v1) is a literal path segment — over-stripping
    // it produced an unmatchable routeId.
    expect(pathToRouteId('report(v1)/page.tsx')).toBe('/report(v1)')
    expect(pathToRouteId('docs/api(beta)/page.tsx')).toBe('/docs/api(beta)')
    expect(pathToRouteId('(a)/(b)/page.tsx')).toBe('/')
  })
})
