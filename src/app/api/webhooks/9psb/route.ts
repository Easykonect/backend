/**
 * 9PSB payment notifications
 *
 * 9PSB posts here when money arrives in one of our one-time accounts. It
 * signs in with the Basic-auth username and password we gave it
 * (NINEPSB_NOTIFICATION_USERNAME / NINEPSB_NOTIFICATION_PASSWORD), and expects
 * {"code":"00"} back. Any other answer makes it send the notification again,
 * up to 5 times; after that the background check finds the payment.
 *
 * URL to give 9PSB: https://<api domain>/api/webhooks/9psb
 */

import { NextRequest, NextResponse } from 'next/server';
import { handleTransferNotification } from '@/services/transfer-payment.service';

export async function POST(request: NextRequest) {
  const payload = await request.text();

  try {
    const result = await handleTransferNotification(payload, request.headers.get('authorization'));

    if (result === 'unauthorized') {
      return NextResponse.json({ code: 'S1', message: 'Invalid credentials or hash' }, { status: 401 });
    }

    if (result === 'retry') {
      return NextResponse.json({ code: '99', message: 'Payment not confirmed yet' }, { status: 503 });
    }

    return NextResponse.json({ code: '00', message: 'Success' }, { status: 200 });
  } catch (error) {
    console.error('9PSB notification processing error:', error);
    return NextResponse.json({ code: '99', message: 'Temporary error' }, { status: 500 });
  }
}

export async function GET() {
  return NextResponse.json({ status: 'ok', message: '9PSB notification endpoint is active' }, { status: 200 });
}
