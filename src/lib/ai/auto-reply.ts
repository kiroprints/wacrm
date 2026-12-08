import { supabaseAdmin } from './admin-client';
import { loadAiConfig } from './config';
import { buildConversationContext } from './context';
import { retrieveKnowledge } from './knowledge';
import { generateReply } from './generate';
import { buildSystemPrompt } from './defaults';
import { buildHandoffSummary } from './handoff';
import { logAiUsage } from './usage';
import { unansweredUserMessages } from './query';
import {
  engineSendText,
  loadAccountMetaCredentials,
} from '@/lib/flows/meta-send';
import { sendTypingIndicator } from '@/lib/whatsapp/meta-api';
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit';

interface DispatchArgs {
  /** Tenancy key — drives config, contact, and whatsapp_config lookups. */
  accountId: string;
  conversationId: string;
  contactId: string;
  /** The account's WhatsApp config owner, used for the outbound send's
   *  audit columns (mirrors how the flow runner passes it through). */
  configOwnerUserId: string;
  /** Meta's wamid of the customer message we're replying to. When set,
   *  a typing indicator (which also marks it read) is shown while the
   *  reply is generated. Optional so older callers keep working. */
  inboundMessageId?: string;
}

/**
 * AI auto-reply for a freshly-arrived inbound message.
 *
 * Invoked from the WhatsApp webhook's `after()` block, only when no
 * deterministic flow consumed the message (flows win). Mirrors the flow
 * runner's contract: it owns its try/catch and NEVER throws — a failing
 * or slow LLM call must not affect the webhook's 200 to Meta.
 *
 * Eligibility gates (any → silent no-op):
 *   - AI off / auto-reply disabled for the account
 *   - a human agent is assigned (they own the thread)
 *   - auto-reply was disabled for this conversation (prior handoff)
 *   - the per-conversation reply cap is reached
 *   - there's nothing to reply to
 *
 * The 24h WhatsApp session window is inherently open here — we're
 * reacting to a customer message that just landed — so no separate
 * window check is needed.
 */
export async function dispatchInboundToAiReply(
  args: DispatchArgs
): Promise<void> {
  const {
    accountId,
    conversationId,
    contactId,
    configOwnerUserId,
    inboundMessageId,
  } = args;

  try {
    const db = supabaseAdmin();

    const config = await loadAiConfig(db, accountId);
    if (!config || !config.autoReplyEnabled) return;

    // Deterministic, user-configured responders win over the LLM — the
    // caller already excludes messages a Flow consumed. Message-level
    // automations (`new_message_received` / `keyword_match`) are
    // dispatched independently for this same inbound and may send their
    // own reply, so if the account has any active one we stand down to
    // avoid double-texting the customer. (Relationship triggers like
    // `first_inbound_message` don't count — they're not per-message
    // auto-responders.)
    const { data: autoResponders } = await db
      .from('automations')
      .select('id')
      .eq('account_id', accountId)
      .eq('is_active', true)
      .in('trigger_type', ['new_message_received', 'keyword_match'])
      .limit(1);
    if (autoResponders && autoResponders.length > 0) return;

    const { data: conv, error: convErr } = await db
      .from('conversations')
      .select('assigned_agent_id, ai_autoreply_disabled, ai_reply_count')
      .eq('id', conversationId)
      .maybeSingle();
    if (convErr || !conv) return;
    if (conv.assigned_agent_id) return; // a human owns this thread
    if (conv.ai_autoreply_disabled) return; // handed off / turned off here
    // Cheap early-out; the authoritative cap check is the atomic claim
    // below (this read can race a concurrent inbound).
    if (conv.ai_reply_count >= config.autoReplyMaxPerConversation) return;

    const messages = await buildConversationContext(db, conversationId);
    if (messages.length === 0) return;

    // Kiro Prints: on the last allowed reply, hand over to the team with a
    // short message instead of answering and then going silent at the cap.
    if (
      config.autoReplyMaxPerConversation > 1 &&
      (conv.ai_reply_count ?? 0) >= config.autoReplyMaxPerConversation - 1
    ) {
      await handOffToHuman({
        db,
        accountId,
        conversationId,
        contactId,
        configOwnerUserId,
        handoffAgentId: config.handoffAgentId,
        messages,
        replyCount: conv.ai_reply_count ?? 0,
        reason: 'reached the reply limit',
      });
      return;
    }

    // Account-wide throttle on the shared BYO key. The per-conversation
    // cap bounds one thread; this bounds a burst across many threads (a
    // marketing blast landing 200 replies at once) so we never run the
    // owner's key past the provider's rate limit. Over the limit → skip
    // the auto-reply; the inbound still sits in the inbox for a human.
    const acctLimit = checkRateLimit(
      `ai-autoreply:${accountId}`,
      RATE_LIMITS.aiAutoReplyAccount
    );
    if (!acctLimit.success) {
      console.warn(
        `[ai auto-reply] account ${accountId} hit the per-account rate limit — skipping this inbound.`
      );
      return;
    }

    // Every gate has passed — we're committed to attempting a reply, so
    // show the customer "typing…" (and mark their message read) while the
    // retrieval + LLM round trips run. Meta clears the indicator after
    // 25 s or when our reply lands, whichever is first, so there's
    // nothing to undo on the handoff / no-text path. Strictly
    // best-effort: a failed indicator must never cost us the reply.
    if (inboundMessageId) {
      await showTypingIndicator(db, accountId, inboundMessageId);
    }

    // Ground the reply in the account's knowledge base (best-effort).
    const knowledge = await retrieveKnowledge(
      db,
      accountId,
      config,
      unansweredUserMessages(messages),
      3, // Kiro Prints: fewer excerpts to stay inside Groq's free token limits
    );

    // Kiro Prints: always give the bot the full price list, whatever the
    // customer just typed, so a price asked earlier is never missing.
    const priceList = await loadPriceListChunks(db, accountId);
    const groundedKnowledge = [
      ...priceList.filter((c) => !knowledge.includes(c)),
      ...knowledge,
    ];

    const systemPrompt = buildSystemPrompt({
      userPrompt: config.systemPrompt,
      mode: 'auto_reply',
      knowledge: groundedKnowledge,
    });

    let generated: Awaited<ReturnType<typeof generateReply>>;
    try {
      generated = await generateReply({
        config,
        systemPrompt,
        messages,
      });
    } catch (err) {
      // Kiro Prints: the AI service failed (e.g. free-tier daily limit).
      // Never leave the customer in silence: hand over to the team.
      console.error('[ai auto-reply] generateReply failed, handing off:', err);
      await handOffToHuman({
        db,
        accountId,
        conversationId,
        contactId,
        configOwnerUserId,
        handoffAgentId: config.handoffAgentId,
        messages,
        replyCount: conv.ai_reply_count ?? 0,
        reason: 'hit a technical problem (AI service error)',
      });
      return;
    }
    const { text, handoff, usage } = generated;

    // Record token spend on the account's BYO key. Fire-and-forget so it
    // never adds latency to the customer-facing send: `logAiUsage`
    // swallows its own errors, so the floating promise can't reject.
    // Logged regardless of handoff — the provider call happened either
    // way.
    void logAiUsage(db, {
      accountId,
      conversationId,
      mode: 'auto_reply',
      provider: config.provider,
      model: config.model,
      usage,
    });

    if (handoff || !text) {
      // The model can't (or shouldn't) answer: tell the customer politely,
      // pause the bot on this thread, and notify the team.
      await handOffToHuman({
        db,
        accountId,
        conversationId,
        contactId,
        configOwnerUserId,
        handoffAgentId: config.handoffAgentId,
        messages,
        replyCount: conv.ai_reply_count ?? 0,
        reason: 'could not answer confidently',
        // The model may write its own handover note (e.g. asking for the
        // order number) before the marker; use it when it's sensible.
        customerText:
          handoff && text && text.length <= 600 ? text : undefined,
      });
      return;
    }

    if (
      inboundMessageId &&
      (await hasNewerInbound(db, conversationId, inboundMessageId))
    ) {
      return;
    }

    // Atomically claim a reply slot: the cap check + increment happen in
    // one UPDATE, so concurrent inbounds can never overshoot the cap. If
    // another inbound just took the last slot, `claimed` is false and we
    // skip the send. (We consume a slot slightly before the send lands —
    // fail-safe: under-reply rather than over-reply.)
    const { data: claimed, error: claimErr } = await db.rpc(
      'claim_ai_reply_slot',
      {
        conversation_id: conversationId,
        max_replies: config.autoReplyMaxPerConversation,
      }
    );
    if (claimErr) {
      // A real error here (vs. losing the cap race) is almost always a
      // deploy issue — e.g. `claim_ai_reply_slot` not EXECUTE-able by the
      // service role, or the migration not applied. Log it loudly: a
      // silent return makes "auto-reply never fires" undiagnosable.
      console.error('[ai auto-reply] claim_ai_reply_slot failed:', claimErr);
      return;
    }
    if (claimed !== true) return;

    await engineSendText({
      accountId,
      userId: configOwnerUserId,
      conversationId,
      contactId,
      text,
      aiGenerated: true,
    });
  } catch (err) {
    console.error('[ai auto-reply] dispatch failed:', err);
  }
}

async function hasNewerInbound(
  db: ReturnType<typeof supabaseAdmin>,
  conversationId: string,
  inboundMessageId: string
): Promise<boolean> {
  const { data, error } = await db
    .from('messages')
    .select('message_id')
    .eq('conversation_id', conversationId)
    .eq('sender_type', 'customer')
    .order('created_at', { ascending: false })
    .limit(1);
  if (error || !data || data.length === 0) return false;
  return data[0].message_id !== inboundMessageId;
}

/**
 * Best-effort "typing…" for the inbound we're about to answer. Swallows
 * every failure (no WhatsApp config, bad token, Meta 4xx) with a warning
 * — the indicator is cosmetic, the reply is not.
 */
async function showTypingIndicator(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
  inboundMessageId: string
): Promise<void> {
  try {
    const { phoneNumberId, accessToken } = await loadAccountMetaCredentials(
      db,
      accountId
    );
    await sendTypingIndicator({
      phoneNumberId,
      accessToken,
      messageId: inboundMessageId,
    });
  } catch (err) {
    console.warn('[ai auto-reply] typing indicator failed (continuing):', err);
  }
}

/** What the customer sees when the bot passes the chat to the team. */
export const HANDOFF_CUSTOMER_MESSAGE =
  "Thank you for your message! I'm passing this chat to our team so they can help you personally. " +
  'A member of the Kiro Prints team will reply here as soon as possible.';

/**
 * Kiro Prints handoff: (1) send the customer a short, polite note,
 * (2) pause the bot on this thread and leave the internal summary,
 * (3) assign the configured agent if any, (4) ping the owner on Telegram.
 * Each step is best-effort so one failure never blocks the others.
 */
async function handOffToHuman(args: {
  db: ReturnType<typeof supabaseAdmin>;
  accountId: string;
  conversationId: string;
  contactId: string;
  configOwnerUserId: string;
  handoffAgentId: string | null;
  messages: Parameters<typeof buildHandoffSummary>[0]['messages'];
  replyCount: number;
  reason: string;
  customerText?: string;
}): Promise<void> {
  const { db, conversationId } = args;
  const summary = buildHandoffSummary({
    messages: args.messages,
    replyCount: args.replyCount,
  });

  // Pause first, so a second inbound arriving meanwhile can't trigger
  // a second handoff message.
  await db
    .from('conversations')
    .update({ ai_autoreply_disabled: true, ai_handoff_summary: summary })
    .eq('id', conversationId);

  try {
    await engineSendText({
      accountId: args.accountId,
      userId: args.configOwnerUserId,
      conversationId,
      contactId: args.contactId,
      text: args.customerText || HANDOFF_CUSTOMER_MESSAGE,
      aiGenerated: true,
    });
  } catch (err) {
    console.error('[ai auto-reply] handoff message failed:', err);
  }

  if (args.handoffAgentId) {
    await db
      .from('conversations')
      .update({ assigned_agent_id: args.handoffAgentId })
      .eq('id', conversationId)
      .is('assigned_agent_id', null);
  }

  await notifyOwnerOnTelegram(db, args.contactId, args.reason, summary);
}

/** Sends the owner a Telegram message. Silently skipped when the
 *  TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID env vars aren't set. */
async function notifyOwnerOnTelegram(
  db: ReturnType<typeof supabaseAdmin>,
  contactId: string,
  reason: string,
  summary: string
): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return;
  try {
    const { data: contact } = await db
      .from('contacts')
      .select('name, phone')
      .eq('id', contactId)
      .maybeSingle();
    const who = [
      contact?.name,
      contact?.phone ? `+${String(contact.phone).replace(/^\+/, '')}` : null,
    ]
      .filter(Boolean)
      .join(' ');
    const site = process.env.NEXT_PUBLIC_SITE_URL || '';
    const text = [
      '🙋 WhatsApp chat handed to you',
      `Customer: ${who || 'unknown'}`,
      `Why: the bot ${reason}.`,
      summary,
      site ? `Reply in the inbox: ${site.replace(/\/$/, '')}/inbox` : '',
    ]
      .filter(Boolean)
      .join('\n');
    const res = await fetch(
      `https://api.telegram.org/bot${token}/sendMessage`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text,
          disable_web_page_preview: true,
        }),
      }
    );
    if (!res.ok)
      console.warn('[ai auto-reply] Telegram notify failed:', res.status);
  } catch (err) {
    console.warn('[ai auto-reply] Telegram notify failed:', err);
  }
}

/** Chunks of the synced "[Auto] All products and prices" document
 *  (written hourly by wacrm-knowledge-sync). Empty on any failure. */
export async function loadPriceListChunks(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
): Promise<string[]> {
  try {
    const { data: docs } = await db
      .from('ai_knowledge_documents')
      .select('id')
      .eq('account_id', accountId)
      .in('title', [
        '[Auto] All products and prices',
        '[Auto] Current offers and discount codes',
      ]);
    if (!docs || docs.length === 0) return [];
    const { data: chunks } = await db
      .from('ai_knowledge_chunks')
      .select('content, chunk_index')
      .in(
        'document_id',
        docs.map((d: { id: string }) => d.id),
      )
      .order('chunk_index', { ascending: true });
    return (chunks ?? []).map((c: { content: string }) => c.content);
  } catch {
    return [];
  }
}
