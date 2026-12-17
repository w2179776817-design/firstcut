/**
 * Material 3 Expressive Dynamic Color & Color-Scheme Engine.
 */

export type ThemeSeed = 'cinema' | 'ocean' | 'amber' | 'emerald'
export type ThemeScheme = 'auto' | 'light' | 'dark'

export const THEME_SEEDS: readonly { id: ThemeSeed; label: string; swatch: string }[] = [
  { id: 'cinema', label: '紫韵影院', swatch: '#553ad2' },
  { id: 'ocean', label: '潮汐青蓝', swatch: '#006678' },
  { id: 'amber', label: '琥珀胶片', swatch: '#8e4921' },
  { id: 'emerald', label: '翡翠森境', swatch: '#1a6b50' },
]

export const THEME_SCHEMES: readonly { id: ThemeScheme; label: string }[] = [
  { id: 'auto', label: '跟随系统' },
  { id: 'light', label: '浅色' },
  { id: 'dark', label: '深色' },
]

const SEED_KEY = 'studio.m3.seed'
const SCHEME_KEY = 'studio.m3.scheme'
export const THEME_CHANGE_EVENT = 'studio:m3-theme'

function readStorage(key: string): string | null {
  try { return localStorage.getItem(key) } catch { return null }
}

function writeStorage(key: string, value: string) {
  try { localStorage.setItem(key, value) } catch { /* ignore private mode */ }
}

export function getThemeSeed(): ThemeSeed {
  const raw = readStorage(SEED_KEY)
  return raw === 'ocean' || raw === 'amber' || raw === 'emerald' ? raw : 'cinema'
}

export function getThemeScheme(): ThemeScheme {
  const raw = readStorage(SCHEME_KEY)
  return raw === 'light' || raw === 'dark' ? raw : 'auto'
}

type StudioShell = { setThemeColor?: (color: string) => void }

function syncMetaThemeColor() {
  if (typeof document === 'undefined') return
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim()
  if (!bg) return
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
    meta.content = bg
  }
  // Inside the Android app, the bar areas around the page take the same background.
  try { (window as Window & { StudioShell?: StudioShell }).StudioShell?.setThemeColor?.(bg) } catch { /* older app without the bridge */ }
}

export function applyTheme(seed = getThemeSeed(), scheme = getThemeScheme()) {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  const systemDark = typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-color-scheme: dark)').matches
  const isDark = scheme === 'dark' || (scheme === 'auto' && systemDark)
  root.dataset.seed = seed
  if (scheme === 'auto') delete root.dataset.scheme
  else root.dataset.scheme = scheme
  if (isDark) root.dataset.dark = ''
  else delete root.dataset.dark
  requestAnimationFrame(syncMetaThemeColor)
  window.dispatchEvent(new Event(THEME_CHANGE_EVENT))
}

/** A theme she picks fades over the old colours instead of flipping the whole screen at once. */
function crossfade(update: () => void) {
  const root = document.documentElement
  const reduce = typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  if (typeof document.startViewTransition !== 'function' || reduce || document.hidden) { update(); return }
  root.dataset.motion = 'theme'
  const change = document.startViewTransition(update)
  change.ready.catch(() => {})
  change.finished.catch(() => {}).finally(() => { if (root.dataset.motion === 'theme') delete root.dataset.motion })
}

export function setThemeSeed(seed: ThemeSeed) {
  writeStorage(SEED_KEY, seed)
  crossfade(() => applyTheme(seed, getThemeScheme()))
}

export function setThemeScheme(scheme: ThemeScheme) {
  writeStorage(SCHEME_KEY, scheme)
  crossfade(() => applyTheme(getThemeSeed(), scheme))
}

export function initTheme() {
  applyTheme()
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    mq.addEventListener?.('change', () => applyTheme())
  }
}
