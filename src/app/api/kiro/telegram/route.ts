// Telegram webhook for the owner's alert bot: handles the one-tap buttons on
// COD order alerts. Only accepts calls carrying the secret header Telegram was
// given at setWebhook, and only taps from the owner's own chat.
import { NextResponse } from 'next/server';
import { env, shopifyReady, telegramWebhookSecret, tg } from '@/lib/kiro/ops';
import { parseAction, runAction } from '@/lib/kiro/actions';

export const maxDuration = 30;

export async function POST(req: Request) {
  if (!shopifyReady()) {
    return NextResponse.json(
      { ok: false, error: 'not configured' },
      { status: 503 }
    );
  }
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

  const msg = cq.message;
  const answer = (text: string, alert = false) =>
    tg('answerCallbackQuery', {
      callback_query_id: cq.id,
      text,
      show_alert: alert,
    });

  try {
    const p = parseAction(String(cq.data || ''));
    if (!p) {
      await answer('Unknown button.');
      return NextResponse.json({ ok: true });
    }
    const r = await runAction(p.action, p.legacyId);
    await answer(r.toast, r.alert);
    if (r.settle) {
      // Replace the buttons under the tapped message with the result.
      await tg('editMessageText', {
        chat_id: chatId,
        message_id: msg.message_id,
        text: `${msg.text}\n\n${r.settle}`,
        disable_web_page_preview: true,
      });
    }
    if (r.confirm) {
      await tg('sendMessage', {
        chat_id: chatId,
        reply_to_message_id: msg.message_id,
        text: r.confirm.text,
        reply_markup: {
          inline_keyboard: [
            [
              {
                text: `🗑️ ${r.confirm.yes.title}`,
                callback_data: r.confirm.yes.data,
              },
              {
                text: `↩️ ${r.confirm.no.title}`,
                callback_data: r.confirm.no.data,
              },
            ],
          ],
        },
      });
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
