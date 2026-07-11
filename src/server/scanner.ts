import { Glob } from 'bun'
import { stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { ParsedImport, ScannedFile } from '../shared/types.js'
import { normalizePath } from './resolver.js'

// Matches from-imports (clause cannot contain quotes, so [^'"]*? can span
// multiline braces WITHOUT swallowing a preceding bare import's specifier —
// the old single regex with an optional from-group consumed across lines
// until the next 'from', dropping bare imports like `import './globals.css'`
// whenever a later from-import existed; audit 2026-07-11 D4):
//   import X from './client'
//   import { A,\n B } from '@/lib/auth'
//   import type { X } from '@/x'
const FROM_IMPORT_RE =
  /(?:^|\n)\s*import\s+(?:type\s+)?[^'"]*?\bfrom\s+['"]([^'"]+)['"]/gm

// Matches bare side-effect imports:
//   import '@/lib/initialize-tracking'
//   import './globals.css'
const BARE_IMPORT_RE = /(?:^|\n)\s*import\s+(?:type\s+)?['"]([^'"]+)['"]/gm

// Matches re-exports (incl. `export * as ns from` — audit 2026-07-11 D15):
//   export * from '@/hooks/administration/...'
//   export * as helpers from './helpers'
//   export { X } from '...'
const REEXPORT_RE =
  /(?:^|\n)\s*export\s+(?:\*(?:\s+as\s+\w+)?|{[^}]*})\s+from\s+['"]([^'"]+)['"]/gm

// Matches dynamic imports:
//   import('./client')
//   import("@/lib/auth")
const DYNAMIC_IMPORT_RE = /import\(\s*['"]([^'"]+)['"]\s*\)/g

// Matches type-only imports specifically (to tag them)
const TYPE_IMPORT_RE =
  /(?:^|\n)\s*import\s+type\s+(?:[^'"]*?\bfrom\s+)?['"]([^'"]+)['"]/gm

// Directive detection: 'use client' or 'use server'
const DIRECTIVE_RE = /^['"]use (client|server)['"]/

// Matches CSS @import statements:
//   @import './base.css';
//   @import url('./base.css');
const CSS_IMPORT_RE = /@import\s+(?:url\(\s*)?['"]([^'"]+)['"]/g

/** Stable content hash used to detect mtime-only bumps (e.g. codegen utimesSync). */
export function hashContent(content: string): string {
  return Bun.hash(content).toString(36)
}

function isCssPath(filePath: string): boolean {
  return filePath.endsWith('.css')
}

/** Parses @import specifiers from a CSS source file. */
function parseCssImports(source: string): ParsedImport[] {
  const imports: ParsedImport[] = []
  const seen = new Set<string>()
  CSS_IMPORT_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = CSS_IMPORT_RE.exec(source)) !== null) {
    const specifier = match[1]
    if (!seen.has(specifier)) {
      seen.add(specifier)
      imports.push({ specifier, isDynamic: false, isTypeOnly: false })
    }
  }
  return imports
}

/**
 * Parses all import specifiers from a TypeScript/JavaScript source file.
 */
function parseImports(source: string): {
  imports: ParsedImport[]
  boundary: 'server' | 'client' | null
} {
  const imports: ParsedImport[] = []
  const seenSpecifiers = new Set<string>()

  // Detect boundary directive from first meaningful line
  let boundary: 'server' | 'client' | null = null
  const lines = source.split('\n')
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('//') || trimmed.startsWith('/*')) continue
    const match = DIRECTIVE_RE.exec(trimmed)
    if (match) {
      boundary = match[1] as 'server' | 'client'
    }
    break
  }

  // Collect type-only imports into a set for tagging
  const typeOnlySpecifiers = new Set<string>()
  let typeMatch: RegExpExecArray | null
  TYPE_IMPORT_RE.lastIndex = 0
  while ((typeMatch = TYPE_IMPORT_RE.exec(source)) !== null) {
    typeOnlySpecifiers.add(typeMatch[1])
  }

  // Parse static imports (from-imports and bare side-effect imports)
  let match: RegExpExecArray | null
  for (const staticRe of [FROM_IMPORT_RE, BARE_IMPORT_RE]) {
    staticRe.lastIndex = 0
    while ((match = staticRe.exec(source)) !== null) {
      const specifier = match[1]
      if (!seenSpecifiers.has(specifier)) {
        seenSpecifiers.add(specifier)
        imports.push({
          specifier,
          isDynamic: false,
          isTypeOnly: typeOnlySpecifiers.has(specifier),
        })
      }
    }
  }

  // Parse re-exports
  REEXPORT_RE.lastIndex = 0
  while ((match = REEXPORT_RE.exec(source)) !== null) {
    const specifier = match[1]
    if (!seenSpecifiers.has(specifier)) {
      seenSpecifiers.add(specifier)
      imports.push({
        specifier,
        isDynamic: false,
        isTypeOnly: false,
      })
    }
  }

  // Parse dynamic imports
  DYNAMIC_IMPORT_RE.lastIndex = 0
  while ((match = DYNAMIC_IMPORT_RE.exec(source)) !== null) {
    const specifier = match[1]
    if (!seenSpecifiers.has(specifier)) {
      seenSpecifiers.add(specifier)
      imports.push({
        specifier,
        isDynamic: true,
        isTypeOnly: false,
      })
    }
  }

  return { imports, boundary }
}

/**
 * Returns true if the specifier looks like a project-local import
 * (relative path or path alias), not an external npm package.
 */
function isLocalImport(specifier: string): boolean {
  if (specifier.startsWith('./') || specifier.startsWith('../')) return true
  if (specifier.startsWith('@/')) return true
  // Could be a custom alias like '~/' — we handle this via the aliases map
  return false
}

/**
 * Scans all TypeScript/JavaScript files in the given directories,
 * reads their content, and parses their imports.
 */
export async function scanFiles(
  rootDir: string,
  includePatterns: string[],
  excludePatterns: string[]
): Promise<Map<string, ScannedFile>> {
  const files = new Map<string, ScannedFile>()
  const filePaths: string[] = []

  // Discover files (css included so stylesheet edits trace to their importers
  // instead of falling out of the graph)
  for (const pattern of includePatterns) {
    const fullPattern = pattern.endsWith('/**')
      ? `${pattern}/*.{ts,tsx,js,jsx,css}`
      : `${pattern}.{ts,tsx,js,jsx,css}`
    const glob = new Glob(fullPattern)
    for await (const path of glob.scan({ cwd: rootDir, absolute: true })) {
      // Check exclusions
      const relativePath = path.slice(rootDir.length + 1).replace(/\\/g, '/')
      const excluded = excludePatterns.some(ex => {
        if (ex.includes('*')) {
          const regexStr = ex
            .replace(/\./g, '\\.')
            .replace(/\*\*/g, '<<GLOB>>')
            .replace(/\*/g, '[^/]*')
            .replace(/<<GLOB>>/g, '.*')
          return new RegExp(`^${regexStr}$`).test(relativePath)
        }
        return relativePath.includes(ex)
      })
      if (!excluded) {
        filePaths.push(path)
      }
    }
  }

  // Read all files in parallel
  const entries = await Promise.all(
    filePaths.map(async (filePath) => {
      const normalizedPath = normalizePath(filePath)
      const file = Bun.file(normalizedPath)
      const [content, fileStat] = await Promise.all([
        file.text(),
        stat(normalizedPath),
      ])
      const { imports: rawImports, boundary } = isCssPath(normalizedPath)
        ? { imports: parseCssImports(content), boundary: null }
        : parseImports(content)

      // Filter to only local imports
      const localImports = rawImports.filter(imp => isLocalImport(imp.specifier))

      const scanned: ScannedFile = {
        filePath: normalizedPath,
        imports: localImports,
        boundary,
        mtimeMs: fileStat.mtimeMs,
        contentHash: hashContent(content),
      }
      return [normalizedPath, scanned] as const
    })
  )

  for (const [path, scanned] of entries) {
    files.set(path, scanned)
  }

  return files
}

/**
 * Re-scans a single file and returns its updated ScannedFile entry.
 */
export async function rescanFile(filePath: string): Promise<ScannedFile | null> {
  const normalizedPath = normalizePath(filePath)
  try {
    const file = Bun.file(normalizedPath)
    const [content, fileStat] = await Promise.all([
      file.text(),
      stat(normalizedPath),
    ])
    const { imports: rawImports, boundary } = isCssPath(normalizedPath)
      ? { imports: parseCssImports(content), boundary: null }
      : parseImports(content)
    const localImports = rawImports.filter(imp => isLocalImport(imp.specifier))

    return {
      filePath: normalizedPath,
      imports: localImports,
      boundary,
      mtimeMs: fileStat.mtimeMs,
      contentHash: hashContent(content),
    }
  } catch {
    return null
  }
}

/**
 * Returns the set of all discovered file paths (for fast existence checks in the resolver).
 */
export function getFilePathSet(files: Map<string, ScannedFile>): Set<string> {
  return new Set(files.keys())
}
