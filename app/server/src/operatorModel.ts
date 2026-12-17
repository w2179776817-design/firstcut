import { zodTextFormat } from 'openai/helpers/zod'
import { z } from 'zod'
import { operatorLanguageModel } from './config.js'

export const isOffline = () => process.env.STUDIO_OFFLINE === '1' || process.env.WORKFLOW_STUB === '1'

const modelErrors = {
  unconfigured: { status: 503, message: '语言服务尚未配置，请稍后再试' },
  offline: { status: 503, message: '离线模式已启用本地助手。' },
  connection: { status: 503, message: '暂时无法连接助手服务，请稍后重试。' },
  access: { status: 503, message: '工作室暂时无法使用已配置的语言模型，请联系管理员。' },
  unavailable: { status: 503, message: '助手服务暂时无法完成这次请求，请稍后重试。' },
  incomplete: { status: 502, message: '助手未返回完整答复，请稍后重试。' },
  refusal: { status: 422, message: '助手无法处理这次请求，请调整内容后重试。' },
  invalid: { status: 502, message: '助手回复格式无效，本次内容没有保存，请重试。' },
} as const

export class ModelServiceError extends Error {
  readonly statusCode: number
  constructor(kind: keyof typeof modelErrors) {
    const issue = modelErrors[kind]
    super(issue.message)
    this.statusCode = issue.status
  }
}

export function requireOperatorModel() {
  if (isOffline()) return
  const config = operatorLanguageModel()
  if (!config.apiKey.trim() || config.apiKey.trim() === config.model)
    throw new ModelServiceError('unconfigured')
  return config
}

export type InputPart = { type: 'input_text'; text: string } | { type: 'input_image'; image_url: string; detail: 'low' | 'high' }
export interface ModelMessage { role: 'user' | 'assistant' | 'developer'; content: string | InputPart[] }

const envelope = z.object({
  status: z.string(),
  output: z.array(z.object({
    type: z.string(), role: z.string().optional(),
    content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional(),
  })),
})

/** One stateless request to the configured director; no automatic resubmission. */
export async function operatorResponse(body: Record<string, unknown>, timeoutMs = 90_000, signal?: AbortSignal): Promise<unknown> {
  const config = requireOperatorModel()
  if (!config) throw new ModelServiceError('offline')
  const { apiKey, baseUrl, model } = config
  let response: Response
  try {
    response = await fetch(baseUrl + '/responses', {
      method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]) : AbortSignal.timeout(timeoutMs),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
      body: JSON.stringify({ ...body, model, store: false }),
    })
  } catch {
    throw new ModelServiceError('connection')
  }
  if ([401, 403, 404].includes(response.status))
    throw new ModelServiceError('access')
  if (!response.ok) throw new ModelServiceError('unavailable')
  return response.json().catch(() => null)
}

/** Stateless Responses API. Only the supplied scope and selection are sent, once. */
export async function structuredReply<T>(opts: {
  name: string; schema: z.ZodType<T>; input: ModelMessage[]; maxTokens: number; reasoningEffort?: 'low' | 'medium' | 'high'
  /** Longer than the default 90 seconds for the director's careful drafting and review passes. */
  timeoutMs?: number
  /** Stops the request when the creator has left the page. */
  signal?: AbortSignal
}): Promise<T> {
  const format = zodTextFormat(opts.schema, opts.name)
  const rawResponse = await operatorResponse({ input: opts.input, max_output_tokens: opts.maxTokens,
    reasoning: { effort: opts.reasoningEffort ?? 'high' }, text: { format } }, opts.timeoutMs, opts.signal)
  const parsed = envelope.safeParse(rawResponse)
  if (!parsed.success || parsed.data.status !== 'completed')
    throw new ModelServiceError('incomplete')
  const parts = parsed.data.output.filter(item => item.type === 'message' && item.role === 'assistant').flatMap(item => item.content ?? [])
  if (parts.some(part => part.type === 'refusal')) throw new ModelServiceError('refusal')
  const raw = parts.filter(part => part.type === 'output_text').map(part => part.text).join('')
  try { return opts.schema.parse(JSON.parse(raw)) }
  catch { throw new ModelServiceError('invalid') }
}
