import { useEffect, useRef, useState } from 'react'
import { Icon, type IconName } from './home/Icon'
import { triggerHaptic } from './haptics'
import './studio-tabs.css'

export const studioTabs: readonly { path: string; label: string; icon: IconName }[] = [
  { path: '/', label: '首页', icon: 'home' },
  { path: '/projects', label: '项目', icon: 'projects' },
  { path: '/assets', label: '素材库', icon: 'assets' },
  { path: '/music', label: '音乐库', icon: 'music' },
]

function isTextEntry(el: Element | null): boolean {
  if (el instanceof HTMLTextAreaElement) return !el.disabled && !el.readOnly
  if (el instanceof HTMLInputElement) {
    return !el.disabled && !el.readOnly && !/^(button|checkbox|color|file|hidden|image|radio|range|reset|submit)$/i.test(el.type)
  }
  return el instanceof HTMLElement && el.isContentEditable
}

/** Hides the fixed mobile bottom nav while the on-screen keyboard is active so it never covers focused inputs. */
function useMobileKeyboardHidden() {
  const [hidden, setHidden] = useState(false)
  useEffect(() => {
    let lastWidth = window.innerWidth
    let maxHeight = window.visualViewport?.height ?? window.innerHeight
    let blurTimer: number | undefined
    const sync = () => {
      const vw = window.innerWidth
      if (vw >= 840) { setHidden(false); return }
      const vh = window.visualViewport?.height ?? window.innerHeight
      if (Math.abs(vw - lastWidth) > 80) { lastWidth = vw; maxHeight = vh }
      else if (vh > maxHeight) maxHeight = vh
      const nativeOpen = document.documentElement.dataset.keyboard === '1'
      const focused = isTextEntry(document.activeElement)
      const shrunk = maxHeight - vh >= 120
      const coarse = window.matchMedia('(pointer: coarse)').matches
      setHidden(nativeOpen || (focused && (coarse || shrunk || vh <= 520)))
    }
    const onFocusIn = () => { if (blurTimer) { clearTimeout(blurTimer); blurTimer = undefined } sync() }
    const onFocusOut = () => { if (blurTimer) clearTimeout(blurTimer); blurTimer = window.setTimeout(sync, 120) }
    sync()
    document.addEventListener('focusin', onFocusIn, true)
    document.addEventListener('focusout', onFocusOut, true)
    window.addEventListener('resize', sync)
    window.visualViewport?.addEventListener('resize', sync)
    return () => {
      if (blurTimer) clearTimeout(blurTimer)
      document.removeEventListener('focusin', onFocusIn, true)
      document.removeEventListener('focusout', onFocusOut, true)
      window.removeEventListener('resize', sync)
      window.visualViewport?.removeEventListener('resize', sync)
    }
  }, [])
  return hidden
}

export default function StudioTabs({ active }: { active: string }) {
  const hidden = useMobileKeyboardHidden()
  const navRef = useRef<HTMLElement>(null)
  useEffect(() => {
    if (navRef.current) navRef.current.inert = hidden
  }, [hidden])
  return (
    <nav ref={navRef} aria-label="主导航" aria-hidden={hidden || undefined} data-hidden={hidden ? '1' : undefined} className="studio-tabs">
      {studioTabs.map(({ path, label, icon }) => {
        const isCurrent = path === active
        return (
          <a
            key={path}
            href={'#' + path}
            aria-current={isCurrent ? 'page' : undefined}
            onClick={() => { if (!isCurrent) triggerHaptic('tap') }}
          >
            <span className="nav-icon-pill" aria-hidden="true">
              <Icon name={icon} filled={isCurrent} size={20} />
            </span>
            <span className="nav-label">{label}</span>
          </a>
        )
      })}
    </nav>
  )
}
