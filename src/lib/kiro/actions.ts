// The owner's one-tap order actions, shared by the Telegram and WhatsApp
// buttons. Button data is "<action>:<shopify order number id>":
//   ok   customer confirmed a COD order -> tag cod-confirmed
//   cx   start cancelling -> ask again (can't be undone)
//   cxy  really cancel (Shopify emails the customer)
//   no   keep the order
import {
  CONFIRMED_TAG,
  addTag,
  cancelOrder,
  getOrder,
  hasTag,
  inr,
} from '@/lib/kiro/ops';

export type ActionResult = {
  /** Short reply to the tap (Telegram toast / WhatsApp message). */
  toast: string;
  /** Show the toast as a pop-up that needs dismissing (Telegram). */
  alert?: boolean;
  /** Line that replaces the buttons under the tapped message. */
  settle?: string;
  /** Ask a yes/no question before doing something irreversible. */
  confirm?: {
    text: string;
    yes: { title: string; data: string };
    no: { title: string; data: string };
  };
};

export function parseAction(
  data: string
): { action: string; legacyId: string } | null {
  const [action, legacyId] = String(data || '').split(':');
  if (!action || !/^\d+$/.test(legacyId || '')) return null;
  return { action, legacyId };
}

export async function runAction(
  action: string,
  legacyId: string
): Promise<ActionResult> {
  const order = await getOrder(legacyId);
  if (!order) return { toast: 'Order not found in Shopify.', alert: true };

  if (action === 'ok') {
    if (order.cancelled)
      return { toast: `${order.name} is already cancelled.`, alert: true };
    if (!hasTag(order, CONFIRMED_TAG)) await addTag(order.id, CONFIRMED_TAG);
    return {
      toast: `${order.name} confirmed ✅`,
      settle: `✅ ${order.name}: customer confirmed. Tagged "${CONFIRMED_TAG}", it's in the print queue now.`,
    };
  }
  if (action === 'cx') {
    if (order.cancelled)
      return { toast: `${order.name} is already cancelled.` };
    return {
      toast: 'Check and confirm below.',
      confirm: {
        text:
          `Cancel ${order.name} (${inr(order.total)})?\n` +
          `Shopify will email the customer that the order is cancelled. This can't be undone.`,
        yes: { title: 'Yes, cancel it', data: `cxy:${legacyId}` },
        no: { title: 'No, keep it', data: `no:${legacyId}` },
      },
    };
  }
  if (action === 'cxy') {
    if (order.cancelled)
      return {
        toast: `${order.name} was already cancelled.`,
        settle: 'Already cancelled.',
      };
    if (order.fulfilled) {
      return {
        toast: `${order.name} has already shipped, so it wasn't cancelled.`,
        alert: true,
        settle: '❗ Not cancelled: it has already shipped.',
      };
    }
    await cancelOrder(
      order.id,
      'COD: customer did not confirm on WhatsApp (cancelled by the owner from an alert).'
    );
    return {
      toast: `${order.name} cancelled`,
      settle: `🗑️ ${order.name} cancelled. The customer was emailed.`,
    };
  }
  if (action === 'no')
    return {
      toast: 'Kept.',
      settle: `↩️ ${order.name} kept, nothing changed.`,
    };
  return { toast: 'Unknown button.' };
}
