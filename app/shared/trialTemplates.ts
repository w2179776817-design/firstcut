/** Single source of truth for video style template metadata shared by backend and frontend. */
export interface SharedTemplateMeta {
  readonly id: 'tandian' | 'tvc' | 'product' | 'brand' | 'promo' | 'mood'
  readonly name: string
  readonly summary: string
  readonly defaultDuration: number
  readonly shotLength: number
}

export const SHARED_TEMPLATES: readonly SharedTemplateMeta[] = [
  { id: 'tandian', name: '探店种草', summary: '第一视角逛店，节奏轻快', defaultDuration: 15, shotLength: 5 },
  { id: 'tvc', name: '剧情 TVC', summary: '有人物与情绪转折，电影质感', defaultDuration: 15, shotLength: 5 },
  { id: 'product', name: '产品质感大片', summary: '特写光影与材质细节', defaultDuration: 15, shotLength: 5 },
  { id: 'brand', name: '品牌宣传片', summary: '大气稳重的空间与人物', defaultDuration: 20, shotLength: 6 },
  { id: 'promo', name: '促销活动', summary: '节奏明快，突出活动与优惠', defaultDuration: 15, shotLength: 4 },
  { id: 'mood', name: '情绪氛围片', summary: '柔和留白，重在音乐与意境', defaultDuration: 15, shotLength: 6 },
] as const

export const SHARED_TEMPLATE_MAP = Object.fromEntries(SHARED_TEMPLATES.map(t => [t.id, t])) as Record<SharedTemplateMeta['id'], SharedTemplateMeta>
