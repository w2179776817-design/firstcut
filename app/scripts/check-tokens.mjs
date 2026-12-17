/**
 * Material 3 Expressive Design Token Discipline Check.
 * Verifies:
 *  - Zero raw color literals (#hex, rgb/rgba, hsl/hsla) outside tokens.css
 *  - Tokenized typography, shape radii, and spacing gaps (no arbitrary untokenized scales)
 *  - Bounded backdrop-filter usage (<= 8, reserved for translucent floating chrome)
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../web/src', import.meta.url))
const files = []
function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walk(full)
    else if (entry.name.endsWith('.css')) files.push(full)
  }
}
walk(root)

const colorRx = /#[0-9a-fA-F]{3,8}\b|rgba?\([^)]+\)|hsla?\([^)]+\)/g
const violations = []
const fontSizes = new Set()
const fontWeights = new Set()
const radii = new Set()
const gaps = new Set()
let backdropFilters = 0

for (const file of files) {
  const rel = relative(root, file)
  const raw = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  if (rel !== 'tokens.css') {
    for (const m of raw.matchAll(colorRx)) {
      const line = raw.slice(0, m.index).split('\n').length
      violations.push(`${rel}:${line} raw color literal "${m[0]}" (move to tokens.css)`)
    }
    for (const m of raw.matchAll(/font-size\s*:\s*([^;}\n]+)/g)) {
      const val = m[1].trim()
      if (val !== 'inherit') {
        fontSizes.add(val)
        if (!val.startsWith('var(--')) {
          const line = raw.slice(0, m.index).split('\n').length
          violations.push(`${rel}:${line} untokenized font-size "${val}"`)
        }
      }
    }
    for (const m of raw.matchAll(/font-weight\s*:\s*([^;}\n]+)/g)) {
      const val = m[1].trim()
      if (val !== 'inherit' && val !== '100 900') {
        fontWeights.add(val)
        if (!val.startsWith('var(--')) {
          const line = raw.slice(0, m.index).split('\n').length
          violations.push(`${rel}:${line} untokenized font-weight "${val}"`)
        }
      }
    }
    for (const m of raw.matchAll(/border-(?:top-left-|top-right-|bottom-left-|bottom-right-)?radius\s*:\s*([^;}\n]+)/g)) {
      const val = m[1].trim()
      if (val !== 'inherit' && val !== '0') {
        radii.add(val)
        if (!val.startsWith('var(--') && val !== '50%') {
          const line = raw.slice(0, m.index).split('\n').length
          violations.push(`${rel}:${line} untokenized border-radius "${val}"`)
        }
      }
    }
    for (const m of raw.matchAll(/(?:^|[;{\s])(?:row-|column-)?gap\s*:\s*([^;}\n]+)/g)) {
      const val = m[1].trim()
      if (val !== '0') {
        gaps.add(val)
        if (!val.startsWith('var(--')) {
          const line = raw.slice(0, m.index).split('\n').length
          violations.push(`${rel}:${line} untokenized gap "${val}"`)
        }
      }
    }
    backdropFilters += (raw.match(/(?<![-\w])backdrop-filter\s*:(?!\s*none)/g) || []).length
  }
}

const summary = {
  files: files.length,
  violations: violations.length,
  fontSizes: fontSizes.size,
  fontWeights: fontWeights.size,
  radii: radii.size,
  gaps: gaps.size,
  backdropFilters,
}
console.log('M3 Expressive CSS token check:', summary)

const errors = [...violations]
if (fontSizes.size > 10) errors.push(`Too many distinct font-size tokens (${fontSizes.size} > 10): ${[...fontSizes].join(', ')}`)
if (fontWeights.size > 6) errors.push(`Too many distinct font-weight tokens (${fontWeights.size} > 6): ${[...fontWeights].join(', ')}`)
if (radii.size > 12) errors.push(`Too many distinct border-radius tokens (${radii.size} > 12): ${[...radii].join(', ')}`)
if (gaps.size > 10) errors.push(`Too many distinct gap tokens (${gaps.size} > 10): ${[...gaps].join(', ')}`)
if (backdropFilters > 8) errors.push(`Too many backdrop-filter rules (${backdropFilters} > 8)`)

if (errors.length) {
  console.error('\nDesign token check failed:\n' + errors.slice(0, 40).map(e => '  - ' + e).join('\n'))
  if (errors.length > 40) console.error(`  ... and ${errors.length - 40} more`)
  process.exit(1)
}
console.log('PASS M3 Expressive design tokens enforced')
