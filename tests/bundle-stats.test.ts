import { describe, test, expect, afterEach } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import {
  printBundleStats,
  detectSizeCollapse,
  COLLAPSE_ROUTE_THRESHOLD,
} from '../src/server/bundle-stats'

/**
 * bundle-stats reconstruction tests.
 *
 * The planted defect these pin (T14, 2026-08-14): the webpack-era code
 * statSync'd Turbopack clientModules chunk paths VERBATIM — they carry the
 * public `/_next/` prefix, which does not exist under distDir, so every
 * per-route chunk resolved to size 0 and ALL routes reported exactly the
 * rootMainFiles sum: a uniform, variance-free, fabricated table (all 143
 * ThothOS routes "measuring" 440,452 bytes while true First Load JS was
 * 2–3.9 MB). The fix: strip `/_next/` before joining with distDir, prefer
 * Turbopack's `entryJSFiles` (the exact input Next's own
 * writeRouteBundleStats unions), and red-flag any residual collapse.
 */

interface RouteFixture {
  /** e.g. '/alpha/page' */
  appPath: string
  /** e.g. '/alpha' */
  route: string
  /** The RSC client-reference-manifest entry for this appPath. */
  entry: Record<string, unknown>
}

interface DistFixture {
  rootMainFiles: string[]
  /** distDir-relative path -> file size in bytes (written as ASCII). */
  chunkFiles: Record<string, number>
  routes: RouteFixture[]
}

const fixtureDirs: string[] = []

afterEach(() => {
  for (const dir of fixtureDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // best-effort cleanup
    }
  }
})

/** Build a minimal on-disk Next build-output fixture and return projectDir. */
function writeFixtureProject(fixture: DistFixture): string {
  const projectDir = mkdtempSync(join(tmpdir(), 'smart-hmr-bundle-stats-'))
  fixtureDirs.push(projectDir)
  const distDir = join(projectDir, '.next')
  mkdirSync(distDir, { recursive: true })

  writeFileSync(
    join(projectDir, 'package.json'),
    JSON.stringify({ name: 'bundle-stats-fixture', private: true })
  )
  writeFileSync(
    join(distDir, 'build-manifest.json'),
    JSON.stringify({ rootMainFiles: fixture.rootMainFiles, pages: { '/_app': [] } })
  )

  const routesManifest: Record<string, string> = {}
  for (const routeFixture of fixture.routes) {
    routesManifest[routeFixture.appPath] = routeFixture.route
  }
  writeFileSync(join(distDir, 'app-path-routes-manifest.json'), JSON.stringify(routesManifest))

  for (const [relPath, bytes] of Object.entries(fixture.chunkFiles)) {
    const filePath = join(distDir, relPath)
    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(filePath, 'x'.repeat(bytes))
  }

  for (const routeFixture of fixture.routes) {
    const manifestFile = join(
      distDir,
      'server',
      'app',
      `${routeFixture.appPath}_client-reference-manifest.js`
    )
    mkdirSync(dirname(manifestFile), { recursive: true })
    writeFileSync(
      manifestFile,
      `globalThis.__RSC_MANIFEST = Object.assign(globalThis.__RSC_MANIFEST || {}, ` +
        `${JSON.stringify({ [routeFixture.appPath]: routeFixture.entry })});\n`
    )
  }

  return projectDir
}

interface MirroredStats {
  warning?: string
  routes: Array<{ route: string; firstLoadUncompressedJsBytes: number; firstLoadJs: number }>
}

async function runAndReadMirror(projectDir: string): Promise<MirroredStats> {
  await printBundleStats(projectDir, '.next')
  const mirrorPath = join(projectDir, '.next', 'diagnostics', 'route-bundle-stats.json')
  return JSON.parse(readFileSync(mirrorPath, 'utf8')) as MirroredStats
}

describe('Turbopack clientModules fallback (/_next/-prefixed chunk paths)', () => {
  // PLANTED DEFECT: under the old code both routes below "measured" exactly
  // the 3000-byte rootMain sum (uniform rows, zero variance) because
  // '/_next/static/chunks/…' never resolved under distDir.
  test('does NOT collapse to the rootMain sum — per-route variance survives', async () => {
    const projectDir = writeFixtureProject({
      rootMainFiles: ['static/chunks/root-a.js', 'static/chunks/root-b.js'],
      chunkFiles: {
        'static/chunks/root-a.js': 1000,
        'static/chunks/root-b.js': 2000,
        'static/chunks/alpha-1.js': 5000,
        'static/chunks/beta-1.js': 700,
      },
      routes: [
        {
          appPath: '/alpha/page',
          route: '/alpha',
          entry: {
            clientModules: {
              mod1: { chunks: ['/_next/static/chunks/alpha-1.js'], async: false },
            },
          },
        },
        {
          appPath: '/beta/page',
          route: '/beta',
          entry: {
            clientModules: {
              mod1: { chunks: ['/_next/static/chunks/beta-1.js'], async: false },
            },
          },
        },
      ],
    })

    const stats = await runAndReadMirror(projectDir)
    const bySize = new Map(stats.routes.map(r => [r.route, r.firstLoadUncompressedJsBytes]))

    // rootMain (3000) + the route's own chunk — NOT the bare 3000 baseline.
    expect(bySize.get('/alpha')).toBe(8000)
    expect(bySize.get('/beta')).toBe(3700)
    // The defect signature was uniform rows; the fix must show variance.
    expect(new Set(stats.routes.map(r => r.firstLoadUncompressedJsBytes)).size).toBeGreaterThan(1)
    // Honest measurement carries no collapse warning.
    expect(stats.warning).toBeUndefined()
    // Both field spellings are present for downstream readers.
    expect(stats.routes[0]!.firstLoadJs).toBe(stats.routes[0]!.firstLoadUncompressedJsBytes)
  })

  test('basePath and assetPrefix spellings still resolve (segment-anchored strip)', async () => {
    // Under `basePath` public chunk paths are `/base/_next/static/...`; under
    // `assetPrefix` they can be full CDN URLs. A startsWith('/_next/') strip
    // misses both and silently re-enters the zero-size collapse mode.
    const projectDir = writeFixtureProject({
      rootMainFiles: ['static/chunks/root-a.js'],
      chunkFiles: {
        'static/chunks/root-a.js': 1000,
        'static/chunks/base-1.js': 300,
        'static/chunks/cdn-1.js': 70,
      },
      routes: [
        {
          appPath: '/prefixed/page',
          route: '/prefixed',
          entry: {
            clientModules: {
              mod1: { chunks: ['/base/_next/static/chunks/base-1.js'], async: false },
              mod2: {
                chunks: ['https://cdn.example.com/_next/static/chunks/cdn-1.js'],
                async: false,
              },
            },
          },
        },
      ],
    })

    const stats = await runAndReadMirror(projectDir)
    expect(stats.routes).toHaveLength(1)
    // rootMain 1000 + base-1 300 + cdn-1 70 — neither prefixed chunk stats to 0.
    expect(stats.routes[0]!.firstLoadUncompressedJsBytes).toBe(1370)
  })

  test('the same chunk under /_next/ and bare spelling is counted once', async () => {
    const projectDir = writeFixtureProject({
      rootMainFiles: ['static/chunks/root-a.js'],
      chunkFiles: { 'static/chunks/root-a.js': 1000 },
      routes: [
        {
          appPath: '/dedupe/page',
          route: '/dedupe',
          entry: {
            clientModules: {
              // Same file as rootMainFiles, spelled with the public prefix —
              // normalization must happen BEFORE the union, or it double-counts.
              mod1: { chunks: ['/_next/static/chunks/root-a.js'], async: false },
            },
          },
        },
      ],
    })

    const stats = await runAndReadMirror(projectDir)
    expect(stats.routes).toHaveLength(1)
    expect(stats.routes[0]!.firstLoadUncompressedJsBytes).toBe(1000)
  })
})

describe('Turbopack entryJSFiles (the native writeRouteBundleStats input)', () => {
  test('prefers entryJSFiles and unions across ALL segments', async () => {
    const projectDir = writeFixtureProject({
      rootMainFiles: ['static/chunks/root-a.js', 'static/chunks/root-b.js'],
      chunkFiles: {
        'static/chunks/root-a.js': 1000,
        'static/chunks/root-b.js': 2000,
        'static/chunks/layout-1.js': 400,
        'static/chunks/gamma-1.js': 600,
        // Decoy: if the code wrongly used clientModules despite entryJSFiles
        // being present, the total would include these 9999 bytes.
        'static/chunks/decoy.js': 9999,
      },
      routes: [
        {
          appPath: '/gamma/page',
          route: '/gamma',
          entry: {
            entryJSFiles: {
              '[project]/src/app/layout': ['static/chunks/layout-1.js'],
              '[project]/src/app/gamma/page': [
                'static/chunks/gamma-1.js',
                // Already in rootMainFiles — union must not double-count.
                'static/chunks/root-a.js',
              ],
            },
            clientModules: {
              mod1: { chunks: ['/_next/static/chunks/decoy.js'], async: false },
            },
          },
        },
      ],
    })

    const stats = await runAndReadMirror(projectDir)
    expect(stats.routes).toHaveLength(1)
    // rootMain 3000 + layout 400 + gamma 600 (root-a deduped, decoy ignored).
    expect(stats.routes[0]!.firstLoadUncompressedJsBytes).toBe(4000)
    expect(stats.warning).toBeUndefined()
  })

  test('empty entryJSFiles falls back to clientModules', async () => {
    const projectDir = writeFixtureProject({
      rootMainFiles: ['static/chunks/root-a.js'],
      chunkFiles: {
        'static/chunks/root-a.js': 1000,
        'static/chunks/delta-1.js': 250,
      },
      routes: [
        {
          appPath: '/delta/page',
          route: '/delta',
          entry: {
            entryJSFiles: {},
            clientModules: {
              mod1: { chunks: ['/_next/static/chunks/delta-1.js'], async: false },
            },
          },
        },
      ],
    })

    const stats = await runAndReadMirror(projectDir)
    expect(stats.routes[0]!.firstLoadUncompressedJsBytes).toBe(1250)
  })
})

describe('variance red-flag (measurement collapse)', () => {
  test(`${COLLAPSE_ROUTE_THRESHOLD}+ identical rows write a warning into the mirrored JSON`, async () => {
    // Every route's only chunk is missing on disk -> size 0 -> every row
    // degenerates to the 1000-byte rootMain baseline. The instrument must
    // SAY it cannot produce variance, not quietly emit uniform rows.
    const routes: RouteFixture[] = []
    for (let index = 0; index < COLLAPSE_ROUTE_THRESHOLD; index++) {
      routes.push({
        appPath: `/r${index}/page`,
        route: `/r${index}`,
        entry: {
          clientModules: {
            mod1: { chunks: [`/_next/static/chunks/missing-${index}.js`], async: false },
          },
        },
      })
    }
    const projectDir = writeFixtureProject({
      rootMainFiles: ['static/chunks/root-a.js'],
      chunkFiles: { 'static/chunks/root-a.js': 1000 },
      routes,
    })

    const stats = await runAndReadMirror(projectDir)
    expect(stats.routes).toHaveLength(COLLAPSE_ROUTE_THRESHOLD)
    expect(stats.warning).toBeDefined()
    expect(stats.warning).toContain('MEASUREMENT COLLAPSE')
    expect(stats.warning).toContain(
      `${COLLAPSE_ROUTE_THRESHOLD} of ${COLLAPSE_ROUTE_THRESHOLD} routes`
    )
    // The collapse landed exactly on the shared baseline — the warning names it.
    expect(stats.warning).toContain('rootMainFiles baseline')
  })

  test('detectSizeCollapse stays silent below the threshold and under variance', () => {
    const uniform = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        route: `/r${index}`,
        firstLoadUncompressedJsBytes: 3000,
        chunkCount: 1,
      }))

    expect(detectSizeCollapse(uniform(COLLAPSE_ROUTE_THRESHOLD - 1), 3000)).toBeUndefined()

    const collapsed = detectSizeCollapse(uniform(COLLAPSE_ROUTE_THRESHOLD), 3000)
    expect(collapsed).toContain('MEASUREMENT COLLAPSE')
    expect(collapsed).toContain('rootMainFiles baseline')

    // Same count but NOT the baseline sum — still a collapse, different naming.
    const offBaseline = detectSizeCollapse(uniform(COLLAPSE_ROUTE_THRESHOLD), 999)
    expect(offBaseline).toContain('MEASUREMENT COLLAPSE')
    expect(offBaseline).not.toContain('rootMainFiles baseline')

    const varied = uniform(COLLAPSE_ROUTE_THRESHOLD)
    for (let index = 0; index < varied.length; index++) {
      varied[index]!.firstLoadUncompressedJsBytes = 3000 + index
    }
    expect(detectSizeCollapse(varied, 3000)).toBeUndefined()
  })
})
