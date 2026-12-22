/**
 * Runs the test suite in a throwaway copy of the package.
 *
 * The suite imports the harness packages (`@deepseek-ai/dsh-web`,
 * `@deepseek-ai/dsh-http-proxy`, `@deepseek-ai/dsh-tools`, `@deepseek-ai/schemastery`)
 * the way the plugin does. This runner copies the sources into a temporary directory,
 * links the harness packages into that copy, runs `node --test`, and removes
 * the copy. The plugin directory itself is never given `node_modules` links
 * that could shadow the profile's own resolution after an upgrade.
 *
 * The peer packages come from the installed DSH when it can be found, or from
 * the local `node_modules` installed by `npm ci` (for example in CI).
 *
 *   npm test
 *   BROWSER_TEST_ENDPOINT=http://host:3000 npm test   # smoke test against a real browser
 */

import { cp, mkdir, mkdtemp, readdir, rm, symlink } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawn, execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
function findInstallDir() {
  if (process.env.DSH_INSTALL_DIR) {
    const configured = resolve(process.env.DSH_INSTALL_DIR)
    if (!existsSync(join(configured, 'package.json'))) {
      throw new Error(`DSH_INSTALL_DIR does not contain package.json: ${configured}`)
    }
    return configured
  }
  const candidates = []
  try {
    candidates.push(dirname(createRequire(import.meta.url).resolve('@deepseek-ai/dsh/package.json')))
  } catch {
    // Fall through to the other discovery paths.
  }
  try {
    const bin = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['dsh'], { encoding: 'utf8' }).split(/\r?\n/)[0]?.trim()
    if (bin) candidates.push(resolve(dirname(bin), '..', 'lib', 'node_modules', '@deepseek-ai', 'dsh'))
  } catch {
    // Fall through to the conventional global location.
  }
  candidates.push('/usr/local/lib/node_modules/@deepseek-ai/dsh')
  return candidates.find(candidate => existsSync(join(candidate, 'package.json')))
}

const installDir = findInstallDir()
const benchmark = process.argv.includes('--benchmark')

/** Harness packages the plugin imports at runtime, as installed beside dsh. */
const PEERS = ['dsh-web', 'dsh-http-proxy', 'schemastery', 'dsh-tools']
// Benchmark the installed official renderer and meter, not local imitations.
if (benchmark) PEERS.push('dsh-tool-web', 'dsh-token-meter')

/** Copy the package sources (never node_modules) into `target`. */
async function stage(target) {
  for (const entry of await readdir(root)) {
    if (entry === 'node_modules' || entry === 'package-lock.json' || entry === '.git' || entry === 'AGENTS.md' || entry === '.local' || entry === 'temp' || entry === '.codegraph') continue
    await cp(join(root, entry), join(target, entry), { recursive: true })
  }
  // Runtime dependencies under test (impit, patchright, turndown, domino)
  // come from the installed copy read-only; peer packages may already be in
  // there too.
  const modules = join(root, 'node_modules')
  if (existsSync(modules)) {
    await cp(modules, join(target, 'node_modules'), { recursive: true, dereference: false })
  }
  const scope = join(target, 'node_modules', '@deepseek-ai')
  await mkdir(scope, { recursive: true })
  const fromInstall = installDir === undefined ? undefined : createRequire(join(installDir, 'package.json'))
  for (const peer of PEERS) {
    let from
    if (fromInstall !== undefined) {
      try {
        from = dirname(fromInstall.resolve(`@deepseek-ai/${peer}/package.json`))
      } catch {
        // Fall through to the next peer or the staged node_modules copy.
      }
    }
    if (from === undefined || !existsSync(from)) continue
    const to = join(scope, peer)
    // The copy may already carry the linked peers of the working checkout.
    await rm(to, { recursive: true, force: true })
    await symlink(from, to, 'dir')
  }
  for (const peer of PEERS) {
    if (!existsSync(join(scope, peer, 'package.json'))) {
      throw new Error(`cannot locate @deepseek-ai/${peer}; run npm install or set DSH_INSTALL_DIR`)
    }
  }
}

const dir = await mkdtemp(join(tmpdir(), 'dsh-web-run-test-'))
try {
  await stage(dir)
  const args = benchmark ? ['test/benchmark.mjs']
    : ['--test', 'test/policy.test.js', 'test/web-run.test.mjs', 'test/browser.test.mjs', 'test/settings.test.mjs', 'test/usage.test.mjs', 'test/manual-smoke.mjs']
  const child = spawn(process.execPath, args, { cwd: dir, stdio: 'inherit' })
  const code = await new Promise((resolve) => child.on('close', resolve))
  process.exitCode = code ?? 1
} finally {
  await rm(dir, { recursive: true, force: true })
}
