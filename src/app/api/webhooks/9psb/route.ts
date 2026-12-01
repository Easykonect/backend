/**
 * 9PSB payment notifications
 *
 * 9PSB posts here when money arrives in one of our one-time accounts. It
 * signs in with the Basic-auth username and password we gave it
 * (NINEPSB_NOTIFICATION_USERNAME / NINEPSB_NOTIFICATION_PASSWORD), and expects
 * {"success":true,"status":"success","code":"00","message":"Acknowledged"}
 * back. Any other answer makes it send the notification again, up to 5 times;
 * after that the background check finds the payment.
 *
 * URL to give 9PSB: https://<api domain>/api/webhooks/9psb
 */

import { NextRequest, NextResponse } from 'next/server';
import { handleTransferNotification } from '@/services/transfer-payment.service';

/** The answer 9PSB expects; anything but code 00 makes it try again */
const reply = (status: number, code: string, message: string) =>
  NextResponse.json(
    { success: code === '00', status: code === '00' ? 'success' : 'failed', code, message },
    { status }
  );

export async function POST(request: NextRequest) {
  const payload = await request.text();

  try {
    const result = await handleTransferNotification(payload, request.headers.get('authorization'));

    if (result === 'unauthorized') {
      return reply(401, 'S1', 'Invalid credentials or hash');
    }

    if (result === 'retry') {
      return reply(503, '99', 'Payment not confirmed yet');
    }

    return reply(200, '00', 'Acknowledged');
  } catch (error) {
    console.error('9PSB notification processing error:', error);
    return reply(500, '99', 'Temporary error');
  }
}

export async function GET() {
  return NextResponse.json({ status: 'ok', message: '9PSB notification endpoint is active' }, { status: 200 });
}
