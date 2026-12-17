import { useEffect, useRef, useState } from 'react'
import { projectData, projectHref, requestId, type ProjectSummary } from '../pages/projectData'
import type { Asset } from '../api'
import { triggerHaptic } from '../haptics'
import { ExpressiveLoader, WavyProgress } from '../shared/ExpressiveShapes'
import SelectField from '../shared/SelectField'
import ProjectModal from '../pages/ProjectModal'

/** The studio copies at most 8 library files per request; larger selections go in several batches. */
const batchSize = 8

export default function LibraryToProject({assets,onClose}:{assets:Asset[];onClose:(copied:boolean)=>void}) {
  const [list,setList]=useState<ProjectSummary[]>()
  const [projectId,setProjectId]=useState('')
  const [error,setError]=useState('')
  const [busy,setBusy]=useState(false)
  const [copied,setCopied]=useState(0)
  const [done,setDone]=useState(false)
  const lock=useRef(false)
  // One request id per batch, kept across retries, so a repeated click never copies a batch twice.
  const tokens=useRef<string[]>([])
  const active=useRef(false)
  const destination=list?.find(p=>p.id===projectId)
  const batches=Array.from({length:Math.ceil(assets.length/batchSize)},(_,i)=>assets.slice(i*batchSize,(i+1)*batchSize).map(a=>a.id))
  const names=assets.slice(0,3).map(a=>'「'+a.originalName+'」').join('')+(assets.length>3?' 等 '+assets.length+' 份':'')
  useEffect(()=>{
    active.current=true
    projectData.list().then(items=>{if(active.current)setList(items)}).catch(e=>{if(active.current)setError(e.message)})
    return ()=>{active.current=false}
  },[])
  async function confirm() {
    if(lock.current||!destination)return
    lock.current=true;setBusy(true);setError('');triggerHaptic('tap')
    if(tokens.current.length!==batches.length)tokens.current=batches.map(()=>requestId())
    try {
      for(let i=0;i<batches.length;i++){
        await projectData.importLibrary(destination.id,batches[i],tokens.current[i])
        if(active.current)setCopied(Math.min(assets.length,(i+1)*batchSize))
      }
      if(active.current){triggerHaptic('confirm');setDone(true)}
    } catch(e) { if(active.current)setError((e as Error).message) }
    finally {lock.current=false;if(active.current)setBusy(false)}
  }
  return <ProjectModal title={done?'已加入项目':'将素材加入项目'} onClose={()=>onClose(done)} busy={busy}>
    {done && destination ? <><p>已将 {names} 复制到「{destination.title}」。</p>
      <footer><a className="btn primary" href={projectHref(destination.id)}>打开项目</a></footer></>
      : <><div className="field"><label htmlFor="library-project">目标项目</label>
        <SelectField
          id="library-project"
          title="选择目标项目"
          ariaLabel="目标项目"
          disabled={busy || !list?.length}
          value={projectId}
          placeholder="请选择项目"
          onChange={next => { setProjectId(next); tokens.current = [] }}
          options={[{ value: '', label: '请选择项目' }, ...(list ?? []).map(p => ({ value: p.id, label: p.title, description: '编号 ' + p.id.slice(-6) }))]}
        /></div>
        {!list && !error && <p className="note row" role="status"><ExpressiveLoader size={22} /><span>正在读取项目目录…</span></p>}
        {list?.length===0 && <p className="note">还没有项目。在首页说说想做什么视频，就会新建一件作品。</p>}
        <p className="note">将复制 {names}。素材库里的原文件不变。</p>
        {busy && batches.length>1 && <div className="note row" role="status"><WavyProgress value={(copied/assets.length)*100} label="复制进度" /><span>正在复制 {copied} / {assets.length} 份…</span></div>}
        {/* The button names the destination, so choosing a project and pressing it is the whole confirmation. */}
        <footer><button className="btn primary" disabled={busy||!destination} onClick={()=>void confirm()}>{destination ? (assets.length>1 ? '复制 '+assets.length+' 份到「'+destination.title+'」' : '复制到「'+destination.title+'」') : '先选择目标项目'}</button></footer>
      </>}
    {error && <p className="error" role="alert">{error}</p>}
  </ProjectModal>
}
