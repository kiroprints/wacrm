// One-time: creates the owner-alert WhatsApp templates on the shop's WhatsApp
// account (connect-webhooks.mjs calls it). Signed like /api/kiro/notify.
import { NextResponse } from 'next/server';
import { shopifyReady, verifyShopifyHmac } from '@/lib/kiro/ops';
import { createTemplates } from '@/lib/kiro/wa-owner';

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
  try {
    return NextResponse.json({ ok: true, templates: await createTemplates() });
  } catch (e) {
    return NextResponse.json(
      { ok: false, error: (e as Error).message },
      { status: 500 }
    );
  }
}
