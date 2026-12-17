// 导演模板：每种视频类型一份"拍摄说明书"。新增类型只需要在这里加一项。
import { SHARED_TEMPLATE_MAP } from '../../shared/trialTemplates.js'

export interface Beat {
  name: string
  /** 这一段要表达什么 */
  intent: string
  /** 适合放什么类别的素材 */
  prefer: string[]
}

export interface Template {
  id: string
  name: string
  description: string
  examples: string[]
  keywords: string[]
  defaultDuration: number
  /** 画面风格，会写进每个镜头的提示词 */
  look: string
  /** 镜头语言 */
  camera: string
  /** 声音设计 */
  sound: string
  beats: Beat[]
  /** AI 镜头的常用时长（秒） */
  shotLength: number
  /** 剩下的素材用什么方式出场 */
  leftover: 'flash' | 'grid'
  /** 字幕样式：cinema = 电影感宋体；bold = 醒目黑体 */
  captionStyle: 'cinema' | 'bold'
}

export const TEMPLATES: Template[] = [
  {
    id: 'tandian',
    name: '探店种草',
    description: '第一视角带观众逛店，节奏轻快，突出招牌和环境',
    examples: ['带大家逛一家藏在庭院里的茶馆，突出茶点和环境', '火锅店探店，重点拍毛肚和锅底'],
    keywords: ['探店', '带大家', '逛', '打卡', '种草', '推荐', '必吃', '宝藏'],
    defaultDuration: SHARED_TEMPLATE_MAP.tandian.defaultDuration,
    look: '真实质感，暖色调自然光，色彩通透，像高质量的生活方式短视频',
    camera: '手持稳定器跟拍的第一视角，推进、环绕、跟随为主，节奏轻快',
    sound: '轻快的流行背景音乐，配合店内环境音（餐具声、倒水声、交谈声），无人声旁白',
    beats: [
      { name: '开场钩子', intent: '一眼抓住人：门头或最诱人的画面', prefer: ['门头', '人物', '菜品'] },
      { name: '进店环境', intent: '带观众走进店里，感受氛围', prefer: ['环境', '门头'] },
      { name: '招牌产品', intent: '最值得点的东西，特写', prefer: ['菜品', '产品'] },
      { name: '细节和体验', intent: '品尝、倒茶、动手的瞬间', prefer: ['细节', '人物', '菜品'] },
      { name: '结尾种草', intent: '满足的表情或全景，让人想去', prefer: ['人物', '环境'] },
    ],
    shotLength: 5,
    leftover: 'flash',
    captionStyle: 'bold',
  },
  {
    id: 'tvc',
    name: '剧情 TVC',
    description: '有人物、有情绪转折的电视广告短片，电影质感',
    examples: ['做一条有反转的剧情广告，像电视广告那样', '忙碌的上班族走进店里，被一壶茶治愈'],
    keywords: ['剧情', '故事', '反转', 'tvc', 'TVC', '广告片', '微电影', '电视广告', '情节'],
    defaultDuration: SHARED_TEMPLATE_MAP.tvc.defaultDuration,
    look: '电影感，35mm 胶片质感，浅景深，有明确的色调变化（情绪低落时偏冷，转折后变暖）',
    camera: '电影镜头语言：远景交代、特写传情，慢推、拉远、慢动作',
    sound: '有情绪起伏的电影配乐和环境音效，无旁白',
    beats: [
      { name: '困境', intent: '主角的问题或情绪低谷', prefer: ['人物'] },
      { name: '相遇', intent: '主角遇到这家店 / 这个产品', prefer: ['门头', '环境', '人物'] },
      { name: '体验', intent: '产品带来的改变，用细节表现', prefer: ['菜品', '产品', '细节'] },
      { name: '情绪高潮', intent: '主角被打动的瞬间，特写', prefer: ['人物'] },
      { name: '落版', intent: '安静的收尾画面，留出品牌位置', prefer: ['环境', '产品'] },
    ],
    shotLength: 5,
    leftover: 'grid',
    captionStyle: 'cinema',
  },
  {
    id: 'product',
    name: '产品质感大片',
    description: '单个产品的高级感特写，光影和质感是主角',
    examples: ['茶点盘的高级感特写', '新品上市，拍出高级感'],
    keywords: ['产品', '质感', '大片', '特写', '新品', '高级感', '上市'],
    defaultDuration: SHARED_TEMPLATE_MAP.product.defaultDuration,
    look: '高端广告质感，微距镜头，浅景深，戏剧化的侧光与轮廓光，干净的背景',
    camera: '极慢的推进、环绕、升降，慢动作展示细节',
    sound: '简洁高级的电子或钢琴配乐，配合精致的质感音效',
    beats: [
      { name: '悬念', intent: '局部特写，不急着露全貌', prefer: ['细节', '产品'] },
      { name: '全貌', intent: '产品完整亮相', prefer: ['产品', '菜品'] },
      { name: '质感细节', intent: '材质、纹理、动态（热气、水流）', prefer: ['细节', '产品', '菜品'] },
      { name: '定格', intent: '最美的角度停住', prefer: ['产品', '菜品'] },
    ],
    shotLength: 5,
    leftover: 'grid',
    captionStyle: 'cinema',
  },
  {
    id: 'brand',
    name: '品牌宣传片',
    description: '门店或企业的形象片，大气、有格调',
    examples: ['给我们店做一条品牌宣传片', '企业形象片，大气一点'],
    keywords: ['品牌', '宣传片', '形象', '企业', '介绍', '理念'],
    defaultDuration: SHARED_TEMPLATE_MAP.brand.defaultDuration,
    look: '大气稳重，高级灰与暖光，构图讲究，像品牌纪录片',
    camera: '航拍感的大景、稳定的滑轨移动、人物与空间的关系',
    sound: '大气的弦乐或钢琴配乐，环境音点缀，无旁白',
    beats: [
      { name: '空间', intent: '门店或场所的整体气质', prefer: ['门头', '环境'] },
      { name: '匠心', intent: '制作过程、细节、用心', prefer: ['细节', '产品'] },
      { name: '人', intent: '服务的人与被服务的人', prefer: ['人物'] },
      { name: '产品', intent: '代表作', prefer: ['产品', '菜品'] },
      { name: '收尾', intent: '回到空间，留下印象', prefer: ['环境', '门头'] },
    ],
    shotLength: 6,
    leftover: 'grid',
    captionStyle: 'cinema',
  },
  {
    id: 'promo',
    name: '促销活动',
    description: '节日、团购、限时优惠，节奏快、信息清楚',
    examples: ['双十二团购活动，99 元双人套餐', '周年庆全场八折'],
    keywords: ['活动', '促销', '优惠', '团购', '节日', '打折', '限时', '套餐', '周年', '元'],
    defaultDuration: SHARED_TEMPLATE_MAP.promo.defaultDuration,
    look: '明亮饱和，热闹有节日感，画面干净，留出放文字信息的位置',
    camera: '快速推进、甩镜转场、卡点切换',
    sound: '节奏强、有鼓点的欢快音乐，配合转场音效',
    beats: [
      { name: '抓眼球', intent: '最诱人的画面快速出现', prefer: ['菜品', '产品'] },
      { name: '内容展示', intent: '优惠里包含什么', prefer: ['菜品', '产品', '价格'] },
      { name: '氛围', intent: '热闹、人多、值得', prefer: ['环境', '人物'] },
      { name: '行动号召', intent: '提醒赶紧来', prefer: ['门头', '价格'] },
    ],
    shotLength: 4,
    leftover: 'flash',
    captionStyle: 'bold',
  },
  {
    id: 'mood',
    name: '情绪氛围片',
    description: '不讲故事，用画面和音乐营造氛围感',
    examples: ['拍一条治愈系的氛围感视频', '下雨天的茶馆，很安静'],
    keywords: ['氛围', '情绪', '治愈', '安静', 'vlog', '意境', '慢'],
    defaultDuration: SHARED_TEMPLATE_MAP.mood.defaultDuration,
    look: '柔和光线，低饱和，空气感，留白多，有诗意',
    camera: '缓慢的固定镜头和轻微移动，捕捉光影、风、水汽',
    sound: '舒缓的环境音（风声、雨声、器皿声）和轻柔的配乐',
    beats: [
      { name: '引子', intent: '一个安静的画面把人带入', prefer: ['环境', '细节'] },
      { name: '流动', intent: '光影、热气、风在动', prefer: ['细节', '菜品', '产品'] },
      { name: '人', intent: '人在空间里的松弛状态', prefer: ['人物'] },
      { name: '余韵', intent: '慢慢结束，留下感觉', prefer: ['环境'] },
    ],
    shotLength: 6,
    leftover: 'grid',
    captionStyle: 'cinema',
  },
]

export const getTemplate = (id: string) => TEMPLATES.find((t) => t.id === id) ?? TEMPLATES[0]

/** 规则判断类型（没有大模型时使用） */
export function guessTemplate(prompt: string): Template {
  let best = TEMPLATES[0]
  let score = 0
  for (const t of TEMPLATES) {
    const s = t.keywords.reduce((n, k) => n + (prompt.includes(k) ? 1 : 0), 0)
    if (s > score) {
      score = s
      best = t
    }
  }
  return best
}
