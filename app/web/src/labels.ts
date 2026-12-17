import type { ShotKind, Stage } from './api'

export const STAGE_TEXT: Record<Stage, string> = {
  created: '准备中',
  analyzing: 'AI 看素材',
  concepts: '等你选创意',
  storyboarding: '正在出分镜',
  storyboard: '等你确认分镜',
  generating: '正在生成镜头',
  review_shots: '等你看镜头',
  assembling: '正在合成',
  done: '已完成',
  error: '出错了',
}

export const KIND_TEXT: Record<ShotKind, string> = {
  ai_first_frame: '原图变动态 · AI',
  ai_reference: '全新画面 · AI',
  local_motion: '原图推拉 · 免费',
  source_video: '视频片段 · 免费',
}

export const STEPS: { name: string; stages: Stage[] }[] = [
  { name: '看素材', stages: ['created', 'analyzing'] },
  { name: '选创意', stages: ['concepts'] },
  { name: '确认分镜', stages: ['storyboarding', 'storyboard'] },
  { name: '生成镜头', stages: ['generating', 'review_shots'] },
  { name: '合成成片', stages: ['assembling'] },
  { name: '完成', stages: ['done'] },
]
