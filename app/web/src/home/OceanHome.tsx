import { useEffect, useRef, useState, type FormEvent } from 'react'
import { assetUploadLimits } from '../../../shared/uploadLimits'
import { cutReviewFee, referenceFees } from '../trial/directorFees'
import HistoryMenu from './HistoryMenu'
import { Icon } from './Icon'
import { useOcean } from './OceanEnvironment'
import StudioTabs from '../StudioTabs'
import { useAnchoredPopover } from '../anchoredPopover'
import { triggerHaptic } from '../haptics'
import {
  getThemeScheme,
  getThemeSeed,
  setThemeScheme,
  setThemeSeed,
  THEME_CHANGE_EVENT,
  THEME_SCHEMES,
  THEME_SEEDS,
  type ThemeScheme,
  type ThemeSeed,
} from '../theme'

type HomeProps = {
  localPreview?: boolean
  returnFocus: boolean
  onFocused: () => void
  opening: boolean
  error: string
  /** Whatever she asks for, with any files she attached, becomes a new work. */
  onBegin: (text: string, files: File[]) => void
}

const starters = [
  ['探店种草', '咖啡馆早晨开门，暖光手冲特写，探店种草，两个镜头 10 秒'],
  ['新品特写', '桂花拿铁新品上市，桌面旋转光影特写，竖屏 10 秒'],
  ['旅行纪实', '海边黄昏散步，电影感慢镜头衔接空镜，15 秒'],
] as const

export default function OceanHome({ localPreview, returnFocus, onFocused, onBegin, opening, error }: HomeProps) {
  const { frosted, reduced, paused, togglePause, toggleFrost } = useOcean()
  const [text, setText] = useState('')
  const [files, setFiles] = useState<File[]>([])
  const [fileError, setFileError] = useState('')
  const [seed, setSeedState] = useState<ThemeSeed>(getThemeSeed)
  const [scheme, setSchemeState] = useState<ThemeScheme>(getThemeScheme)
  const fileInput = useRef<HTMLInputElement>(null)
  const briefInput = useRef<HTMLInputElement>(null)
  const composing = useRef(false)
  const compositionEnd = useRef(-Infinity)

  useEffect(() => {
    const sync = () => { setSeedState(getThemeSeed()); setSchemeState(getThemeScheme()) }
    window.addEventListener(THEME_CHANGE_EVENT, sync)
    return () => window.removeEventListener(THEME_CHANGE_EVENT, sync)
  }, [])

  useEffect(() => {
    if (returnFocus) {
      if (!window.matchMedia('(pointer:coarse)').matches) briefInput.current?.focus({ preventScroll: true })
      onFocused()
    }
  }, [returnFocus, onFocused])

  function begin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (opening || composing.current || Math.abs(event.timeStamp - compositionEnd.current) < 50) return
    triggerHaptic('confirm')
    onBegin(text.trim(), files)
  }

  function attach(picked: File[]) {
    const next = [...files, ...picked]
    if (next.length > 64) { setFileError('一次最多附 64 个文件。'); return }
    if (picked.some(f => f.size > assetUploadLimits.fileSize)) { setFileError('每个文件最大 64 MB。'); return }
    const totalBytes = next.reduce((sum, f) => sum + f.size, 0)
    if (totalBytes > assetUploadLimits.batchSize) { setFileError('本次上传文件总大小不能超过 192 MB，请分批添加。'); return }
    setFileError('')
    setFiles(next)
    triggerHaptic('tap')
    if (!window.matchMedia('(pointer:coarse)').matches) briefInput.current?.focus({ preventScroll: true })
  }

  // 外观设置用浏览器原生的弹出层：点别处、按 Esc 自动收起，焦点回到按钮
  const settingButton = useRef<HTMLButtonElement>(null)
  const seaOptions = useRef<HTMLElement>(null)
  useAnchoredPopover(seaOptions, settingButton)

  return <div className="ocean-home">
    <div className="sea-brand"><HistoryMenu /></div>
    <div className="sea-settings-wrap">
      <button ref={settingButton} type="button" className="history-button glass" aria-label="背景外观" popoverTarget="sea-options">
        <Icon name="sliders" />外观
      </button>
      <section ref={seaOptions} id="sea-options" className="sea-pop settings-pop glass" popover="auto" aria-label="背景外观">
        <h2>主题与外观</h2>
        <p className="sea-pop-label">动态色彩主题</p>
        <div className="sea-seed-row" role="group" aria-label="色彩主题">
          {THEME_SEEDS.map(item => (
            <button
              key={item.id}
              type="button"
              className={`sea-seed-btn is-${item.id}`}
              aria-pressed={seed === item.id}
              onClick={() => { triggerHaptic('toggle'); setThemeSeed(item.id) }}
            >
              <i className="sea-seed-dot" aria-hidden="true" />
              <span>{item.label}</span>
            </button>
          ))}
        </div>
        <p className="sea-pop-label">明暗模式</p>
        <div className="sea-scheme-group" role="group" aria-label="明暗模式">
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
        {reduced && <p className="sea-pop-note">已跟随系统「减弱动态效果」暂停背景动画。</p>}
        <div className="sea-setting-buttons">
          {!reduced && <button type="button" className="glass" onClick={() => { triggerHaptic('toggle'); togglePause() }}>
            <Icon name={paused ? 'play' : 'pause'} />
            {paused ? '恢复背景动画' : '暂停背景动画'}
          </button>}
          <button type="button" className="glass" aria-pressed={frosted} onClick={() => { triggerHaptic('toggle'); toggleFrost() }}>
            <Icon name="sun" />加深毛玻璃
          </button>
        </div>
        <a className="sea-credit" href="https://github.com/jiezi1234/character-ocean" target="_blank" rel="noreferrer" title="鱼群动画改编自开源项目 character-ocean">鱼群动画原作 ↗</a>
      </section>
    </div>
    <div className="sea-center">
      <p className="sea-eyebrow">AI 短片导演工作台</p>
      <h1 className="sea-create-headline" lang="en">What’s next?</h1>
      <form className="ocean-panel glass sea-search" onSubmit={begin}>
        <input ref={fileInput} className="sr-only" aria-label="选择图片或视频文件" tabIndex={-1} type="file" multiple
          accept="image/jpeg,image/png,image/webp,image/gif,image/heic,image/heif,.heic,.heif,video/mp4,video/webm,video/quicktime,.mov" onChange={e => {
            const picked = Array.from(e.currentTarget.files || [])
            e.currentTarget.value = ''
            if (picked.length) attach(picked)
          }} />
        <button className="sea-icon sea-attach" type="button" disabled={opening} aria-label="添加图片或视频" title="添加图片或视频" onClick={() => fileInput.current?.click()}><span aria-hidden="true">＋</span></button>
        <label className="sr-only" htmlFor="sea-brief">想做的视频</label>
        <input id="sea-brief" ref={briefInput} type="text" enterKeyHint="go" disabled={opening}
          onCompositionStart={() => { composing.current = true }}
          onCompositionEnd={e => { composing.current = false; compositionEnd.current = e.timeStamp }}
          placeholder="说说你想做什么视频…" maxLength={2000} value={text} onChange={e => setText(e.target.value)} autoComplete="off" />
        <button type="submit" className="sea-icon send-brief" disabled={opening} aria-label="开始创作" title="开始创作"
          aria-describedby={text.trim() || files.length ? 'sea-reference-note' : undefined}><Icon name="arrow" /></button>
      </form>
      {files.length > 0 ? <p className="sea-attached glass">
        <span>{files.length === 1 ? files[0].name : files.length + ' 个文件 · ' + files[0].name}</span>
        <button type="button" disabled={opening} onClick={() => { setFiles([]); setFileError('') }} aria-label={'移除已附的 ' + files.length + ' 个文件'}>移除</button>
      </p> : !text && !opening && <div className="sea-starters appear" aria-label="灵感示例">
        {starters.map(([label, sample]) => (
          <button key={label} type="button" className="sea-starter-chip" onClick={() => {
            triggerHaptic('tap')
            setText(sample)
            if (!window.matchMedia('(pointer:coarse)').matches) briefInput.current?.focus({ preventScroll: true })
          }}>{label}</button>
        ))}
      </div>}
      {(text.trim() || files.length > 0) && <p id="sea-reference-note" className="sea-reference-note">
        {localPreview ? '本地演练不扣费，可先看分镜和定调卡。' : '发送后先出文字分镜和定调卡，满意可直接开拍，也可先画参考图再拍。'}
      </p>}
      {fileError && <p className="sea-notice is-alert" role="alert">{fileError}</p>}
      {opening && <p className="sea-notice appear-late" role="status">正在新建作品…</p>}
      {error && <p className="sea-notice is-alert" role="alert">{error}</p>}
    </div>
    <StudioTabs active="/" />
  </div>
}
