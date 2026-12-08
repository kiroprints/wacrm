// Kiro Prints shop operations: instant order alerts on Telegram, and the
// one-tap buttons on them (COD confirmed / cancel order).
//
// Env vars (Netlify): SHOPIFY_STORE, SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET
// (the "Kiro boy sync" Dev Dashboard app, needs write_orders),
// TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const API_VERSION = '2026-10';
export const CONFIRMED_TAG = 'cod-confirmed';
export const ALERT_NS = 'kiro';
export const ALERT_KEY = 'alerted';

export function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing env var ${name}`);
  return v;
}

export function shopifyReady(): boolean {
  return Boolean(
    process.env.SHOPIFY_STORE &&
    process.env.SHOPIFY_CLIENT_ID &&
    process.env.SHOPIFY_CLIENT_SECRET &&
    process.env.TELEGRAM_BOT_TOKEN &&
    process.env.TELEGRAM_CHAT_ID
  );
}

// ---------- Telegram ----------

/** Secret Telegram sends back in a header on every webhook call. Derived from
 *  the bot token so no extra setting is needed; only Telegram and us know it. */
export function telegramWebhookSecret(): string {
  return createHash('sha256')
    .update(`${env('TELEGRAM_BOT_TOKEN')}:kiro-telegram-webhook`)
    .digest('hex')
    .slice(0, 48);
}

type Button = { text: string; callback_data?: string; url?: string };

export async function tg(method: string, payload: Record<string, unknown>) {
  const res = await fetch(
    `https://api.telegram.org/bot${env('TELEGRAM_BOT_TOKEN')}/${method}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }
  );
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.ok) {
    console.error(
      `[kiro] Telegram ${method} failed`,
      res.status,
      body?.description
    );
  }
  return body;
}

export function sendTelegram(text: string, buttons?: Button[][]) {
  return tg('sendMessage', {
    chat_id: env('TELEGRAM_CHAT_ID'),
    text,
    disable_web_page_preview: true,
    ...(buttons ? { reply_markup: { inline_keyboard: buttons } } : {}),
  });
}

// ---------- Shopify ----------

let cachedToken: { value: string; until: number } | null = null;

async function shopifyToken(): Promise<string> {
  if (cachedToken && cachedToken.until > Date.now()) return cachedToken.value;
  const res = await fetch(
    `https://${env('SHOPIFY_STORE')}/admin/oauth/access_token`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: env('SHOPIFY_CLIENT_ID'),
        client_secret: env('SHOPIFY_CLIENT_SECRET'),
      }),
    }
  );
  if (!res.ok) throw new Error(`Shopify token request failed: ${res.status}`);
  const body = await res.json();
  cachedToken = {
    value: body.access_token,
    until: Date.now() + 30 * 60 * 1000,
  };
  return body.access_token;
}

export async function shopify<T = any>(
  query: string,
  variables?: Record<string, unknown>
): Promise<T> {
  const res = await fetch(
    `https://${env('SHOPIFY_STORE')}/admin/api/${API_VERSION}/graphql.json`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-Shopify-Access-Token': await shopifyToken(),
      },
      body: JSON.stringify({ query, variables }),
    }
  );
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.errors) {
    throw new Error(
      `Shopify error ${res.status}: ${JSON.stringify(body.errors || body).slice(0, 300)}`
    );
  }
  return body.data;
}

/** Shopify signs webhooks with the app's client secret. */
export function verifyShopifyHmac(
  rawBody: string,
  hmacHeader: string | null
): boolean {
  if (!hmacHeader) return false;
  const digest = createHmac('sha256', env('SHOPIFY_CLIENT_SECRET'))
    .update(rawBody, 'utf8')
    .digest();
  const given = Buffer.from(hmacHeader, 'base64');
  return given.length === digest.length && timingSafeEqual(given, digest);
}

export type KiroOrder = {
  id: string; // gid
  legacyId: string;
  name: string;
  total: number;
  financial: string;
  gateways: string[];
  tags: string[];
  cancelled: boolean;
  fulfilled: boolean;
  alerted: boolean;
  items: { title: string; variant: string | null; qty: number }[];
  firstName: string;
  phone: string;
};

export async function getOrder(legacyId: string): Promise<KiroOrder | null> {
  const data = await shopify(
    `query($id: ID!) { order(id: $id) {
      id legacyResourceId name cancelledAt test tags displayFinancialStatus displayFulfillmentStatus paymentGatewayNames
      totalPriceSet { shopMoney { amount } }
      lineItems(first: 20) { nodes { title variantTitle quantity } }
      alerted: metafield(namespace: "${ALERT_NS}", key: "${ALERT_KEY}") { value }
    } }`,
    { id: `gid://shopify/Order/${legacyId}` }
  );
  const o = data.order;
  if (!o) return null;
  // Name and phone are protected customer data: fetched separately so a
  // permission problem there never blocks the alert.
  let firstName = '';
  let phone = '';
  try {
    const c = await shopify(
      `query($id: ID!) { order(id: $id) { phone shippingAddress { firstName phone } customer { firstName } } }`,
      { id: o.id }
    );
    firstName =
      c.order?.shippingAddress?.firstName || c.order?.customer?.firstName || '';
    phone = c.order?.shippingAddress?.phone || c.order?.phone || '';
  } catch {
    /* alert goes out without the WhatsApp button */
  }
  return {
    id: o.id,
    legacyId: String(o.legacyResourceId),
    name: o.name,
    total: Number(o.totalPriceSet.shopMoney.amount),
    financial: o.displayFinancialStatus,
    gateways: o.paymentGatewayNames || [],
    tags: o.tags || [],
    cancelled: Boolean(o.cancelledAt),
    fulfilled: o.displayFulfillmentStatus === 'FULFILLED',
    alerted: Boolean(o.alerted?.value),
    items: o.lineItems.nodes.map((li: any) => ({
      title: li.title,
      variant: li.variantTitle,
      qty: li.quantity,
    })),
    firstName,
    phone,
  };
}

export async function addTag(orderGid: string, tag: string) {
  const d = await shopify(
    `mutation($id: ID!, $tags: [String!]!) { tagsAdd(id: $id, tags: $tags) { userErrors { message } } }`,
    { id: orderGid, tags: [tag] }
  );
  const errs = d.tagsAdd.userErrors;
  if (errs.length) throw new Error(errs.map((e: any) => e.message).join('; '));
}

/** Cancels an unpaid COD order: no refund (nothing was paid), Shopify emails the customer. */
export async function cancelOrder(orderGid: string, note: string) {
  const d = await shopify(
    `mutation($id: ID!, $note: String) {
      orderCancel(orderId: $id, reason: CUSTOMER, restock: true, notifyCustomer: true, staffNote: $note) {
        orderCancelUserErrors { message }
      } }`,
    { id: orderGid, note }
  );
  const errs = d.orderCancel.orderCancelUserErrors;
  if (errs.length) throw new Error(errs.map((e: any) => e.message).join('; '));
}

/** Marks the order so the hourly backup job doesn't announce it again. */
export async function markAlerted(orderGid: string) {
  await shopify(
    `mutation($m: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $m) { userErrors { message } } }`,
    {
      m: [
        {
          ownerId: orderGid,
          namespace: ALERT_NS,
          key: ALERT_KEY,
          type: 'single_line_text_field',
          value: new Date().toISOString(),
        },
      ],
    }
  );
}

// ---------- messages ----------

export function isCod(o: Pick<KiroOrder, 'gateways'>) {
  return o.gateways.some((g) => /cash|cod/i.test(g));
}
export function hasTag(o: Pick<KiroOrder, 'tags'>, tag: string) {
  return o.tags.some((t) => t.toLowerCase() === tag);
}
export function inr(n: number) {
  return `₹${Number(n).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
}
function itemLabel(li: KiroOrder['items'][number]) {
  return `${li.qty} × ${li.title}${li.variant && li.variant !== 'Default Title' ? ` (${li.variant})` : ''}`;
}
export function adminLink(o: Pick<KiroOrder, 'legacyId'>) {
  const handle = env('SHOPIFY_STORE').replace('.myshopify.com', '');
  return `https://admin.shopify.com/store/${handle}/orders/${o.legacyId}`;
}
function waNumber(phone: string) {
  let d = String(phone || '').replace(/\D/g, '');
  if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  if (d.length === 10) d = `91${d}`;
  return d.length >= 11 ? d : '';
}

export function newOrderText(o: KiroOrder) {
  return [
    `🎉 New order ${o.name} – ${inr(o.total)}${isCod(o) ? ' (cash on delivery)' : ''}`,
    ...o.items.map((li) => `• ${itemLabel(li)}`),
    `Payment: ${String(o.financial || '')
      .toLowerCase()
      .replace(/_/g, ' ')}`,
    adminLink(o),
  ].join('\n');
}

export function codButtons(o: KiroOrder): Button[][] {
  const rows: Button[][] = [];
  const num = waNumber(o.phone);
  if (num) {
    const msg =
      `Hi${o.firstName ? ` ${o.firstName}` : ''}, thank you for your Kiro Prints order ${o.name}: ` +
      `${o.items.map(itemLabel).join(', ')}, ${inr(o.total)} to pay in cash on delivery.\n\n` +
      `Every piece is made specially for you, so please reply *YES* to confirm and we'll start making it. ` +
      `If we don't hear from you within 24 hours, the order will be cancelled.`;
    rows.push([
      {
        text: '📲 Send WhatsApp confirmation',
        url: `https://wa.me/${num}?text=${encodeURIComponent(msg)}`,
      },
    ]);
  }
  rows.push([
    { text: '✅ Customer said YES', callback_data: `ok:${o.legacyId}` },
    { text: '❌ Cancel order', callback_data: `cx:${o.legacyId}` },
  ]);
  return rows;
}

export function codText(o: KiroOrder) {
  return [
    `💵 COD order ${o.name} (${inr(o.total)}): confirm with the customer BEFORE printing.`,
    waNumber(o.phone)
      ? '1. Tap "Send WhatsApp confirmation".'
      : '1. No phone number on the order: open it in Shopify and message the customer.',
    '2. When they reply YES, tap "Customer said YES" (it tags the order and adds it to the print queue).',
    '3. No reply in 24 hours? Tap "Cancel order".',
  ].join('\n');
}

/** Full alert for a new order; COD orders get the buttons. */
export async function announceOrder(o: KiroOrder) {
  await sendTelegram(newOrderText(o));
  if (isCod(o) && !hasTag(o, CONFIRMED_TAG))
    await sendTelegram(codText(o), codButtons(o));
}
