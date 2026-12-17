import { startTransition } from 'react'
import { flushSync } from 'react-dom'
import { studioTabs } from './StudioTabs'
import { readTrialRoute } from './trial/route'

/**
 * 界面切换的方向，决定新内容从哪边进来：
 * forward/back 是导航切换，deeper/shallower 是进出项目详情，open/close 是进出创作工作室。
 */
export type Motion = 'forward' | 'back' | 'deeper' | 'shallower' | 'open' | 'close'

const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches

/**
 * 用浏览器的视图过渡（View Transitions）配合 M3 Expressive 弹簧物理包住一次界面切换：
 * 海洋背景和主导航留在原地，选中的导航指示器弹性滑到新位置，内容层按空间方向自然过渡。
 * 浏览器不支持、页面在后台、或用户开了“减少动态效果”时，直接切换，不做动画。
 * 进出创作工作室不做视图过渡：截取整页（含海洋画布）在中低端安卓上会明显卡顿，
 * 而且工作室版面与首页完全不同，过渡只会让画面先跳一下。改用 React 的过渡更新：
 * 新页面的代码准备好之前继续显示原页面，不会中间闪一帧空白。
 */
export function transition(update: () => void, motion: Motion) {
  if (motion === 'open' || motion === 'close') { startTransition(update); return }
  if (!document.startViewTransition || reducedMotion() || document.hidden) { update(); return }
  const root = document.documentElement
  root.dataset.motion = motion
  const vt = document.startViewTransition(() => flushSync(update))
  vt.ready.catch(() => {})
  vt.finished.catch(() => {}).finally(() => { if (root.dataset.motion === motion) delete root.dataset.motion })
}

/** 等元素的收起动画放完再执行（比如关掉弹窗后再把它从页面上移除）；没有动画就立刻执行 */
export function afterExit(el: Element, done: () => void) {
  if (typeof el.getAnimations !== 'function') { done(); return }
  // 连同遮罩（::backdrop）一起等；一直循环的动画（比如转圈）不算
  const running = el.getAnimations({ subtree: true }).filter(animation => animation.effect?.getComputedTiming().iterations !== Infinity)
  void Promise.allSettled(running.map(animation => animation.finished)).then(done)
}

const tabIndex = (path: string) => studioTabs.findIndex(tab => tab.path === path.split('?')[0])

/** 两个地址之间该用哪种方向 */
export function motionBetween(from: string, to: string): Motion {
  const isTrialFrom = Boolean(readTrialRoute(from)), isTrialTo = Boolean(readTrialRoute(to))
  if (!isTrialFrom && isTrialTo) return 'open'
  if (isTrialFrom && !isTrialTo) return 'close'
  const a = tabIndex(from), b = tabIndex(to)
  if (a >= 0 && b >= 0) return b >= a ? 'forward' : 'back'
  return b < 0 ? 'deeper' : 'shallower'
}
