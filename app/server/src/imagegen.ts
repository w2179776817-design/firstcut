// 分镜图使用服务端运营配置的图像接口。

import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import OpenAI, { toFile } from 'openai'
import sharp from 'sharp'
import { isOffline } from './workAssistant.js'
import { operatorImageModel } from './config.js'
import type { Ratio } from './types.js'

export function imageGenEnabled(): boolean {
  if (isOffline()) return true
  return Boolean(operatorImageModel().apiKey)
}

const sizeFor = (ratio: Ratio) => (ratio === '16:9' || ratio === '4:3' ? '1536x1024' : ratio === '1:1' ? '1024x1024' : '1024x1536')

/** 画一张分镜图，参考图会一起传给模型（保证店面、产品、人物长得一样） */
export async function drawKeyframe(o: { prompt: string; refs: string[]; ratio: Ratio; out: string }) {
  if (isOffline()) {
    const image = o.refs[0] ? sharp(o.refs[0]) : sharp({ create: { width: 640, height: 640, channels: 3, background: '#546070' } })
    await image.resize(640, 640, { fit: 'inside' }).jpeg().toFile(o.out)
    return
  }
  const image = operatorImageModel()
  if (!image.apiKey) throw new Error('分镜图服务尚未配置，请稍后再试。')
  try {
    const client = new OpenAI({ apiKey: image.apiKey, baseURL: image.baseUrl,
      organization: null, project: null, adminAPIKey: null, webhookSecret: null,
      timeout: 5 * 60_000, maxRetries: 0, fetchOptions: { redirect: 'error' } })
    const size = sizeFor(o.ratio)
    const res = o.refs.length
      ? await client.images.edit({
          model: image.model, prompt: o.prompt,
          image: await Promise.all(o.refs.map(f => toFile(readFileSync(f), basename(f), { type: 'image/jpeg' }))),
          size, n: 1,
        })
      : await client.images.generate({ model: image.model, prompt: o.prompt, size, n: 1 })
    const item = res.data?.[0]
    let buf: Buffer
    if (item?.b64_json) buf = Buffer.from(item.b64_json, 'base64')
    else if (item?.url) {
      const url = new URL(item.url)
      if (url.protocol !== 'https:' || url.username || url.password) throw new Error()
      const download = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(60_000) })
      if (!download.ok) throw new Error()
      buf = Buffer.from(await download.arrayBuffer())
    } else throw new Error()
    await sharp(buf).jpeg({ quality: 92 }).toFile(o.out)
  } catch {
    throw new Error('分镜图服务暂时无法完成请求，请稍后再试。')
  }
}

/** 分镜图的提示词：只要一张静态的"第一帧"画面 */
export function keyframePrompt(description: string, videoPrompt: string, refCount: number) {
  return [
    '为一条广告视频的某个镜头画"第一帧"画面：一张写实的电影级静态照片，不是拼图、不是分镜草图，画面中不要出现任何文字、字幕或水印。',
    refCount ? `参考图里的人物、店面、餐具和食物，外观必须严格保持一致（按顺序是图片1 到图片${refCount}）。` : '',
    `这个镜头讲的是：${description}`,
    `完整的镜头要求（只画开头那一刻）：${videoPrompt}`,
  ].join('\n')
}
