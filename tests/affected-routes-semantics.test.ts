import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RouteMapper, detectAppDir } from '../src/server/route-mapper'
import { normalizePath } from '../src/server/resolver'
import { DEFAULT_CONFIG, type SmartHMRConfig } from '../src/shared/types'

/**
 * Semantics tests for multi-agent churn scenarios. These pin the fix for the
 * broadcast-all ('*') fallback storms observed live on 2026-07-11:
 * 5 of 20 real watcher broadcasts were ['*'], caused by new files, deleted
 * files, css edits, and untraceable-but-known files. Each '*' defeats
 * suppression on every open tab.
 */

let projectDir: string

function writeProjectFile(relativePath: string, content: string): string {
  const fullPath = join(projectDir, relativePath)
  mkdirSync(join(fullPath, '..'), { recursive: true })
  writeFileSync(fullPath, content)
  return normalizePath(fullPath)
}

function makeConfig(): SmartHMRConfig {
  return { ...DEFAULT_CONFIG, verbose: false }
}

async function buildMapper(): Promise<RouteMapper> {
  const appDir = await detectAppDir(projectDir)
  const mapper = new RouteMapper(normalizePath(projectDir), appDir, makeConfig())
  await mapper.build()
  return mapper
}

beforeEach(() => {
  projectDir = normalizePath(mkdtempSync(join(tmpdir(), 'smart-hmr-sem-')))

  // A small app: two static pages, one dynamic route, one API route,
  // a shared lib, and a css file imported by one page.
  writeProjectFile('src/app/layout.tsx', `export default function L({children}) { return children }\n`)
  writeProjectFile(
    'src/app/alpha/page.tsx',
    `import '@/lib/shared'\nimport './alpha.css'\nexport default function A() { return null }\n`
  )
  writeProjectFile('src/app/alpha/alpha.css', `.alpha { color: gold }\n`)
  writeProjectFile('src/app/beta/page.tsx', `export default function B() { return null }\n`)
  writeProjectFile('src/app/items/[id]/page.tsx', `export default function I() { return null }\n`)
  writeProjectFile('src/app/api/ping/route.ts', `export function GET() { return new Response('ok') }\n`)
  writeProjectFile('src/lib/shared.ts', `export const shared = 1\n`)
  writeFileSync(join(projectDir, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { paths: { '@/*': ['./src/*'] } },
  }))
})

afterEach(() => {
  rmSync(projectDir, { recursive: true, force: true })
})

describe('processChanges semantics under agent churn', () => {
  test('editing an existing leaf page maps to exactly its route', async () => {
    const mapper = await buildMapper()
    const file = writeProjectFile('src/app/beta/page.tsx', `export default function B2() { return null }\n`)

    const result = await mapper.processChanges([file])
    expect(result.broadcast).toBe(true)
    expect(result.routes).toEqual(['/beta'])
  })

  test('a NEW route file created after build maps to its own route, not "*"', async () => {
    const mapper = await buildMapper()
    const newPage = writeProjectFile(
      'src/app/gamma/page.tsx',
      `export default function G() { return null }\n`
    )

    const result = await mapper.processChanges([newPage])
    expect(result.routes).toEqual(['/gamma'])
    expect(result.routes).not.toContain('*')
  })

  test('a NEW API route file created after build maps to its own route, not "*"', async () => {
    const mapper = await buildMapper()
    const newRoute = writeProjectFile(
      'src/app/api/qbo/callback/route.ts',
      `export function GET() { return new Response('ok') }\n`
    )

    const result = await mapper.processChanges([newRoute])
    expect(result.routes).toEqual(['/api/qbo/callback'])
  })

  test('a NEW non-route file with no importers affects nothing (empty routes, broadcast still true)', async () => {
    const mapper = await buildMapper()
    const orphan = writeProjectFile('src/lib/brand-new-helper.ts', `export const x = 1\n`)

    const result = await mapper.processChanges([orphan])
    expect(result.routes).toEqual([])
    expect(result.routes).not.toContain('*')
    // Still broadcast: clients need fresh "this change affects nothing" knowledge
    expect(result.broadcast).toBe(true)
  })

  test('DELETING a file maps to its former importers\' routes, not "*"', async () => {
    const mapper = await buildMapper()
    const shared = normalizePath(join(projectDir, 'src/lib/shared.ts'))
    rmSync(shared)

    const result = await mapper.processChanges([shared])
    expect(result.routes).toEqual(['/alpha'])
    expect(result.routes).not.toContain('*')
  })

  test('editing a CSS file imported by one page maps to that page only, not "*"', async () => {
    const mapper = await buildMapper()
    const css = writeProjectFile('src/app/alpha/alpha.css', `.alpha { color: red }\n`)

    const result = await mapper.processChanges([css])
    expect(result.routes).toEqual(['/alpha'])
    expect(result.routes).not.toContain('*')
  })

  test('an mtime-only bump with identical content is skipped entirely (codegen utimesSync storm)', async () => {
    const mapper = await buildMapper()
    const shared = join(projectDir, 'src/lib/shared.ts')
    const now = new Date()
    utimesSync(shared, now, now)

    const result = await mapper.processChanges([normalizePath(shared)])
    expect(result.broadcast).toBe(false)
    expect(result.skipped).toContain(normalizePath(shared))
  })

  test('a genuinely unknown file (never scanned, outside graph) still escalates to "*"', async () => {
    const mapper = await buildMapper()
    // A path that was never part of the scan and does not exist on disk —
    // the graph knows nothing about it, so conservative fallback is correct.
    const unknown = normalizePath(join(projectDir, 'src/never-scanned.unknowable.ts'))

    const result = await mapper.processChanges([unknown])
    expect(result.routes).toEqual(['*'])
    expect(result.untraced).toContain(unknown)
  })

  test('the "*" collapse threshold counts PAGE routes only, not API routes', async () => {
    // Build a project where a shared lib is imported by many API routes but
    // only 1 of 4 pages: the old comparison (affected.size >= pages * 0.75)
    // counted API route IDs in `affected.size` and tripped '*'.
    rmSync(projectDir, { recursive: true, force: true })
    projectDir = normalizePath(mkdtempSync(join(tmpdir(), 'smart-hmr-sem2-')))
    writeFileSync(join(projectDir, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { paths: { '@/*': ['./src/*'] } },
    }))
    writeProjectFile('src/app/layout.tsx', `export default function L({children}) { return children }\n`)
    for (const page of ['one', 'two', 'three', 'four']) {
      writeProjectFile(`src/app/${page}/page.tsx`, `export default function P() { return null }\n`)
    }
    // 6 API routes all importing the shared lib + exactly one page importing it
    for (let i = 0; i < 6; i++) {
      writeProjectFile(
        `src/app/api/a${i}/route.ts`,
        `import '@/lib/hot'\nexport function GET() { return new Response('ok') }\n`
      )
    }
    writeProjectFile('src/app/one/client.tsx', `import '@/lib/hot'\nexport const C = 1\n`)
    writeProjectFile('src/lib/hot.ts', `export const hot = 1\n`)

    const mapper = await buildMapper()
    const hot = writeProjectFile('src/lib/hot.ts', `export const hot = 2\n`)

    const result = await mapper.processChanges([hot])
    // 7 affected route IDs total but only 1 of 4 pages → must NOT collapse to '*'
    expect(result.routes).not.toContain('*')
    expect(result.routes).toContain('/one')
  })
})
