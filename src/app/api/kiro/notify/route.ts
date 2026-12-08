// Lets the hourly job in wacrm-knowledge-sync (ops.mjs) send its alerts to the
// owner's WhatsApp too. Body: { alerts: Alert[] }, signed like a Shopify webhook
// (base64 HMAC-SHA256 of the body with SHOPIFY_CLIENT_SECRET) in x-kiro-hmac.
import { NextResponse } from 'next/server';
import { shopifyReady, verifyShopifyHmac } from '@/lib/kiro/ops';
import { Alert, ownerNumber, sendOwnerAlert } from '@/lib/kiro/wa-owner';

export const maxDuration = 30;

export async function POST(req: Request) {
  if (!shopifyReady())
    return NextResponse.json(
      { ok: false, error: 'not configured' },
      { status: 503 }
    );
  const raw = await req.text();
  if (!verifyShopifyHmac(raw, req.headers.get('x-kiro-hmac'))) {
    return NextResponse.json({ ok: false }, { status: 401 });
  }
  if (!ownerNumber()) return NextResponse.json({ ok: true, whatsapp: 'off' });
  const { alerts } = JSON.parse(raw) as { alerts?: Alert[] };
  const errors: string[] = [];
  for (const a of alerts || []) {
    try {
      await sendOwnerAlert(a);
    } catch (e) {
      errors.push((e as Error).message);
    }
  }
  return NextResponse.json({
    ok: errors.length === 0,
    sent: (alerts || []).length - errors.length,
    errors,
  });
}
