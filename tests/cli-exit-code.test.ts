import { afterEach, describe, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

/**
 * smart-hmr must answer with what happened to the command it wraps. `code ?? 0` turned a build ended by a signal
 * (the system's out-of-memory kill) into exit 0, so an `&&` chain went on with no build.
 */
const CLI = resolve(import.meta.dir, '..', 'src', 'cli', 'bin.ts')
const roots: string[] = []

/** A project whose `next` is the given shell script. */
function project(nextScript: string): string {
  const root = mkdtempSync(join(tmpdir(), 'smart-hmr-exit-'))
  roots.push(root)
  mkdirSync(join(root, 'node_modules', '.bin'), { recursive: true })
  const bin = join(root, 'node_modules', '.bin', 'next')
  writeFileSync(bin, `#!/bin/sh\n${nextScript}\n`)
  chmodSync(bin, 0o755)
  return root
}

function run(root: string, onStart?: (pid: number) => Promise<void>): Promise<{ code: number | null; signal: string | null }> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [CLI, 'next', 'build'], { cwd: root, stdio: 'ignore' })
    child.on('error', fail)
    child.on('exit', (code, signal) => done({ code, signal }))
    onStart?.(child.pid!).catch(fail)
  })
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe.skipIf(process.platform === 'win32')('the exit code of a wrapped build', () => {
  test('a build killed by the system fails', async () => {
    expect(await run(project('kill -KILL $$'))).toEqual({ code: 137, signal: null })
  })

  test('a build that fails keeps its own code', async () => {
    expect(await run(project('exit 3'))).toEqual({ code: 3, signal: null })
  })

  test('a build that finishes passes', async () => {
    expect(await run(project('exit 0'))).toEqual({ code: 0, signal: null })
  })

  test('a build stopped through smart-hmr itself fails', async () => {
    const root = project('touch started; while [ ! -e stop ]; do sleep 0.05; done')
    const result = await run(root, async (pid) => {
      while (!existsSync(join(root, 'started'))) await Bun.sleep(20)
      process.kill(pid, 'SIGTERM')
    })
    writeFileSync(join(root, 'stop'), '')
    expect(result).toEqual({ code: 143, signal: null })
  })
})
