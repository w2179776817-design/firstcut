export type StatusTone = 'ok' | 'warn' | 'bad' | 'neutral'

const okSet = new Set(['ready', 'done', '已完成', '已采用', '完成', '服务在线'])
const warnSet = new Set(['working', 'paused', 'submitting', 'generating', 'retrieving', 'unknown', 'analyzing', 'storyboarding', 'assembling', 'concepts', 'storyboard', 'review_shots', '进行中', '制作中', '等待在线服务', '待处理', '待核对', '等你选创意', '请确认分镜', '检查镜头', '合成成片', '离线演练'])
const badSet = new Set(['failed', 'error', 'interrupted', '失败', '出错了', '启动失败', '提交中断', '连接异常'])

export function statusTone(value?: string): StatusTone {
  if (!value) return 'neutral'
  if (okSet.has(value)) return 'ok'
  if (badSet.has(value)) return 'bad'
  if (warnSet.has(value)) return 'warn'
  return 'neutral'
}

export default function StatusBadge({ label, tone, className = '' }: { label: string; tone?: StatusTone; className?: string }) {
  const resolved = tone ?? statusTone(label)
  return (
    <span className={`status-badge is-${resolved}${className ? ' ' + className : ''}`}>
      <i className="status-dot-mark" aria-hidden="true" />
      <span>{label}</span>
    </span>
  )
}
