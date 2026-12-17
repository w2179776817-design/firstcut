import { z } from 'zod'
import { operatorLanguageModel } from './config.js'
import { isOffline, structuredReply, type InputPart } from './operatorModel.js'

export interface LlmImage {
  label: string
  base64: string
}

export function llmEnabled() {
  const { apiKey, model } = operatorLanguageModel()
  return !isOffline() && Boolean(apiKey.trim()) && apiKey.trim() !== model
}

export async function llmJson<T>(opts: {
  system: string
  text: string
  images?: LlmImage[]
  schema: z.ZodType<T>
}): Promise<T> {
  const parts: InputPart[] = [{ type: 'input_text', text: opts.text }]
  for (const image of opts.images ?? []) {
    parts.push({ type: 'input_text', text: image.label }, {
      type: 'input_image', image_url: 'data:image/jpeg;base64,' + image.base64, detail: 'low',
    })
  }
  return structuredReply({
    name: 'director_result', schema: opts.schema, maxTokens: 8000,
    input: [{ role: 'developer', content: opts.system }, { role: 'user', content: parts }],
  })
}
