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
  test('parses static, re-export, bare, and dynamic imports (works today)', async () => {
    const scanned = await scanSnippet([
      `import x from './a'`,
      `import { y } from '@/lib/b'`,
      `import '@/lib/side-effect'`,
      `export * from './barrel'`,
      `export { z } from './named'`,
      `const m = import('./dynamic')`,
    ].join('\n'))
    const specifiers = scanned!.imports.map(i => i.specifier).sort()
    expect(specifiers).toEqual([
      './a', './barrel', './dynamic', './named', '@/lib/b', '@/lib/side-effect',
    ].sort())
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
