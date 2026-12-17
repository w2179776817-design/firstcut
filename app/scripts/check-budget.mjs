/**
 * Performance budget CI gate (Phase 4).
 * Parses web/dist/index.html + web/dist/assets/* to enforce:
 *  - App entry JS split cleanly from cacheable vendor-react runtime
 *  - Strict raw and gzipped byte budgets for initial JS, initial CSS, and lazy chunks
 *  - Lazy route / background chunks (Workspace, Studio, Login, OceanCanvas) never preloaded on Home
 *  - Zero WebGL / glassy-liquid artifacts and critical font preload intact
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

const KB = 1000 // match Vite's decimal kB reporting
const distDir = fileURLToPath(new URL('../web/dist', import.meta.url))
const assetsDir = join(distDir, 'assets')
const indexHtmlPath = join(distDir, 'index.html')

if (!existsSync(indexHtmlPath) || !existsSync(assetsDir)) {
  console.error('Performance budget check failed: web/dist not found. Run `npm run build` first.')
  process.exit(1)
}

const html = readFileSync(indexHtmlPath, 'utf8')
const assetFiles = readdirSync(assetsDir).sort()
const stats = new Map()
for (const name of assetFiles) {
  const buf = readFileSync(join(assetsDir, name))
  stats.set(name, { raw: buf.length, gz: gzipSync(buf).length, buf })
}

const initialJs = [...html.matchAll(/<(?:script[^>]+src|link[^>]+rel="modulepreload"[^>]+href)="\/assets\/([^"]+\.js)"/g)].map(m => m[1])
const initialCss = [...html.matchAll(/<link[^>]+rel="stylesheet"[^>]+href="\/assets\/([^"]+\.css)"/g)].map(m => m[1])

const sum = names => names.reduce((acc, n) => {
  const s = stats.get(n)
  return s ? { raw: acc.raw + s.raw, gz: acc.gz + s.gz } : acc
}, { raw: 0, gz: 0 })

const findChunk = prefix => assetFiles.find(f => f.startsWith(prefix) && f.endsWith('.js'))
const fmt = s => `${(s.raw / KB).toFixed(2)} kB raw / ${(s.gz / KB).toFixed(2)} kB gz`

const entryName = findChunk('index-')
const vendorName = findChunk('vendor-react-')
const workspaceName = findChunk('Workspace-')
const studioName = findChunk('Studio-')
const oceanName = findChunk('OceanCanvas-')

const initialJsTotal = sum(initialJs)
const initialCssTotal = sum(initialCss)

const budgets = [
  { label: 'App entry JS (index)', actual: entryName ? stats.get(entryName) : null, maxRaw: 75 * KB, maxGz: 25 * KB },
  { label: 'React vendor JS (vendor-react)', actual: vendorName ? stats.get(vendorName) : null, maxRaw: 225 * KB, maxGz: 72 * KB },
  { label: 'Total initial Home JS', actual: initialJsTotal, maxRaw: 275 * KB, maxGz: 90 * KB },
  { label: 'Total initial Home CSS', actual: initialCssTotal, maxRaw: 42 * KB, maxGz: 10 * KB },
  { label: 'Workspace route chunk', actual: workspaceName ? stats.get(workspaceName) : null, maxRaw: 120 * KB, maxGz: 36 * KB },
  { label: 'Studio route chunk', actual: studioName ? stats.get(studioName) : null, maxRaw: 110 * KB, maxGz: 34 * KB },
  { label: 'Lazy OceanCanvas chunk', actual: oceanName ? stats.get(oceanName) : null, maxRaw: 12 * KB, maxGz: 5 * KB },
]

const errors = []
console.log('Performance budget report:')
for (const b of budgets) {
  if (!b.actual) {
    errors.push(`Missing expected bundle for "${b.label}"`)
    continue
  }
  const okRaw = b.actual.raw <= b.maxRaw
  const okGz = b.actual.gz <= b.maxGz
  const mark = okRaw && okGz ? 'OK  ' : 'FAIL'
  console.log(`  [${mark}] ${b.label.padEnd(32)} ${fmt(b.actual).padEnd(30)} (limit ${(b.maxRaw / KB).toFixed(0)} / ${(b.maxGz / KB).toFixed(0)} kB)`)
  if (!okRaw) errors.push(`${b.label} raw size ${(b.actual.raw / KB).toFixed(2)} kB exceeds ${(b.maxRaw / KB).toFixed(0)} kB`)
  if (!okGz) errors.push(`${b.label} gzip size ${(b.actual.gz / KB).toFixed(2)} kB exceeds ${(b.maxGz / KB).toFixed(0)} kB`)
}

// Verify lazy chunks stay out of initial HTML preloads
for (const forbidden of ['Workspace-', 'Studio-', 'Login-', 'OceanCanvas-', 'popover-']) {
  const leaked = initialJs.find(f => f.startsWith(forbidden))
  if (leaked) errors.push(`Lazy chunk "${leaked}" leaked into initial index.html preloads`)
}

// Verify critical font preload with crossorigin
if (!/<link[^>]+rel="preload"[^>]+href="\/fonts\/geist-variable\.woff2"[^>]+as="font"[^>]+crossorigin/.test(html)) {
  errors.push('Missing <link rel="preload" as="font" crossorigin> for /fonts/geist-variable.woff2 in index.html')
}

// Verify zero WebGL / glassy-liquid artifacts remain
for (const name of assetFiles.filter(f => f.endsWith('.js'))) {
  const text = stats.get(name).buf.toString('utf8')
  if (/glassy-liquid|createShader\(|webgl2/i.test(text)) {
    errors.push(`Unexpected WebGL / glassy-liquid artifact found in ${name}`)
  }
}

if (errors.length) {
  console.error('\nPerformance budget check failed:\n' + errors.map(e => '  - ' + e).join('\n'))
  process.exit(1)
}
console.log('PASS performance budgets enforced')
