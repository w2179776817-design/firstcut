// Geist is installed from npm (@fontsource-variable/*, OFL 1.1) rather than
// committed as binaries. Copy the Latin variable files where the CSS and the
// font preload expect them; CJK text falls back to system fonts either way.
import { copyFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const app = join(dirname(fileURLToPath(import.meta.url)), '..')
const out = join(app, 'web/public/fonts')
mkdirSync(out, { recursive: true })
const fonts = [
  ['@fontsource-variable/geist/files/geist-latin-wght-normal.woff2', 'geist-variable.woff2'],
  ['@fontsource-variable/geist-mono/files/geist-mono-latin-wght-normal.woff2', 'geist-mono-variable.woff2'],
]
for (const [src, name] of fonts) copyFileSync(join(app, 'node_modules', src), join(out, name))
