// One alert, every channel the owner uses: Telegram (unless KIRO_TELEGRAM_OFF=true)
// and WhatsApp (when KIRO_OWNER_WHATSAPP is set). A failure on one channel never
// stops the other.
import {
  CONFIRMED_TAG,
  KiroOrder,
  codButtons,
  codText,
  hasTag,
  inr,
  isCod,
  itemLabel,
  newOrderText,
  sendTelegram,
} from '@/lib/kiro/ops';
import { Alert, sendOwnerAlert } from '@/lib/kiro/wa-owner';

export function telegramOn() {
  return process.env.KIRO_TELEGRAM_OFF !== 'true';
}

export async function notifyOwner(
  alert: Alert,
  opts: { telegram?: boolean; whatsapp?: boolean } = {}
) {
  const jobs: Promise<unknown>[] = [];
  if (opts.telegram !== false && telegramOn())
    jobs.push(sendTelegram(alert.text, alert.buttons));
  if (opts.whatsapp !== false) jobs.push(sendOwnerAlert(alert));
  const results = await Promise.allSettled(jobs);
  for (const r of results)
    if (r.status === 'rejected')
      console.error('[kiro] alert channel failed', r.reason);
}

/** Full alert for a new order; COD orders get the buttons. */
export async function announceOrder(o: KiroOrder) {
  await notifyOwner({ text: newOrderText(o) });
  if (isCod(o) && !hasTag(o, CONFIRMED_TAG)) {
    await notifyOwner({
      text: codText(o),
      buttons: codButtons(o),
      cod: {
        legacyId: o.legacyId,
        name: `${o.name} (${inr(o.total)})`,
        summary: o.items.map(itemLabel).join(', '),
      },
    });
  }
}
