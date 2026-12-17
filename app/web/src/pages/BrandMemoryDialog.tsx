import { useEffect, useId, useState, type FormEvent } from 'react'
import type { BrandMemory } from '../../../server/src/types'
import { request } from '../api'
import { triggerHaptic } from '../haptics'
import { ExpressiveLoader } from '../shared/ExpressiveShapes'
import SelectField from '../shared/SelectField'
import ProjectModal from './ProjectModal'

const textFields = [
  ['brand', '品牌或店名', 20],
  ['slogan', '常用口号', 40],
  ['endLine', '片尾文字', 40],
  ['visualTone', '品牌视觉风格', 200],
  ['forbiddenClaims', '应避免的表述', 200],
] as const

const preferences = [
  ['defaultGrade', '默认调色', {natural:'自然原色', warm_film:'暖调胶片', cool_cinema:'冷调电影', soft_mood:'柔和低饱和', vivid_promo:'鲜艳', bw_art:'黑白'}],
  ['defaultTransition', '默认转场', {cut:'硬切', dissolve:'叠化', smooth:'平滑转场', whip:'甩镜'}],
  ['defaultCaptionStyle', '默认字幕', {cinema:'电影衬线', bold:'醒目黑体', editorial:'杂志风格', kinetic:'动感字幕', minimal_tag:'极简底条'}],
  ['exportQuality', '默认导出画质', {'720p':'720p', '1080p':'1080p'}],
] as const

export default function BrandMemoryDialog({onClose}: {onClose:()=>void}) {
  const prefix = useId()
  const formId = prefix + 'form'
  const [memory, setMemory] = useState<BrandMemory>()
  const [prefValues, setPrefValues] = useState<Record<string, string>>({})
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    request<BrandMemory>('GET', '/api/brand-memory', undefined, {signal:controller.signal})
      .then(value => {
        if (!controller.signal.aborted) {
          setMemory(value)
          setPrefValues(Object.fromEntries(preferences.map(([key]) => [key, value[key] ?? ''])))
        }
      })
      .catch(e => { if (!controller.signal.aborted) setError(e.message) })
    return () => controller.abort()
  }, [])

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!memory || saving) return
    const fields = new FormData(event.currentTarget)
    const values = Object.fromEntries([...fields].filter(([,value]) => value !== ''))
    setSaving(true)
    setError('')
    triggerHaptic('tap')
    try {
      await request('PUT', '/api/brand-memory', {...values, safeZone:fields.has('safeZone'), expectedUpdatedAt:memory.updatedAt})
      triggerHaptic('confirm')
      onClose()
    } catch (e) {
      setError((e as Error).message)
      setSaving(false)
    }
  }

  return <ProjectModal title="品牌记忆" onClose={onClose} busy={saving}>
    {memory ? <>
      <form id={formId} className="stack" onSubmit={save}>
        <p className="note">整个工作室共用这些设置，在创作室编排新分镜与片尾时自动生效。</p>
        <fieldset className="field-grid" disabled={saving}>
          <legend>品牌资料</legend>
          <div className="stack brand-fieldset-body">
            {textFields.map(([key,label,max]) => <div className="field" key={key}>
              <label htmlFor={prefix+key}>{label}</label>
              <input id={prefix+key} className="input" name={key} defaultValue={memory[key]} maxLength={max}/>
            </div>)}
          </div>
        </fieldset>
        <fieldset className="field-grid" disabled={saving}>
          <legend>项目后期偏好</legend>
          <div className="stack brand-fieldset-body">
            {preferences.map(([key,label,choices]) => <div className="field" key={key}>
              <label htmlFor={prefix+key}>{label}</label>
              <SelectField
                id={prefix+key}
                name={key}
                title={label}
                ariaLabel={label}
                disabled={saving}
                value={prefValues[key] ?? ''}
                onChange={next => setPrefValues(prev => ({ ...prev, [key]: next }))}
                options={[{ value: '', label: '使用项目默认值' }, ...Object.entries(choices).map(([value, name]) => ({ value, label: name }))]}
              />
            </div>)}
            <div className="row"><input id={prefix+'safe'} name="safeZone" type="checkbox" defaultChecked={memory.safeZone}/>
              <label htmlFor={prefix+'safe'}>字幕避开竖屏平台遮挡区</label></div>
          </div>
        </fieldset>
      </form>
      <footer>
        <button className="btn" type="button" disabled={saving} onClick={onClose}>取消</button>
        <button className="btn primary" type="submit" form={formId} disabled={saving}>{saving ? '正在保存…' : '保存品牌记忆'}</button>
      </footer>
    </> : !error && <p className="row" role="status"><ExpressiveLoader size={24} /><span>正在读取品牌记忆…</span></p>}
    {error && <p className="error" role="alert">{error}</p>}
  </ProjectModal>
}
