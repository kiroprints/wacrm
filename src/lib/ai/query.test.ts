import { describe, it, expect } from 'vitest'
import { latestUserMessage } from './query'

describe('latestUserMessage', () => {
  it('returns the most recent user turn', () => {
    expect(
      latestUserMessage([
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'reply' },
        { role: 'user', content: 'latest' },
      ]),
    ).toBe('latest')
  })

  it('falls back to the last message when none are user', () => {
    expect(
      latestUserMessage([{ role: 'assistant', content: 'only assistant' }]),
    ).toBe('only assistant')
  })

  it('returns empty string for no messages', () => {
    expect(latestUserMessage([])).toBe('')
  })
})

import { unansweredUserMessages } from './query'

describe('unansweredUserMessages', () => {
  it('joins every customer message since the last business reply', () => {
    expect(
      unansweredUserMessages([
        { role: 'user', content: 'old' },
        { role: 'assistant', content: 'reply' },
        { role: 'user', content: 'How much is the elixa lamp' },
        { role: 'user', content: 'Hi there' },
      ]),
    ).toBe('How much is the elixa lamp\nHi there')
  })
  it('falls back to the latest customer message', () => {
    expect(
      unansweredUserMessages([
        { role: 'user', content: 'q' },
        { role: 'assistant', content: 'a' },
      ]),
    ).toBe('q')
  })
})
