import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import type { ProjectView, RevisionPlan } from '../api'
import './revision.css'
import { Icon } from '../home/Icon'
import { ExpressiveLoader } from '../shared/ExpressiveShapes'
import { triggerHaptic } from '../haptics'
import { afterExit } from '../transitions'

type Props = {
  previewRevision: (id:string,text:string)=>Promise<RevisionPlan>
  projectId: string
  initialRequest: string
  confirm: (plan:RevisionPlan) => Promise<ProjectView | undefined>
  onClose: () => void
}

export default function RevisionDialog({projectId,previewRevision,initialRequest,confirm,onClose}:Props) {
  const headingId=useId()
  const dialog=useRef<HTMLDialogElement>(null)
  const heading=useRef<HTMLHeadingElement>(null)
  const input=useRef<HTMLTextAreaElement>(null)
  const [request,setRequest]=useState(initialRequest)
  const [plan,setPlan]=useState<RevisionPlan>()
  const [loading,setLoading]=useState(Boolean(initialRequest))
  const [confirming,setConfirming]=useState(false)
  const [error,setError]=useState('')
  const submitting=useRef(false)
  const firstPreview=useRef<Promise<RevisionPlan> | undefined>(undefined)

  useLayoutEffect(()=>{
    const node=dialog.current
    if (!node || node.open) return
    node.showModal()
    if (!initialRequest && !window.matchMedia('(max-width: 759px)').matches) input.current?.focus({preventScroll:true})
    else heading.current?.focus({preventScroll:true})
  },[initialRequest])
  useEffect(()=>{
    const viewport=window.visualViewport, node=dialog.current
    if (!viewport || !node) return
    const syncKeyboard=()=>{
      const inset=document.activeElement===input.current && viewport.scale===1
        ? Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop)
        : 0
      node.style.setProperty('--revision-keyboard-inset',inset+'px')
    }
    viewport.addEventListener('resize',syncKeyboard)
    viewport.addEventListener('scroll',syncKeyboard)
    node.addEventListener('focusin',syncKeyboard)
    return ()=>{
      viewport.removeEventListener('resize',syncKeyboard)
      viewport.removeEventListener('scroll',syncKeyboard)
      node.removeEventListener('focusin',syncKeyboard)
    }
  },[])
  useEffect(()=>{
    if(!initialRequest) return
    let listening=true
    firstPreview.current ??= previewRevision(projectId,initialRequest)
    firstPreview.current.then(
      next=>{if(listening) setPlan(next)},
      problem=>{if(listening) setError((problem as Error).message)},
    ).finally(()=>{if(listening) setLoading(false)})
    return ()=>{listening=false}
  },[projectId,initialRequest,previewRevision])
  useEffect(()=>{if(plan) heading.current?.focus({preventScroll:true})},[plan])
  useEffect(()=>{
    const node=dialog.current
    if(node) node.setAttribute('closedby', confirming ? 'closerequest' : 'any')
  },[confirming])

  async function preview(event:FormEvent) {
    event.preventDefault()
    if(!request.trim() || submitting.current || loading) return
    submitting.current=true
    triggerHaptic('tap')
    setError('')
    setLoading(true)
    try {setPlan(await previewRevision(projectId,request.trim()))}
    catch(e) {setError((e as Error).message)}
    finally {submitting.current=false;setLoading(false)}
  }
  async function apply() {
    if(!plan || submitting.current) return
    submitting.current=true
    triggerHaptic('toggle')
    setConfirming(true)
    setError('')
    try {
      if(!await confirm(plan)) throw new Error('项目正在保存，请稍后再确认。')
      triggerHaptic('confirm')
      dialog.current?.close()
    } catch(e) {setError((e as Error).message)}
    finally {submitting.current=false;setConfirming(false)}
  }
  return <dialog className="revision-dialog" ref={dialog} aria-labelledby={headingId}
    onClick={event=>{if(!confirming && event.target===event.currentTarget) dialog.current?.close()}}
    onCancel={event=>{if(confirming) event.preventDefault()}} onClose={event=>afterExit(event.currentTarget,onClose)}>
    <header><h2 ref={heading} id={headingId} tabIndex={-1} autoFocus>{plan ? '确认改片清单' : '一句话改片'}</h2>
      <button className="revision-close" type="button" aria-label="关闭改片窗口" disabled={confirming} onClick={()=>dialog.current?.close()}><Icon name="close" size={18}/></button>
    </header>
    {plan ? <>
      <div className="revision-body">
        <p className="revision-quote">{plan.request}</p>
        <ol className="revision-changes">{plan.changes.map((change,i)=><li key={i}>
          <div className="revision-change-title"><h3>{change.label}</h3><span>{change.deferredCredits ? '本次 0 · 生成约 '+change.deferredCredits+' 积分' : change.credits+' 积分'}</span></div>
          <dl><dt>当前</dt><dd>{change.before}</dd><dt>改为</dt><dd>{change.after}</dd></dl>
        </li>)}</ol>
        <p className="revision-hint">{plan.stage==='storyboard' ? '其余分镜按原稿保留。' : '其余镜头保留原有画面。'}</p>
        {confirming && <p role="status" className="revision-hint row"><ExpressiveLoader size={22} /><span>正在提交这份清单…</span></p>}
        {error && <p className="revision-error" role="alert">{error}</p>}
      </div>
      <footer className="revision-review-footer">
        <div className="revision-cost"><strong>本次预计 {plan.estimatedCredits} 积分</strong>
          {plan.deferredCredits>0 && <span>生成所改镜头约 {plan.deferredCredits} 积分</span>}
        </div>
        <div className="revision-actions"><button type="button" disabled={confirming} onClick={()=>{
        setPlan(undefined);setError('')
        requestAnimationFrame(()=>input.current?.focus())
      }}>修改要求</button>
        <button type="button" disabled={confirming} onClick={()=>dialog.current?.close()}>取消</button>
        <button type="button" className="revision-primary" disabled={confirming} onClick={()=>void apply()}>
          {confirming ? '提交中…' : '确认修改 · '+plan.estimatedCredits+' 积分'}
        </button></div>
      </footer>
    </> : <form onSubmit={preview}>
      <div className="revision-body">
        <label className="revision-input">你想改哪里？<textarea ref={input} rows={3} maxLength={2000}
          placeholder="例如：交换第1和第2镜，全片换暖调胶片，导出1080p" value={request} readOnly={loading} onChange={event=>{setRequest(event.target.value);setError('')}}/></label>
        {loading && <p className="revision-hint row" role="status"><ExpressiveLoader size={22} /><span>正在核对镜头和预计积分…</span></p>}
        {error && <p className="revision-error" role="alert">{error}</p>}
      </div>
      <footer className="revision-compose-footer"><button type="button" onClick={()=>dialog.current?.close()}>取消</button>
        <button type="submit" className="revision-primary" disabled={loading || !request.trim()}>{loading ? '正在预览…' : '预览修改'}</button>
      </footer>
    </form>}
  </dialog>
}
