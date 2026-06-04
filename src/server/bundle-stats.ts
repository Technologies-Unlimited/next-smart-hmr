/**
 * bundle-stats.ts — surface Next 16's per-route "First Load JS" table in
 * webpack mode.
 *
 * Why this exists (the hack):
 * Next 16 moved per-route bundle sizes OUT of `printTreeView` and INTO a new
 * `writeRouteBundleStats` (next/dist/build/route-bundle-stats.js), then gated
 * that call to Turbopack only:
 *
 *   // next/dist/build/index.js
 *   await printTreeView(pageKeys, pageInfos, { ... })           // sizes removed
 *   if (bundler === Bundler.Turbopack) {                        // <-- the gate
 *     await writeRouteBundleStats(pageKeys, buildManifest, distDir, dir)
 *   }
 *
 * That function reads each route's client JS from the RSC client-reference
 * manifest's `entryJSFiles` field — which ONLY exists in Turbopack output. In
 * webpack output the same manifest has `clientModules` instead. So:
 *   - webpack builds print a route tree with NO sizes, and
 *   - even unlocking the gate would yield empty app-route stats.
 *
 * A symlinked workspace dep (e.g. goobs-frontend) forces webpack via
 * next-smart-runner, so ThothOS never sees sizes. This module reconstructs the
 * exact same "First Load JS" number from the artifacts webpack DOES write:
 *
 *   build-manifest.json        -> rootMainFiles  (shared JS every route loads)
 *   app-path-routes-manifest   -> "<appPath>/page" -> route
 *   server/app/<appPath>_client-reference-manifest.js
 *                              -> clientModules[*].chunks  (the route's client JS)
 *
 *   FirstLoadJS(route) = Σ size( unique .js in
 *       ( non-async clientModules chunks  ∪  rootMainFiles ) )
 *
 * Chunk paths inside the RSC manifest are URL-encoded (`%5B` for `[`); on disk
 * they are literal, so each is `decodeURIComponent`'d before `statSync`. Sizes
 * are uncompressed bytes and async/lazy chunks are excluded — matching Next's
 * own `firstLoadUncompressedJsBytes` metric.
 *
 * distDir is resolved exactly as Next would (loadEnvConfig + loadConfig, so a
 * `.env`-driven `distDir` like `.next-test` is honored), with an on-disk probe
 * fallback.
 */
import { createRequire } from 'node:module'
import { existsSync, readFileSync, statSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

type ProjectRequire = ReturnType<typeof createRequire>

interface BuildManifest {
  rootMainFiles?: string[]
  pages?: Record<string, string[]>
}

interface ClientModule {
  chunks?: unknown[]
  async?: boolean
}

interface RscManifestEntry {
  clientModules?: Record<string, ClientModule>
}

interface RouteBundleRow {
  route: string
  firstLoadUncompressedJsBytes: number
  chunkCount: number
}

/** Keep only the `.js` file paths from a clientModule `chunks` array (it
 * interleaves chunk ids and file paths). */
function jsChunkPaths(chunks: unknown[] | undefined): string[] {
  if (!Array.isArray(chunks)) return []
  const out: string[] = []
  for (const chunk of chunks) {
    if (typeof chunk === 'string' && chunk.endsWith('.js')) out.push(chunk)
  }
  return out
}

/** Sum on-disk sizes of chunk files (decoding URL-encoded route segments). */
function sumChunkSizes(
  distDir: string,
  files: Iterable<string>,
  cache: Map<string, number>
): number {
  let total = 0
  for (const file of files) {
    const decoded = decodeURIComponent(file)
    let size = cache.get(decoded)
    if (size === undefined) {
      try {
        size = statSync(join(distDir, decoded)).size
      } catch {
        size = 0
      }
      cache.set(decoded, size)
    }
    total += size
  }
  return total
}

/** require() a `_client-reference-manifest.js` (it sets globalThis.__RSC_MANIFEST)
 * with a save/restore, and return the entry for `appPath`. */
function loadRscEntry(
  projectRequire: ProjectRequire,
  manifestFile: string,
  appPath: string
): RscManifestEntry | undefined {
  try {
    const globals = globalThis as { __RSC_MANIFEST?: Record<string, RscManifestEntry> }
    const previous = globals.__RSC_MANIFEST
    globals.__RSC_MANIFEST = undefined
    projectRequire(manifestFile)
    const manifest = globals.__RSC_MANIFEST
    globals.__RSC_MANIFEST = previous
    return manifest?.[appPath]
  } catch {
    return undefined
  }
}

/** App-router routes: one row per `<appPath>/page`. */
function collectAppRoutes(
  distDir: string,
  projectRequire: ProjectRequire,
  rootMainJs: string[],
  cache: Map<string, number>
): RouteBundleRow[] {
  const routesManifestPath = join(distDir, 'app-path-routes-manifest.json')
  if (!existsSync(routesManifestPath)) return []

  let routesManifest: Record<string, string>
  try {
    routesManifest = JSON.parse(readFileSync(routesManifestPath, 'utf8')) as Record<string, string>
  } catch {
    return []
  }

  const rows: RouteBundleRow[] = []
  for (const [appPath, route] of Object.entries(routesManifest)) {
    if (!appPath.endsWith('/page')) continue
    const manifestFile = join(distDir, 'server', 'app', `${appPath}_client-reference-manifest.js`)
    if (!existsSync(manifestFile)) continue

    const entry = loadRscEntry(projectRequire, manifestFile, appPath)
    if (!entry) continue

    const firstLoad = new Set<string>(rootMainJs)
    for (const clientModule of Object.values(entry.clientModules ?? {})) {
      if (clientModule?.async === true) continue
      for (const chunk of jsChunkPaths(clientModule?.chunks)) firstLoad.add(chunk)
    }

    rows.push({
      route,
      firstLoadUncompressedJsBytes: sumChunkSizes(distDir, firstLoad, cache),
      chunkCount: firstLoad.size,
    })
  }
  return rows
}

/** Pages-router pages (most app-router projects only carry `/_app`). */
function collectPagesRoutes(
  distDir: string,
  buildManifest: BuildManifest,
  rootMainJs: string[],
  cache: Map<string, number>
): RouteBundleRow[] {
  const pages = buildManifest.pages ?? {}
  const sharedJs = (pages['/_app'] ?? []).filter(f => f.endsWith('.js'))
  const rows: RouteBundleRow[] = []
  for (const [page, files] of Object.entries(pages)) {
    if (page === '/_app' || page === '/_document' || page === '/_error') continue
    const firstLoad = new Set<string>([
      ...files.filter(f => f.endsWith('.js')),
      ...sharedJs,
      ...rootMainJs,
    ])
    rows.push({
      route: page,
      firstLoadUncompressedJsBytes: sumChunkSizes(distDir, firstLoad, cache),
      chunkCount: firstLoad.size,
    })
  }
  return rows
}

/** Resolve distDir the way Next does (honoring a `.env`-driven distDir), with a
 * fallback probe of the usual locations. */
async function resolveDistDir(projectDir: string, override?: string): Promise<string> {
  if (override) return resolve(projectDir, override)
  try {
    const projectRequire = createRequire(join(projectDir, 'package.json'))
    const env = projectRequire('@next/env') as {
      loadEnvConfig: (dir: string, dev: boolean) => unknown
    }
    env.loadEnvConfig(projectDir, false)
    const loadConfig = (projectRequire('next/dist/server/config') as { default: (...a: unknown[]) => Promise<{ distDir?: string }> }).default
    const { PHASE_PRODUCTION_BUILD } = projectRequire('next/dist/shared/lib/constants') as {
      PHASE_PRODUCTION_BUILD: string
    }
    const config = await loadConfig(PHASE_PRODUCTION_BUILD, projectDir, { silent: true })
    if (config?.distDir) return resolve(projectDir, config.distDir)
  } catch {
    // fall through to the probe
  }
  for (const candidate of ['.next', '.next-test']) {
    if (existsSync(join(projectDir, candidate, 'build-manifest.json'))) {
      return resolve(projectDir, candidate)
    }
  }
  return resolve(projectDir, '.next')
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const kb = bytes / 1024
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(2) : kb < 100 ? kb.toFixed(1) : Math.round(kb)} kB`
  return `${(kb / 1024).toFixed(2)} MB`
}

function median(sortedDesc: number[]): number {
  if (sortedDesc.length === 0) return 0
  const mid = Math.floor(sortedDesc.length / 2)
  return sortedDesc.length % 2 === 0
    ? Math.round((sortedDesc[mid - 1]! + sortedDesc[mid]!) / 2)
    : sortedDesc[mid]!
}

/**
 * Compute and print the per-route First Load JS table for a finished build.
 * Also mirrors Next's `<distDir>/diagnostics/route-bundle-stats.json` so other
 * tooling can read the same data.
 */
export async function printBundleStats(projectDir: string, distOverride?: string): Promise<void> {
  const distDir = await resolveDistDir(projectDir, distOverride)
  const buildManifestPath = join(distDir, 'build-manifest.json')
  if (!existsSync(buildManifestPath)) {
    console.error(
      `[smart-hmr] No build-manifest.json under ${distDir} — run a production build first.`
    )
    return
  }

  let buildManifest: BuildManifest
  try {
    buildManifest = JSON.parse(readFileSync(buildManifestPath, 'utf8')) as BuildManifest
  } catch (err) {
    console.error(`[smart-hmr] Could not parse build-manifest.json: ${(err as Error).message}`)
    return
  }

  const rootMainJs = (buildManifest.rootMainFiles ?? []).filter(f => f.endsWith('.js'))
  const cache = new Map<string, number>()
  const projectRequire = createRequire(join(projectDir, 'package.json'))

  const rows = [
    ...collectAppRoutes(distDir, projectRequire, rootMainJs, cache),
    ...collectPagesRoutes(distDir, buildManifest, rootMainJs, cache),
  ].sort((a, b) => b.firstLoadUncompressedJsBytes - a.firstLoadUncompressedJsBytes)

  if (rows.length === 0) {
    console.log('[smart-hmr] No routes found to report bundle sizes for.')
    return
  }

  const sharedBytes = sumChunkSizes(distDir, rootMainJs, cache)
  const sizes = rows.map(r => r.firstLoadUncompressedJsBytes)
  const routeWidth = Math.min(72, Math.max('Route'.length, ...rows.map(r => r.route.length)))
  const sizeWidth = Math.max(
    'First Load JS'.length,
    ...rows.map(r => formatBytes(r.firstLoadUncompressedJsBytes).length)
  )

  const pad = (text: string, width: number) => text.padEnd(width)
  const padLeft = (text: string, width: number) => text.padStart(width)

  console.log('')
  console.log('Route First Load JS (uncompressed, reconstructed from webpack output)')
  console.log('')
  console.log(`  ${pad('Route', routeWidth)}   ${padLeft('First Load JS', sizeWidth)}`)
  console.log(`  ${'-'.repeat(routeWidth)}   ${'-'.repeat(sizeWidth)}`)
  for (const row of rows) {
    const route = row.route.length > routeWidth ? `…${row.route.slice(-(routeWidth - 1))}` : row.route
    console.log(
      `  ${pad(route, routeWidth)}   ${padLeft(formatBytes(row.firstLoadUncompressedJsBytes), sizeWidth)}`
    )
  }
  console.log(`  ${'-'.repeat(routeWidth)}   ${'-'.repeat(sizeWidth)}`)
  console.log(
    `  ${pad('+ Shared baseline (in every route above)', routeWidth)}   ${padLeft(formatBytes(sharedBytes), sizeWidth)}`
  )
  console.log('')
  console.log(
    `  ${rows.length} routes · min ${formatBytes(sizes[sizes.length - 1]!)} · median ${formatBytes(median(sizes))} · max ${formatBytes(sizes[0]!)}`
  )

  // Mirror Next's diagnostics artifact for downstream tooling.
  try {
    const diagnosticsDir = join(distDir, 'diagnostics')
    mkdirSync(diagnosticsDir, { recursive: true })
    writeFileSync(
      join(diagnosticsDir, 'route-bundle-stats.json'),
      JSON.stringify(
        rows.map(r => ({
          route: r.route,
          firstLoadUncompressedJsBytes: r.firstLoadUncompressedJsBytes,
        })),
        null,
        2
      )
    )
    console.log(`  Wrote ${join(distDir, 'diagnostics', 'route-bundle-stats.json')}`)
  } catch {
    // best-effort; never fail the build on the mirror write
  }
  console.log('')
}
