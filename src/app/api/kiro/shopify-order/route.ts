// Shopify "orders/create" webhook: sends the owner the new-order alert on
// Telegram within seconds (COD orders get the confirm/cancel buttons), then marks
// the order so the hourly backup job in wacrm-knowledge-sync skips it.
import { NextResponse, after } from 'next/server';
import {
  getOrder,
  markAlerted,
  shopifyReady,
  verifyShopifyHmac,
} from '@/lib/kiro/ops';
import { announceOrder } from '@/lib/kiro/notify';

export const maxDuration = 30;

export async function POST(req: Request) {
  if (!shopifyReady())
    return NextResponse.json(
      { ok: false, error: 'not configured' },
      { status: 503 }
    );
  const raw = await req.text();
  if (!verifyShopifyHmac(raw, req.headers.get('x-shopify-hmac-sha256'))) {
    return NextResponse.json({ ok: false }, { status: 401 });
  }
  const payload = JSON.parse(raw);
  const legacyId = String(payload?.id ?? '');
  if (!/^\d+$/.test(legacyId) || payload?.test)
    return NextResponse.json({ ok: true });

  // Answer Shopify at once; do the work after the response.
  after(async () => {
    try {
      const order = await getOrder(legacyId);
      if (!order || order.alerted) return; // already announced (Shopify retries)
      await markAlerted(order.id);
      await announceOrder(order);
    } catch (e) {
      console.error('[kiro] order alert failed', e);
    }
  });
  return NextResponse.json({ ok: true });
}
