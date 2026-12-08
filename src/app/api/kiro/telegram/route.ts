// Telegram webhook for the owner's alert bot: handles the one-tap buttons on
// COD order alerts. Only accepts calls carrying the secret header Telegram was
// given at setWebhook, and only taps from the owner's own chat.
import { NextResponse } from 'next/server';
import {
  CONFIRMED_TAG,
  addTag,
  cancelOrder,
  env,
  getOrder,
  hasTag,
  inr,
  shopifyReady,
  telegramWebhookSecret,
  tg,
} from '@/lib/kiro/ops';

export const maxDuration = 30;

export async function POST(req: Request) {
  if (!shopifyReady())
    return NextResponse.json(
      { ok: false, error: 'not configured' },
      { status: 503 }
    );
  if (
    req.headers.get('x-telegram-bot-api-secret-token') !==
    telegramWebhookSecret()
  ) {
    return NextResponse.json({ ok: false }, { status: 401 });
  }
  const update = await req.json().catch(() => null);
  const cq = update?.callback_query;
  // Ignore everything that isn't a button tap (plain messages etc.).
  if (!cq) return NextResponse.json({ ok: true });

  const chatId = String(cq.message?.chat?.id ?? '');
  if (chatId !== String(env('TELEGRAM_CHAT_ID'))) {
    await tg('answerCallbackQuery', {
      callback_query_id: cq.id,
      text: 'Not allowed.',
    });
    return NextResponse.json({ ok: true });
  }

  const [action, legacyId] = String(cq.data || '').split(':');
  const msg = cq.message;
  const answer = (text: string, alert = false) =>
    tg('answerCallbackQuery', {
      callback_query_id: cq.id,
      text,
      show_alert: alert,
    });
  // Replace the buttons under the tapped message with a short result line.
  const settle = (line: string) =>
    tg('editMessageText', {
      chat_id: chatId,
      message_id: msg.message_id,
      text: `${msg.text}\n\n${line}`,
      disable_web_page_preview: true,
    });

  try {
    if (!/^\d+$/.test(legacyId || '')) {
      await answer('Unknown button.');
      return NextResponse.json({ ok: true });
    }
    const order = await getOrder(legacyId);
    if (!order) {
      await answer('Order not found in Shopify.', true);
      return NextResponse.json({ ok: true });
    }

    if (action === 'ok') {
      if (order.cancelled) {
        await answer(`${order.name} is already cancelled.`, true);
      } else {
        if (!hasTag(order, CONFIRMED_TAG))
          await addTag(order.id, CONFIRMED_TAG);
        await answer(`${order.name} confirmed ✅`);
        await settle(
          `✅ Customer confirmed. Tagged "${CONFIRMED_TAG}": it's in the print queue now.`
        );
      }
    } else if (action === 'cx') {
      // Step 1 of 2: ask again, because cancelling can't be undone.
      await answer('Check and confirm below.');
      await tg('sendMessage', {
        chat_id: chatId,
        reply_to_message_id: msg.message_id,
        text:
          `Cancel ${order.name} (${inr(order.total)})?\n` +
          `Shopify will email the customer that the order is cancelled. This can't be undone.`,
        reply_markup: {
          inline_keyboard: [
            [
              { text: '🗑️ Yes, cancel it', callback_data: `cxy:${legacyId}` },
              { text: '↩️ No, keep it', callback_data: `no:${legacyId}` },
            ],
          ],
        },
      });
    } else if (action === 'cxy') {
      if (order.cancelled) {
        await answer(`${order.name} was already cancelled.`);
        await settle('Already cancelled.');
      } else if (order.fulfilled) {
        await answer(
          `${order.name} has already shipped, so it wasn't cancelled.`,
          true
        );
        await settle('❗ Not cancelled: it has already shipped.');
      } else {
        await cancelOrder(
          order.id,
          'COD: customer did not confirm on WhatsApp (cancelled from Telegram).'
        );
        await answer(`${order.name} cancelled`);
        await settle(`🗑️ ${order.name} cancelled. The customer was emailed.`);
      }
    } else if (action === 'no') {
      await answer('Kept.');
      await settle('↩️ Kept, nothing changed.');
    } else {
      await answer('Unknown button.');
    }
  } catch (e) {
    console.error('[kiro] telegram button failed', e);
    await answer(
      `Something went wrong: ${(e as Error).message}`.slice(0, 190),
      true
    );
  }
  return NextResponse.json({ ok: true });
}
