import { describe, test, expect } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rescanFile } from '../src/server/scanner'
import { normalizePath } from '../src/server/resolver'

/**
 * Import-parser coverage pins (audit 2026-07-11). The scanner is regex-based;
 * these tests document exactly which syntax it sees. A missed import form is
 * a missed edge — and a missed edge is a silently stale tab, so every gap
 * here is pinned (failing) or documented (passing with a comment).
 */

function scanSnippet(source: string): Promise<ReturnType<typeof rescanFile>> {
  const dir = mkdtempSync(join(tmpdir(), 'scanner-parse-'))
  const file = join(dir, 'snippet.ts')
  writeFileSync(file, source)
  const result = rescanFile(normalizePath(file))
  return result.finally(() => rmSync(dir, { recursive: true, force: true }))
}

describe('scanner import forms', () => {
  test('parses from-imports, re-exports, and dynamic imports (works today)', async () => {
    const scanned = await scanSnippet([
      `import x from './a'`,
      `import { y } from '@/lib/b'`,
      `export * from './barrel'`,
      `export { z } from './named'`,
      `const m = import('./dynamic')`,
    ].join('\n'))
    const specifiers = scanned!.imports.map(i => i.specifier).sort()
    expect(specifiers).toEqual([
      './a', './barrel', './dynamic', './named', '@/lib/b',
    ].sort())
  })

  test('a bare side-effect import parses when no later from-import follows (works today)', async () => {
    const scanned = await scanSnippet([
      `import x from './a'`,
      `import '@/lib/side-effect'`,
      `export const c = 1`,
    ].join('\n'))
    expect(scanned!.imports.map(i => i.specifier)).toContain('@/lib/side-effect')
  })

  test.failing('a bare side-effect import must survive a LATER from-import (confirmed parser bug, audit 2026-07-11)', async () => {
    // STATIC_IMPORT_RE's optional from-group is lazy-multiline: for a bare
    // import it consumes ACROSS LINES until the next 'from', swallowing the
    // bare specifier (and merging the following import into one match).
    const scanned = await scanSnippet([
      `import '@/lib/side-effect'`,
      `import { y } from '@/lib/b'`,
    ].join('\n'))
    const specifiers = scanned!.imports.map(i => i.specifier)
    expect(specifiers).toContain('@/lib/side-effect')
    expect(specifiers).toContain('@/lib/b')
  })

  test.failing('the canonical Next layout shape must keep its global-css edge (confirmed: css edge DROPPED → stale styling everywhere)', async () => {
    // import './globals.css' first, then from-imports — the exact shape of
    // virtually every Next root layout. Confirmed captured: ONLY
    // './providers'; the css specifier is swallowed. Every edit to the
    // global stylesheet then maps to [] → suppressed in every tab → stale
    // styling, defeating v1.2.0's css-tracing fix for the most common case.
    const scanned = await scanSnippet([
      `import './globals.css'`,
      `import { Inter } from 'next/font/google'`,
      `import Providers from './providers'`,
      `export default function L({children}) { return children }`,
    ].join('\n'))
    const specifiers = scanned!.imports.map(i => i.specifier)
    expect(specifiers).toContain('./globals.css')
    expect(specifiers).toContain('./providers')
  })

  test.failing('parses "export * as ns from" (missed edge → stale)', async () => {
    const scanned = await scanSnippet(`export * as helpers from './helpers'\n`)
    expect(scanned!.imports.map(i => i.specifier)).toContain('./helpers')
  })

  test('multiline imports are captured (works today)', async () => {
    const scanned = await scanSnippet(`import {\n  a,\n  b,\n} from '@/lib/multi'\n`)
    expect(scanned!.imports.map(i => i.specifier)).toContain('@/lib/multi')
  })

  test('template-literal dynamic imports are (documented) invisible — cannot be statically traced', async () => {
    // import(\`./x/\${y}\`) has no static specifier; the file relies on other
    // importers or a routeOverrides entry. Documented limitation, not a bug.
    const scanned = await scanSnippet('const m = import(`./x/${"y"}`)\n')
    expect(scanned!.imports.length).toBe(0)
  })
})
