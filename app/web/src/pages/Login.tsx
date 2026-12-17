import { useState, type FormEvent } from 'react'
import { api } from '../api'
import { triggerHaptic } from '../haptics'
import { Icon } from '../home/Icon'
import { ShapeEmblem } from '../shared/ExpressiveShapes'
import './login.css'

export default function Login({ onDone }: { onDone: () => void }) {
  const [pw, setPw] = useState('')
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (busy) return
    setErr('')
    setBusy(true)
    try { await api.login(pw); triggerHaptic('confirm'); onDone() }
    catch (e) { triggerHaptic('warn'); setErr((e as Error).message) }
    finally { setBusy(false) }
  }
  return <main className="login-spread">
    <form className="login-form glass stack" onSubmit={submit}>
      <div className="login-crest">
        <ShapeEmblem variant="sunny"><Icon name="waves" size={20} /></ShapeEmblem>
        <div className="wordmark"><b lang="en">Firstcut</b></div>
      </div>
      <h1>进入工作室</h1>
      <p className="login-sub">输入共享工作室访问口令，继续创作与审阅短片。</p>
      <label className="field">访问密码<input className="input" type="password" autoComplete="current-password" value={pw} onChange={e => setPw(e.target.value)} required /></label>
      {err && <p className="error" role="alert">{err}</p>}
      <button type="submit" disabled={busy} className="btn primary">{busy ? '正在验证…' : '进入工作室'} <span aria-hidden="true">↗</span></button>
    </form>
  </main>
}
