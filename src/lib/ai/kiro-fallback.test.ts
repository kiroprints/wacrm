import { afterEach, describe, expect, it, vi } from 'vitest'
import { generateReply, toWhatsAppFormatting } from './generate'
import type { AiConfig } from './types'

describe('toWhatsAppFormatting', () => {
  it('converts Markdown bold, links and headings', () => {
    expect(toWhatsAppFormatting('Price **₹1,999**')).toBe('Price *₹1,999*')
    expect(toWhatsAppFormatting('[Shop](https://kiroprints.com)')).toBe('Shop: https://kiroprints.com')
    expect(toWhatsAppFormatting('## Hi\nthere')).toBe('Hi\nthere')
  })
})

describe('Groq model fallback', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('tries the next free model when the first is rate limited', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
      const body = JSON.parse(init.body)
      calls.push(body.model)
      if (calls.length === 1) {
        return new Response(JSON.stringify({ error: { message: 'Rate limit reached' } }), { status: 429 })
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: 'Hello **there**' } }] }), { status: 200 })
    }))
    const config = {
      provider: 'openai_compatible',
      model: 'openai/gpt-oss-120b',
      apiKey: 'k',
      baseUrl: 'https://api.groq.com/openai/v1',
    } as unknown as AiConfig
    const out = await generateReply({ config, systemPrompt: 's', messages: [{ role: 'user', content: 'hi' }] })
    expect(calls).toEqual(['openai/gpt-oss-120b', 'openai/gpt-oss-20b'])
    expect(out.text).toBe('Hello *there*')
  })
})

describe('toWhatsAppFormatting links', () => {
  it('strips angle brackets around links', () => {
    expect(toWhatsAppFormatting('See <https://kiroprints.com/x>')).toBe('See https://kiroprints.com/x')
  })
})
