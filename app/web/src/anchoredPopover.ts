import { useEffect, type RefObject } from 'react'

const anchored = () => typeof CSS !== 'undefined' && CSS.supports('position-area: block-end')

/**
 * 挂在按钮下方的弹出层（popover）。支持 CSS 锚点定位的浏览器由样式表负责位置；
 * 其余浏览器在打开前按按钮位置算好（右边对齐、放在下方），并在页面滚动或窗口变化时收起，
 * 免得面板和按钮分开。
 */
export function useAnchoredPopover(panel: RefObject<HTMLElement | null>, trigger: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const el = panel.current, button = trigger.current
    if (!el || !button) return
    const close = () => el.hidePopover()
    const stopFollowing = () => { removeEventListener('scroll', close); removeEventListener('resize', close) }
    const place = (event: Event) => {
      if ((event as ToggleEvent).newState !== 'open') { stopFollowing(); return }
      if (anchored()) return
      const t = button.getBoundingClientRect(), width = parseFloat(getComputedStyle(el).width) || 240, edge = 8
      el.style.left = Math.min(Math.max(edge, t.right - width), innerWidth - width - edge) + 'px'
      el.style.top = t.bottom + 8 + 'px'
      addEventListener('scroll', close, { passive: true })
      addEventListener('resize', close)
    }
    el.addEventListener('beforetoggle', place)
    return () => { el.removeEventListener('beforetoggle', place); stopFollowing() }
  }, [panel, trigger])
}
