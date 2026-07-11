import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startWatcher } from '../src/server/watcher'
import { normalizePath } from '../src/server/resolver'

/**
 * End-to-end watcher tests: real fs.watch, real Bun.serve WS, real broadcasts.
 * From the 2026-07-11 perfection audit. Timing uses generous settles; the
 * debounce is set to 50ms.
 *
 * Platform notes verified on THIS box (Windows 11, bun 1.3.10):
 *  - edits to files created after the watch starts ARE delivered (upstream
 *    bun #3657 does not reproduce here — the green pin below guards it);
 *  - a directory rename fires exactly ONE ext-less event for the OLD name
 *    and children never re-fire (confirmed defect below).
 */

let projectDir: string
let stopWatcher: (() => void) | null = null
let socket: WebSocket | null = null
let broadcasts: Array<{ affectedRoutes: string[]; changedFiles: string[] }> = []
let watcherPort = 0

function writeProjectFile(relativePath: string, content: string): string {
  const fullPath = join(projectDir, relativePath)
  mkdirSync(join(fullPath, '..'), { recursive: true })
  writeFileSync(fullPath, content)
  return normalizePath(fullPath)
}

function wait(ms: number): Promise<void> {
  return new Promise(resolvePromise => setTimeout(resolvePromise, ms))
}

async function startAndConnect(): Promise<void> {
  const watcher = await startWatcher(projectDir, { port: 0, debounce: 50, verbose: false })
  stopWatcher = watcher.stop
  watcherPort = watcher.port
  broadcasts = []
  socket = new WebSocket(`ws://localhost:${watcher.port}`)
  socket.onmessage = event => {
    try {
      const parsed = JSON.parse(String(event.data))
      if (parsed.type === 'smart-hmr:routes') broadcasts.push(parsed)
    } catch {}
  }
  await new Promise<void>((resolvePromise, rejectPromise) => {
    socket!.onopen = () => resolvePromise()
    socket!.onerror = () => rejectPromise(new Error('watcher ws connect failed'))
  })
  // Windows recursive fs.watch needs a beat to arm after startWatcher returns
  await wait(300)
}

beforeEach(async () => {
  projectDir = normalizePath(mkdtempSync(join(tmpdir(), 'smart-hmr-e2e-')))
  writeProjectFile('src/app/layout.tsx', `export default function L({children}) { return children }\n`)
  // Several pages so a single affected page stays under the 75% '*'-collapse
  writeProjectFile('src/app/alpha/page.tsx', `export default function A() { return null }\n`)
  writeProjectFile('src/app/beta/page.tsx', `export default function B() { return null }\n`)
  writeProjectFile('src/app/gamma/page.tsx', `export default function G() { return null }\n`)
  writeProjectFile('src/app/delta/page.tsx', `export default function D() { return null }\n`)
  writeFileSync(join(projectDir, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { paths: { '@/*': ['./src/*'] } },
  }))
})

afterEach(async () => {
  try {
    socket?.close()
  } catch {}
  stopWatcher?.()
  stopWatcher = null
  await wait(100)
  rmSync(projectDir, { recursive: true, force: true })
})

describe('watcher end-to-end (real fs events)', () => {
  test('editing an existing page broadcasts its route', async () => {
    await startAndConnect()
    writeProjectFile('src/app/alpha/page.tsx', `export default function A2() { return null }\n`)
    await wait(900)

    expect(broadcasts.length).toBeGreaterThanOrEqual(1)
    expect(broadcasts.at(-1)!.affectedRoutes).toEqual(['/alpha'])
  })

  test('a file created after the watch starts, then EDITED, broadcasts the edit (bun #3657 regression guard)', async () => {
    // Upstream bun reports post-watch-created files losing subsequent change
    // events. Verified NOT reproducing on this box — this green pin turns
    // red if a bun upgrade regresses it (the failure mode would be permanent
    // silent staleness for every agent-created file).
    await startAndConnect()
    const created = writeProjectFile('src/lib/created-later.ts', `export const c = 1\n`)
    await wait(900)
    const afterCreate = broadcasts.length
    expect(afterCreate).toBeGreaterThanOrEqual(1)

    writeProjectFile('src/lib/created-later.ts', `export const c = 2\n`)
    await wait(900)
    expect(broadcasts.length).toBeGreaterThan(afterCreate)
  })

  test('renaming a route DIRECTORY must re-register its routes (audit 2026-07-11: ext-less event dropped)', async () => {
    // Verified on this box: the rename fires ONE ext-less event for the OLD
    // dir name, which the extension filter drops; children never re-fire.
    // The new route never registers, the old one never unregisters — stale
    // route mapping until watcher restart.
    writeProjectFile('src/app/reports/page.tsx', `export default function R() { return null }\n`)
    await startAndConnect()

    renameSync(join(projectDir, 'src/app/reports'), join(projectDir, 'src/app/analytics'))
    await wait(900)

    const sawNewRoute = broadcasts.some(b => b.affectedRoutes.includes('/analytics'))
    expect(sawNewRoute).toBe(true)
  })

  test('root config files (.env / next.config / tsconfig) must broadcast "*" — Next global-invalidates on them (audit 2026-07-11)', async () => {
    // Next watches .env*/tsconfig/next.config itself and fires a GLOBAL
    // serverComponentChanges (invalidate + reloadAfterInvalidation). The
    // watcher's include globs (src/**, app/**) never see these files, so no
    // broadcast is sent — and every non-matching tab SUPPRESSES the global
    // invalidation: all tabs stale after an env change.
    await startAndConnect()
    writeFileSync(join(projectDir, '.env'), `FLAG=on\n`)
    await wait(900)

    const sawGlobal = broadcasts.some(b => b.affectedRoutes.includes('*'))
    expect(sawGlobal).toBe(true)
  })

  test('watcher must apply the same exclusions as the scanner (root-level test file parity, audit 2026-07-11)', async () => {
    // The scanner excludes against the ROOT-relative path; the watcher tests
    // the WATCH-DIR-relative filename. 'src/foo.test.ts' is excluded from
    // the graph at build, but the watcher sees 'foo.test.ts' (no slash → the
    // '**/*.test.*' regex requires one) and processes it anyway. Desired:
    // parity — an excluded file produces NO broadcast and never joins the
    // graph.
    await startAndConnect()
    writeProjectFile('src/foo.test.ts', `export const t = 1\n`)
    await wait(900)

    expect(broadcasts.length).toBe(0)
  })

  test('the reconcile sweep applies exclusions too (regression: sweep imported every test file)', async () => {
    // Caught live on 2026-07-11: the first reconcile run globbed WITHOUT
    // exclusions and imported all 415 of the reference tree's test files
    // into the graph. Excluded files must be invisible to the sweep.
    writeProjectFile('src/quux.test.ts', `export const t = 1\n`)
    writeProjectFile('src/app/reports/page.tsx', `export default function R() { return null }\n`)
    await startAndConnect()

    // A directory rename triggers an immediate reconcile
    renameSync(join(projectDir, 'src/app/reports'), join(projectDir, 'src/app/metrics'))
    await wait(1200)

    const testFileSeen = broadcasts.some(b =>
      b.changedFiles.some(f => f.includes('quux.test.ts'))
    )
    expect(testFileSeen).toBe(false)
    // And the rename itself healed
    expect(broadcasts.some(b => b.affectedRoutes.includes('/metrics'))).toBe(true)
  })

  test('/recent must not leak ABSOLUTE filesystem paths in untraced (audit 2026-07-11)', async () => {
    // changedFiles and skipped are stripped to root-relative, but untraced
    // is pushed unstripped (absolute, drive letter + username). Combined
    // with the unauthenticated endpoint this is an info leak.
    await startAndConnect()
    // Create-and-delete inside one debounce window → rescan fails, no
    // previous entry → untraced → '*' fallback broadcast.
    const ephemeral = join(projectDir, 'src/lib/ephemeral.ts')
    mkdirSync(join(projectDir, 'src/lib'), { recursive: true })
    writeFileSync(ephemeral, `export const e = 1\n`)
    rmSync(ephemeral)
    await wait(900)

    const recent = await fetch(`http://localhost:${watcherPort}/recent`).then(r => r.json()) as Array<{ untraced: string[] }>
    const allUntraced = recent.flatMap(entry => entry.untraced)
    for (const untracedPath of allUntraced) {
      expect(/^[a-z]:\//i.test(untracedPath)).toBe(false)
    }
  })
})

describe('watcher stop behavior (re-audit F3)', () => {
  test('stop() force-closes connected clients so they reconnect to a recovered instance', async () => {
    await startAndConnect()
    let closed = false
    socket!.onclose = () => {
      closed = true
    }
    stopWatcher?.()
    stopWatcher = null
    await wait(400)

    // A graceful stop left sockets open — tabs stayed bound to the dead
    // watcher after a crash-recovery restart and never reconnected.
    expect(closed).toBe(true)
  })
})
