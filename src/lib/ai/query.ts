import type { ChatMessage } from './types';

/**
 * The text to retrieve knowledge against: the most recent customer
 * (`user`) turn in the conversation context. Falls back to the last
 * message of any role, then empty string. Shared by the draft route and
 * the auto-reply bot so both query the knowledge base the same way.
 */
export function latestUserMessage(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') return messages[i].content;
  }
  return messages.length > 0 ? messages[messages.length - 1].content : '';
}

/**
 * Kiro Prints: the text to retrieve knowledge against for an auto-reply —
 * every customer message since the last business reply, joined. A customer
 * who asks a question, gets no answer, then says "Hi there" still has the
 * question searched. Falls back to latestUserMessage().
 */
export function unansweredUserMessages(messages: ChatMessage[]): string {
  // Every customer message since the last business reply, and at least
  // the customer's last 3 messages (a question may sit behind a "hi").
  const run: string[] = [];
  let answered = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role !== 'user') {
      answered = true;
      continue;
    }
    if (answered && run.length >= 3) break;
    run.unshift(messages[i].content);
  }
  return run.length > 0 ? run.join('\n') : latestUserMessage(messages);
}
