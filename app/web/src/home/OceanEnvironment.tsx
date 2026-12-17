import { createContext, lazy, Suspense, useContext, useEffect, useState, type ReactNode } from 'react'
import { useMedia } from '../navigation'

const OceanCanvas = lazy(() => import('./OceanCanvas'))

export function preference(key: string) { try { return localStorage.getItem('studio.ocean.' + key) } catch { return null } }
export function storePreference(key: string, value: string) { try { localStorage.setItem('studio.ocean.' + key, value) } catch { /* Private storage is optional. */ } }

function usePreferences() {
  const reduced = useMedia('(prefers-reduced-motion: reduce)')
  const [frosted, setFrosted] = useState(() => preference('frosted') === 'yes')
  const [inspecting, setInspecting] = useState(false)
  const [paused, setPaused] = useState(() => preference('pause') === 'yes')
  return {
    reduced, frosted, paused, inspecting, setInspecting,
    toggleFrost() { setFrosted(!frosted); storePreference('frosted', !frosted ? 'yes' : 'no') },
    togglePause() { setPaused(!paused); storePreference('pause', !paused ? 'yes' : 'no') },
  }
}

const OceanContext = createContext<ReturnType<typeof usePreferences> | null>(null)
export function useOcean() {
  const value = useContext(OceanContext)
  if (!value) throw new Error('OceanEnvironment is required')
  return value
}

/**
 * Ambient ink-ocean backdrop.
 * Only mounts the canvas on the Home screen so Workspace and Studio carry zero canvas memory
 * or idle main-thread cost while keeping the calm porcelain backdrop seamless.
 */
export function OceanEnvironment({ mode, children }: { mode: 'home' | 'browse' | 'focus'; children: ReactNode }) {
  const sea = usePreferences()
  useEffect(() => {
    document.documentElement.dataset.frosted = sea.frosted ? 'strong' : 'soft'
  }, [sea.frosted])
  return <OceanContext.Provider value={sea}>
    <div className="sea-stage" data-mode={mode} aria-hidden="true">
      {mode === 'home' && <Suspense fallback={null}>
        <OceanCanvas mode="home" playing={!sea.paused && !sea.reduced && !sea.inspecting} />
      </Suspense>}
      <div className="sea-glow" />
    </div>
    {children}
  </OceanContext.Provider>
}
