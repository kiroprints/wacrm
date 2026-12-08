// Owner alerts on WhatsApp: sent from the shop's WhatsApp number (the one saved
// in wacrm Settings) to the owner's personal WhatsApp (env KIRO_OWNER_WHATSAPP).
// Inside WhatsApp's 24-hour window alerts go out as normal messages with reply
// buttons (free); outside it they fall back to the approved templates below,
// whose buttons reopen the window.
import { supabaseAdmin } from '@/lib/ai/admin-client';
import { decrypt } from '@/lib/whatsapp/encryption';
import { parseAction, runAction } from '@/lib/kiro/actions';
import { codButtons, codText, getOrder } from '@/lib/kiro/ops';

const GRAPH = 'https://graph.facebook.com/v21.0';
// Meta error 131047: more than 24 hours since the owner last messaged the shop number.
const OUTSIDE_WINDOW = 131047;

export type AlertButton = {
  text: string;
  callback_data?: string;
  url?: string;
};
export type Alert = {
  text: string;
  buttons?: AlertButton[][];
  /** For COD alerts: used by the template when the 24-hour window is closed. */
  cod?: { legacyId: string; name: string; summary: string };
};

export const TEMPLATES = {
  alert: 'kiro_alert',
  cod: 'kiro_cod_alert',
};

export function ownerNumber(): string {
  let d = String(process.env.KIRO_OWNER_WHATSAPP || '').replace(/\D/g, '');
  if (d.length === 10) d = `91${d}`;
  return d.length >= 11 ? d : '';
}

type Creds = { phoneNumberId: string; wabaId: string | null; token: string };

export async function shopCreds(): Promise<Creds> {
  const { data, error } = await supabaseAdmin()
    .from('whatsapp_config')
    .select('phone_number_id, waba_id, access_token')
    .limit(1)
    .maybeSingle();
  if (error || !data) throw new Error('WhatsApp is not set up in the CRM');
  return {
    phoneNumberId: data.phone_number_id,
    wabaId: data.waba_id,
    token: decrypt(data.access_token),
  };
}

class GraphError extends Error {
  constructor(
    message: string,
    readonly code: number | null
  ) {
    super(message);
  }
}

async function graph(c: Pick<Creds, 'token'>, path: string, body: unknown) {
  const res = await fetch(`${GRAPH}/${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      Authorization: `Bearer ${c.token}`,
    },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    const e = data.error || {};
    const msg = [
      e.message,
      e.error_user_title,
      e.error_user_msg,
      e.error_data?.details,
    ]
      .filter(Boolean)
      .join(' – ');
    throw new GraphError(msg || `HTTP ${res.status}`, e.code ?? null);
  }
  return data;
}

function send(c: Creds, to: string, payload: Record<string, unknown>) {
  return graph(c, `${c.phoneNumberId}/messages`, {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    ...payload,
  });
}

export function sendText(c: Creds, to: string, text: string) {
  return send(c, to, {
    type: 'text',
    text: { body: text.slice(0, 4000), preview_url: false },
  });
}

/** Button label for WhatsApp: no leading emoji, max 20 characters. */
function title(t: string) {
  return t.replace(/^[^\p{L}\p{N}]+/u, '').slice(0, 20);
}

export function sendButtons(
  c: Creds,
  to: string,
  body: string,
  buttons: { id: string; title: string }[]
) {
  return send(c, to, {
    type: 'interactive',
    interactive: {
      type: 'button',
      body: { text: body.slice(0, 1000) },
      action: {
        buttons: buttons
          .slice(0, 3)
          .map((b) => ({
            type: 'reply',
            reply: { id: b.id, title: title(b.title) },
          })),
      },
    },
  });
}

/** Template text can't contain new lines; keep it short. */
function flat(s: string, max = 900) {
  return s
    .replace(/\s*\n+\s*/g, ' · ')
    .replace(/\s{4,}/g, ' ')
    .slice(0, max);
}

/** Sends one alert to the owner's WhatsApp. No-op when KIRO_OWNER_WHATSAPP isn't set. */
export async function sendOwnerAlert(alert: Alert) {
  const to = ownerNumber();
  if (!to) return;
  const c = await shopCreds();
  const all = (alert.buttons || []).flat();
  const links = all.filter((b) => b.url);
  const actions = all.filter((b) => b.callback_data);
  try {
    const text = links.length
      ? `${alert.text}\n\n${links.map((b) => `${title(b.text)}:\n${b.url}`).join('\n\n')}`
      : alert.text;
    if (!actions.length) {
      await sendText(c, to, text);
      return;
    }
    if (links.length) await sendText(c, to, text);
    await sendButtons(
      c,
      to,
      links.length ? 'Tap when the customer has replied:' : alert.text,
      actions.map((b) => ({ id: `kiro:${b.callback_data}`, title: b.text }))
    );
  } catch (e) {
    if (!(e instanceof GraphError) || e.code !== OUTSIDE_WINDOW) throw e;
    // Window closed: use an approved template. Its buttons reopen the window.
    if (alert.cod) {
      const id = alert.cod.legacyId;
      await send(c, to, {
        type: 'template',
        template: {
          name: TEMPLATES.cod,
          language: { code: 'en' },
          components: [
            {
              type: 'body',
              parameters: [
                { type: 'text', text: alert.cod.name },
                { type: 'text', text: flat(alert.cod.summary, 300) },
              ],
            },
            {
              type: 'button',
              sub_type: 'quick_reply',
              index: '0',
              parameters: [{ type: 'payload', payload: `kiro:show:${id}` }],
            },
            {
              type: 'button',
              sub_type: 'quick_reply',
              index: '1',
              parameters: [{ type: 'payload', payload: `kiro:ok:${id}` }],
            },
            {
              type: 'button',
              sub_type: 'quick_reply',
              index: '2',
              parameters: [{ type: 'payload', payload: `kiro:cx:${id}` }],
            },
          ],
        },
      });
    } else {
      await send(c, to, {
        type: 'template',
        template: {
          name: TEMPLATES.alert,
          language: { code: 'en' },
          components: [
            {
              type: 'body',
              parameters: [{ type: 'text', text: flat(alert.text) }],
            },
          ],
        },
      });
    }
  }
}

type InboundMessage = {
  from?: string;
  interactive?: { button_reply?: { id: string }; list_reply?: { id: string } };
  button?: { payload?: string; text?: string };
};

/**
 * Called by the WhatsApp webhook for every incoming message. Handles the
 * owner's taps on alert buttons and returns true so the message is not
 * passed to the inbox / AI bot. Everything else returns false.
 */
export async function handleOwnerMessage(
  message: InboundMessage,
  c: Creds
): Promise<boolean> {
  const owner = ownerNumber();
  if (!owner || String(message.from || '').replace(/\D/g, '') !== owner)
    return false;
  const id =
    message.interactive?.button_reply?.id ??
    message.interactive?.list_reply?.id ??
    message.button?.payload ??
    '';
  if (!id.startsWith('kiro:')) return false;

  try {
    const data = id.slice(5);
    const p = parseAction(data);
    if (!p) {
      await sendText(c, owner, 'Unknown button.');
    } else if (p.action === 'show') {
      const o = await getOrder(p.legacyId);
      if (o) await sendOwnerAlert({ text: codText(o), buttons: codButtons(o) });
    } else {
      const r = await runAction(p.action, p.legacyId);
      if (r.confirm) {
        await sendButtons(c, owner, r.confirm.text, [
          { id: `kiro:${r.confirm.yes.data}`, title: r.confirm.yes.title },
          { id: `kiro:${r.confirm.no.data}`, title: r.confirm.no.title },
        ]);
      } else {
        await sendText(c, owner, r.settle || r.toast);
      }
    }
  } catch (e) {
    console.error('[kiro] owner WhatsApp tap failed', e);
    await sendText(
      c,
      owner,
      `Something went wrong: ${(e as Error).message}`.slice(0, 300)
    ).catch(() => {});
  }
  return true;
}

/** Creates the two alert templates on the shop's WhatsApp account (safe to re-run). */
export async function createTemplates() {
  const c = await shopCreds();
  if (!c.wabaId)
    throw new Error('No WhatsApp Business Account id saved in the CRM');
  const defs = [
    {
      name: TEMPLATES.alert,
      language: 'en',
      category: 'UTILITY',
      components: [
        {
          type: 'BODY',
          text: 'Kiro Prints shop update: {{1}}\n\nReply to this message to get the full details here.',
          example: {
            body_text: [
              [
                'New order #1015 – ₹1,699 · 1 × Kiro Elixa Table Lamp · Payment: paid',
              ],
            ],
          },
        },
      ],
    },
    {
      name: TEMPLATES.cod,
      language: 'en',
      category: 'UTILITY',
      components: [
        {
          type: 'BODY',
          text: "Cash on delivery order {{1}} needs the customer's confirmation before printing: {{2}}.\n\nTap a button below.",
          example: {
            body_text: [['#1015 (₹1,798)', '1 × Kiro Ondelle Table Lamp']],
          },
        },
        {
          type: 'BUTTONS',
          buttons: [
            { type: 'QUICK_REPLY', text: 'Show details' },
            { type: 'QUICK_REPLY', text: 'Customer said YES' },
            { type: 'QUICK_REPLY', text: 'Cancel order' },
          ],
        },
      ],
    },
  ];
  const out: Record<string, string> = {};
  for (const d of defs) {
    try {
      const r = await graph(c, `${c.wabaId}/message_templates`, d);
      out[d.name] = `created (${r.status || 'submitted'})`;
    } catch (e) {
      out[d.name] = (e as Error).message;
    }
  }
  return out;
}
