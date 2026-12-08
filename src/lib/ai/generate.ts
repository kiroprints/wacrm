import {
  AiError,
  type AiConfig,
  type AiUsage,
  type ChatMessage,
  type GenerateResult,
} from './types'
import { HANDOFF_SENTINEL, aiRequestTimeoutMs } from './defaults'
import { generateOpenAi } from './providers/openai'
import { generateOpenAiCompatible } from './providers/openai-compatible'
import { generateAnthropic } from './providers/anthropic'

export interface GenerateArgs {
  config: AiConfig
  /** Fully-built system prompt (see `buildSystemPrompt`). */
  systemPrompt: string
  /** Recent conversation turns, oldest first. */
  messages: ChatMessage[]
}

/**
 * Generate the next reply from the account's configured provider.
 * Dispatches to the right adapter, then parses the handoff sentinel out
 * of the raw text. Throws `AiError` on any provider/network failure.
 */
export async function generateReply(args: GenerateArgs): Promise<GenerateResult> {
  const { config, systemPrompt, messages } = args
  const timeoutMs = aiRequestTimeoutMs()
  const providerArgs = {
    apiKey: config.apiKey,
    model: config.model,
    systemPrompt,
    messages,
    timeoutMs,
    baseUrl: config.baseUrl,
  }

  let result: { text: string; usage: AiUsage | null }
  switch (config.provider) {
    case 'openai':
      result = await generateOpenAi(providerArgs)
      break
    case 'openai_compatible':
      result = await generateWithGroqFallback(providerArgs)
      break
    case 'anthropic':
      result = await generateAnthropic(providerArgs)
      break
    default:
      throw new AiError(`Unsupported AI provider: ${config.provider}`, {
        code: 'unsupported_provider',
        status: 400,
      })
  }

  return parseGeneration(result.text, result.usage)
}

/** Kiro Prints: Groq's free limits are per model, so when the configured
 *  model is busy (rate limit) or gone, try the next free model. */
export const GROQ_FALLBACK_MODELS = [
  'openai/gpt-oss-120b',
  'openai/gpt-oss-20b',
  'meta-llama/llama-4-scout-17b-16e-instruct',
]

async function generateWithGroqFallback(
  providerArgs: Parameters<typeof generateOpenAiCompatible>[0],
): Promise<{ text: string; usage: AiUsage | null }> {
  if (!/groq\.com/.test(providerArgs.baseUrl ?? '')) {
    return generateOpenAiCompatible(providerArgs)
  }
  const models = [
    providerArgs.model,
    ...GROQ_FALLBACK_MODELS.filter((m) => m !== providerArgs.model),
  ]
  let lastErr: unknown
  for (const model of models) {
    try {
      return await generateOpenAiCompatible({ ...providerArgs, model })
    } catch (err) {
      lastErr = err
      console.warn(`[ai] ${model} failed, trying the next model:`, err instanceof Error ? err.message : err)
    }
  }
  throw lastErr
}

/** Kiro Prints: turn Markdown habits into WhatsApp formatting. */
export function toWhatsAppFormatting(text: string): string {
  return text
    .replace(/\*\*(.+?)\*\*/g, '*$1*')
    .replace(/__(.+?)__/g, '_$1_')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1: $2')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/<(https?:\/\/[^>\s]+)>/g, '$1')
}

/**
 * Split the raw model output into `{ text, handoff, usage }`. The
 * sentinel can appear alone or trailing a partial reply; either way we
 * treat the turn as a handoff and strip the marker from any remaining
 * text. `usage` is passed straight through (null when the provider
 * didn't report it).
 */
export function parseGeneration(
  raw: string,
  usage: AiUsage | null = null,
): GenerateResult {
  const handoff = raw.includes(HANDOFF_SENTINEL)
  const text = toWhatsAppFormatting(raw.split(HANDOFF_SENTINEL).join('').trim())
  return { text, handoff, usage }
}
