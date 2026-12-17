import { useEffect, useRef, useState } from 'react'
import { api, AuthError, languageUnavailable, missingLanguageMessage, type Health } from '../api'
import { useAnchoredPopover } from '../anchoredPopover'
import { triggerHaptic } from '../haptics'
import { getThemeScheme, setThemeScheme, THEME_CHANGE_EVENT, THEME_SCHEMES, type ThemeScheme } from '../theme'

/** M3 Expressive Service Status & Theme Quick-Switch Popover. */
/** 右上角的服务状态。点按钮弹出详情，点别处、按 Esc 或滚动页面会自动收起。 */
export default function StatusPopover({ health, offline }: { health?: Health; offline: boolean }) {
  const panel = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  useAnchoredPopover(panel, trigger)
  const [signingOut, setSigningOut] = useState(false)
  const [error, setError] = useState('')
  const [scheme, setSchemeState] = useState<ThemeScheme>(getThemeScheme)

  useEffect(() => {
    const sync = () => setSchemeState(getThemeScheme())
    window.addEventListener(THEME_CHANGE_EVENT, sync)
    return () => window.removeEventListener(THEME_CHANGE_EVENT, sync)
  }, [])

  async function logout() {
    setSigningOut(true)
    setError('')
    try { await api.logout() }
    catch (e) {
      if (!(e instanceof AuthError)) {
        setError('退出未完成，请稍后重试。')
        setSigningOut(false)
        return
      }
    }
    window.location.reload()
  }
  const rehearsal = !!health?.offline && !offline
  const online = !!health?.xyqLoggedIn && !offline && !rehearsal
  const label = offline ? '连接异常' : !health ? '连接中' : rehearsal ? '离线演练' : health.xyqLoggedIn ? '服务在线' : '服务状态'
  const tone = offline ? 'bad' : online ? 'ok' : 'warn'
  return <div className="work-status">
    <button ref={trigger} type="button" className="status-trigger" popoverTarget="studio-status" onClick={() => triggerHaptic('tap')}>
      <i className={'status-dot is-' + tone} aria-hidden="true" />
      <span>{label}</span>
      <span className="sr-only">，查看连接详情</span>
    </button>
    <div ref={panel} id="studio-status" className="status-panel" popover="auto" role="region" aria-label="服务连接状态">
      <div className="status-rows">
        {offline ? <p>暂时无法连接工作室，网络恢复后会自动重连。</p> : !health ? <p>正在读取服务状态…</p> : rehearsal ? <p>当前工作室使用离线演练服务。</p> : <>
          <p><span>视频服务</span><b>{health.xyqLoggedIn ? '已连接' : '未连接'}</b></p>
          {health.balance !== undefined && <p className="status-balance"><span>可用积分</span><b>{health.balance}</b></p>}
          {languageUnavailable(health) ? <p>{missingLanguageMessage}</p> : <p><span>语言服务</span><b>{health.languageModel}</b></p>}
        </>}
      </div>
      <div className="status-scheme" role="group" aria-label="明暗外观">
        {THEME_SCHEMES.map(item => (
          <button
            key={item.id}
            type="button"
            aria-pressed={scheme === item.id}
            onClick={() => { triggerHaptic('toggle'); setThemeScheme(item.id) }}
          >
            {item.label}
          </button>
        ))}
      </div>
      {health?.passwordProtected && <button type="button" className="btn small status-logout" disabled={signingOut} onClick={logout}>退出登录</button>}
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  </div>
}
