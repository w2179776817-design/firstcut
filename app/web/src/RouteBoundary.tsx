import { Component, type ErrorInfo, type ReactNode } from 'react'
import { ShapeEmblem } from './shared/ExpressiveShapes'

// Chrome, Firefox and Safari word a failed dynamic import differently.
const chunkFailure = /dynamically imported module|Importing a module script failed|error loading dynamically imported module/i
const reloadStamp = 'studio.chunk-reload-at'

export function isChunkError(error: unknown) {
  return error instanceof Error && chunkFailure.test(error.message)
}

/** Allow one automatic reload per minute, so a missing file cannot cause a reload loop. */
function claimReload() {
  try {
    const last = Number(sessionStorage.getItem(reloadStamp)) || 0
    if (Date.now() - last < 60_000) return false
    sessionStorage.setItem(reloadStamp, String(Date.now()))
    return true
  } catch { return false }
}

type Props = { children: ReactNode; resetKey?: string }
type State = { error?: Error }

/**
 * Keeps a failed screen from blanking the whole app. A page opened before a release can ask for
 * code files that no longer exist; while online, one automatic reload fetches the new release.
 * Otherwise the screen offers a reload and a way home. Changing `resetKey` (the route) clears it.
 */
export default class RouteBoundary extends Component<Props, State> {
  state: State = {}

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(error, info.componentStack)
    if (isChunkError(error) && navigator.onLine && claimReload()) location.reload()
  }

  componentDidUpdate(previous: Props) {
    if (this.state.error && previous.resetKey !== this.props.resetKey) this.setState({ error: undefined })
  }

  render() {
    const { error } = this.state
    if (!error) return this.props.children
    const chunk = isChunkError(error)
    return <main className="page route-error" id="main-content">
      <section className="card stack" role="alert" aria-labelledby="route-error-title">
        <ShapeEmblem variant="clover" tone="tertiary">!</ShapeEmblem>
        <h1 id="route-error-title">{chunk ? '页面没有加载完整' : '这一页出了问题'}</h1>
        <p className="note">{chunk
          ? '可能刚发布了新版本，或者网络中断了。重新加载即可继续，已经保存到工作室的内容不受影响。'
          : '已经保存到工作室的内容不受影响。可以重新加载这一页，或者先回到首页。'}</p>
        <div className="row">
          <button type="button" className="btn primary" onClick={() => location.reload()}>重新加载</button>
          <a className="btn" href="#/">回到首页</a>
        </div>
      </section>
    </main>
  }
}
