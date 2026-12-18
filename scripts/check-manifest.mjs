// Dependency-free release check: manifest targets, locale metadata, and icons.
// Run by `npm run check` and by CI; it never imports the plugin itself.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const at = (name) => join(root, name)
const fail = (message) => { throw new Error(message) }
const expand = (pattern) => {
  if (!pattern.includes('*')) return existsSync(at(pattern)) ? [pattern] : []
  const dir = dirname(pattern)
  const base = pattern.slice(pattern.lastIndexOf('/') + 1)
  if (!existsSync(at(dir))) return []
  const matcher = new RegExp('^' + base.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$')
  return readdirSync(at(dir)).filter((name) => matcher.test(name)).map((name) => (dir === '.' ? name : dir + '/' + name))
}
const mustExist = (pattern, label) => {
  if (expand(pattern).length === 0) fail(label + ' has no match for ' + pattern)
}

const pkg = JSON.parse(readFileSync(at('package.json'), 'utf8'))
if (typeof pkg.name !== 'string' || pkg.name.length === 0) fail('package.json name is missing')
if (pkg.private === true) fail('package.json must not be private for npm publishing')
if (typeof pkg.version !== 'string' || !/^\d+\.\d+\.\d+/.test(pkg.version)) fail('package.json version is not semver')
if (pkg.type !== 'module') fail('package.json type must be module')
if (typeof pkg.engines?.dsh !== 'string' || pkg.engines.dsh.trim() === '') fail('package.json engines.dsh is missing')
if (typeof pkg.description !== 'string' || pkg.description.trim() === '') fail('package.json description is missing')
if (pkg.license !== 'MIT') fail('package.json license must be MIT')
if (!pkg.repository?.url?.includes(pkg.name)) fail('package.json repository URL does not point at this package')

if (existsSync(at('package-lock.json'))) {
  const lock = JSON.parse(readFileSync(at('package-lock.json'), 'utf8'))
  if (lock.name !== pkg.name) fail('package-lock.json name does not match package.json')
  if (lock.version !== pkg.version) fail('package-lock.json version ' + lock.version + ' != package.json ' + pkg.version)
  if (lock.packages?.['']?.version !== pkg.version) fail('package-lock.json root version does not match package.json')
}

const index = readFileSync(at('index.js'), 'utf8')
if (!/export\s+const\s+name\s*=/.test(index)) fail('index.js does not export a plugin name')
if (!/export\s+function\s+apply\s*\(/.test(index)) fail('index.js does not export apply()')
if (!/export\s+const\s+Config\s*=/.test(index)) fail('index.js does not export Config')

if (!existsSync(at('client.js'))) fail('client.js is missing')
const client = readFileSync(at('client.js'), 'utf8')
if (!/window\.__ModuleLoader__\.load\(\{/.test(client)) fail('client.js is not a client module bundle')
const clientId = new RegExp("id:\\s*['\"]" + pkg.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + "['\"]")
if (!clientId.test(client)) fail('client.js factory id does not match the package')
if (!/const\s+DICTS\s*=\s*\{/.test(client)) fail('client.js has no locale dictionaries')

for (const [key, target] of Object.entries(pkg.exports || {})) mustExist(target, 'exports[' + key + ']')
for (const entry of pkg.files || []) mustExist(entry, 'files entry')
for (const entry of ['index.js', 'client.js', 'cordis.patch.yml', 'README.md', 'LICENSE', 'icon.svg', 'assets/icon-180.png']) {
  mustExist(entry, 'runtime file')
}

const dsh = pkg.dsh || {}
if (!dsh.bundle || typeof dsh.bundle.patch !== 'string') fail('dsh.bundle.patch is missing')
mustExist(dsh.bundle.patch, 'dsh.bundle.patch')
if (!dsh.client || dsh.client.platform !== 'web') fail('dsh.client.platform must be web')
if (!Array.isArray(dsh.client.inject) || dsh.client.inject.length === 0) fail('dsh.client.inject is empty')

const patch = readFileSync(at(dsh.bundle.patch), 'utf8')
if (!patch.includes(pkg.name)) fail(dsh.bundle.patch + ' does not insert ' + pkg.name)

// Official harness packages are peers: a plugin that lists them as hard
// dependencies pins the host and breaks every profile it is installed into.
for (const name of Object.keys(pkg.dependencies || {})) {
  if (name.startsWith('@deepseek-ai/')) fail('@deepseek-ai packages must be peerDependencies, not dependencies: ' + name)
}
for (const name of ['@deepseek-ai/dsh-web', '@deepseek-ai/dsh-http-proxy', '@deepseek-ai/schemastery', '@deepseek-ai/dsh-tools']) {
  if (typeof pkg.peerDependencies?.[name] !== 'string' || pkg.peerDependencies[name].length === 0) {
    fail('missing peerDependency ' + name)
  }
}

for (const locale of ['en', 'zh']) {
  const file = 'locale/' + locale + '.json'
  mustExist(file, 'manifest locale')
  const document = JSON.parse(readFileSync(at(file), 'utf8'))
  if (!document.meta || typeof document.meta.title !== 'string' || document.meta.title.length === 0) fail(file + ' has no meta.title')
  if (typeof document.meta.description !== 'string' || document.meta.description.length === 0) fail(file + ' has no meta.description')
  if (document.meta.detail !== undefined) {
    if (typeof document.meta.detail !== 'string' || !document.meta.detail.trim().endsWith('.md')) fail(file + ' meta.detail must name a markdown file')
    if (document.meta.detail.startsWith('/') || document.meta.detail.split('/').includes('..')) fail(file + ' meta.detail must stay inside the package')
    mustExist(document.meta.detail, file + ' meta.detail')
  }
}

const icon = pkg.icon || pkg.exports?.['./icon']
if (typeof icon !== 'string') fail('package.json has no icon')
mustExist(icon, 'icon')
const iconText = readFileSync(at(icon), 'utf8').trim()
if (icon.endsWith('.svg')) {
  if (!iconText.startsWith('<svg') && !iconText.startsWith('<?xml')) fail(icon + ' is not SVG')
  if (statSync(at(icon)).size > 256 * 1024) fail(icon + ' exceeds 256 KiB')
}

// Storefront tile: a GitHub-hosted raster image, because the listing refuses
// vectors. icon.svg stays for the Plugin Manager; assets/icon-180.png is the
// file a data/plugins entry points at with `icon:`, and it ships in the package.
const rasterIcon = 'assets/icon-180.png'
mustExist(rasterIcon, 'storefront icon')
if (!(pkg.files || []).includes(rasterIcon)) fail(rasterIcon + ' is not in package.json files')
const raster = readFileSync(at(rasterIcon))
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
if (raster.length < 24 || !raster.subarray(0, 8).equals(pngSignature)) fail(rasterIcon + ' is not a PNG')
if (raster.subarray(12, 16).toString('ascii') !== 'IHDR') fail(rasterIcon + ' has no IHDR chunk')
if (raster.length > 256 * 1024) fail(rasterIcon + ' exceeds 256 KiB')
const tileWidth = raster.readUInt32BE(16)
const tileHeight = raster.readUInt32BE(20)
if (tileWidth !== tileHeight) fail(rasterIcon + ' must be square (got ' + tileWidth + 'x' + tileHeight + ')')
if (tileWidth < 96 || tileWidth > 1024) fail(rasterIcon + ' should be 96-1024 px (got ' + tileWidth + ')')

const contrib = 'contrib/awesome-dsh-plugin/HanEightTurtle__' + pkg.name + '.yml'
if (!existsSync(at(contrib))) fail('missing awesome-dsh-plugin entry ' + contrib)
const contribText = readFileSync(at(contrib), 'utf8')
if (!contribText.includes('icon: https://raw.githubusercontent.com/HanEightTurtle/' + pkg.name + '/main/' + rasterIcon)) {
  fail(contrib + ' does not point at the GitHub-hosted raster icon')
}

console.log('MANIFEST OK', pkg.name + '@' + pkg.version)
