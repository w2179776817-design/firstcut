import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { api, AuthError, authRequired, connectionLost, type Health } from './api'
import RouteBoundary from './RouteBoundary'
import OceanHome from './home/OceanHome'
import { OceanEnvironment, preference } from './home/OceanEnvironment'
import { go } from './navigation'
import { ExpressiveLoader } from './shared/ExpressiveShapes'
import { createTrial, trialHref } from './trial/entry'
import { androidHandoff, readTrialRoute } from './trial/route'
import { studioTabs } from './StudioTabs'
import { motionBetween, transition } from './transitions'

const loadWorkspace = () => import('./workspace/Workspace')
const loadStudio = () => import('./trial/Studio')
const Login = lazy(() => import('./pages/Login'))
const Workspace = lazy(loadWorkspace)
const TrialStudio = lazy(loadStudio)
/** 首页空闲时先把工作区和创作工作室的代码取回来，之后点进去就不用再等 */
const preloadScreens = () => { loadWorkspace().catch(() => {}); loadStudio().catch(() => {}) }

// Routes of retired screens (studio settings, the text-only Work chat, its device archive and the
// old "new project" form) lead home, so saved bookmarks and old links still land somewhere useful.
const retired = /^#\/(?:settings|new|work|archive)(?:[/?]|$)/

function useHash() {
  const [path, setPath] = useState(() => {
    if (retired.test(location.hash)) history.replaceState(history.state, '', '#/')
    return location.hash.slice(1) || '/'
  })
  const current = useRef(path)
  const generation = useRef(0)
  useEffect(() => {
    const next = () => {
      if (retired.test(location.hash)) history.replaceState(history.state, '', '#/')
      const to = location.hash.slice(1) || '/', from = current.current
      if (to === from) return
      current.current = to
      generation.current++
      transition(() => { if (current.current === to) setPath(to) }, motionBetween(from, to))
    }
    next()
    addEventListener('hashchange', next)
    return () => removeEventListener('hashchange', next)
  }, [])
  return [path, generation] as const
}

/** What the home box hands to a new work: the words she typed and the files she attached. */
type Seed = { id: string; text: string; files: File[] }

export default function App() {
  const [path, navigationGeneration] = useHash()
  const trial = readTrialRoute(path)
  const [seed, setSeed] = useState<Seed>()
  const [openingError, setOpeningError] = useState('')
  const [creating, setCreating] = useState(false)
  const openingLock = useRef(false)
  const [health, setHealth] = useState<Health>()
  const [needLogin, setNeedLogin] = useState(false)
  const [offline, setOffline] = useState(false)
  const main = useRef<HTMLElement>(null)
  const previousPath = useRef(path)
  // Where the studio's back button returns: the page the work was opened from.
  const backTarget = useRef('/')
  const returnToBrief = useRef(false)
  const requireLogin = useCallback(() => { setNeedLogin(true); setHealth(undefined) }, [])
  const refreshHealth = useCallback(() => {
    api.health().then(h => { setHealth(h); setOffline(false); setNeedLogin(false) }).catch(e => {
      if (e instanceof AuthError) requireLogin()
      else setOffline(true)
    })
  }, [requireLogin])

  useEffect(() => {
    document.documentElement.dataset.frosted = preference('frosted') === 'yes' ? 'strong' : 'soft'
    refreshHealth()
    const idle = 'requestIdleCallback' in window ? requestIdleCallback(preloadScreens) : setTimeout(preloadScreens, 1200)
    return () => { if ('cancelIdleCallback' in window) cancelIdleCallback(idle); else clearTimeout(idle) }
  }, [refreshHealth])

  // Any failed request marks the studio unreachable at once; while it is, check back every 5 s
  // instead of every 30 s. Hidden tabs do not poll and refresh as soon as they are shown again.
  useEffect(() => {
    const timer = setInterval(() => { if (!document.hidden) refreshHealth() }, offline ? 5_000 : 30_000)
    return () => clearInterval(timer)
  }, [offline, refreshHealth])
  useEffect(() => {
    const lost = () => setOffline(true)
    const shown = () => { if (!document.hidden) refreshHealth() }
    addEventListener(connectionLost, lost)
    addEventListener('offline', lost)
    addEventListener('online', refreshHealth)
    addEventListener(authRequired, requireLogin)
    document.addEventListener('visibilitychange', shown)
    return () => {
      removeEventListener(connectionLost, lost)
      removeEventListener('offline', lost)
      removeEventListener('online', refreshHealth)
      removeEventListener(authRequired, requireLogin)
      document.removeEventListener('visibilitychange', shown)
    }
  }, [refreshHealth, requireLogin])

  const active = path.startsWith('/p/') ? '/projects' : studioTabs.find(link => link.path === path)?.path ?? '/'
  useEffect(() => {
    if (!trial) return
    const handoff = androidHandoff(trial.scope, trial.id, navigator.userAgent)
    // The existing Android shell passes only allowlisted navigation routes to the system browser.
    if (handoff && location.hash !== handoff) history.replaceState(history.state, '', handoff)
  }, [trial?.scope, trial?.id])
  const title = trial ? '作品' : path.startsWith('/p/') ? '项目资料' : studioTabs.find(link => link.path === active)!.label
  useEffect(() => {
    document.title = title + ' · Firstcut'
    const from = previousPath.current
    if (from === path) return
    if (!trial || trial.id !== seed?.id) setSeed(undefined)
    if (trial && !readTrialRoute(from)) backTarget.current = from
    setOpeningError('')
    // The new page may already have placed focus (home returns it to the box she typed in).
    if (!main.current?.contains(document.activeElement) || document.activeElement === main.current) main.current?.focus({ preventScroll: true })
    window.scrollTo(0, 0)
    previousPath.current = path
  }, [path, title])

  /** The home box: whatever she asks for becomes a new work, opened in the studio with her words and files. */
  async function begin(text: string, files: File[] = []) {
    if (openingLock.current) return
    if (files.length > 64) { setOpeningError('每次请选择 1 至 64 个文件。'); return }
    const from = location.href
    const generation = navigationGeneration.current
    openingLock.current = true
    setCreating(true); setOpeningError('')
    try {
      const name = text.trim().replace(/\s+/g, ' ').slice(0, 30)
      const owner = await createTrial('projects', name || undefined)
      if (location.href !== from || generation !== navigationGeneration.current) return
      setSeed({ id: owner.id, text: text.trim(), files })
      location.hash = trialHref('projects', owner.id)
    } catch (error) {
      if (location.href === from) setOpeningError(error instanceof Error ? error.message : '未能新建作品，请重试。')
    } finally { openingLock.current = false; setCreating(false) }
  }
  function leaveStudio() {
    const target = backTarget.current || '/'
    if (target === '/') returnToBrief.current = true
    go(target)
  }

  const isWorkspace = path !== '/' && (path.startsWith('/p/') || studioTabs.some(l => l.path === path))
  const mode = needLogin || trial || path.startsWith('/p/') ? 'focus' : isWorkspace ? 'browse' : 'home'
  let content
  // One Suspense boundary stays mounted across routes, so a transition into a screen whose code is
  // still arriving keeps the current screen on view instead of flashing an empty page.
  const waiting = needLogin ? '正在准备登录…' : trial ? '正在打开作品…' : '正在打开工作区…'
  if (needLogin) content = <Login onDone={refreshHealth} />
  else if (trial) content = <TrialStudio key={trial.scope + '/' + trial.id} scope={trial.scope} id={trial.id}
      initialPrompt={seed?.id === trial.id ? seed.text : undefined} initialFiles={seed?.id === trial.id ? seed.files : undefined}
      onBack={leaveStudio} />
  else if (isWorkspace) content = <Workspace path={path} health={health} offline={offline} refresh={refreshHealth} />
  else content = <>
    <a className="skip-link" href="#main-content" onClick={e => { e.preventDefault(); main.current?.focus() }}>跳到主要内容</a>
    <main className="front-page" ref={main} id="main-content" tabIndex={-1}>
      <OceanHome localPreview={health?.offline} returnFocus={returnToBrief.current} onFocused={() => { returnToBrief.current = false }}
        onBegin={begin} opening={creating} error={openingError} />
    </main>
  </>
  return <OceanEnvironment mode={mode}><RouteBoundary resetKey={path}>
    <Suspense fallback={<main role="status" className="page route-loading"><ExpressiveLoader size={30} /><span>{waiting}</span></main>}>{content}</Suspense>
  </RouteBoundary></OceanEnvironment>
}
