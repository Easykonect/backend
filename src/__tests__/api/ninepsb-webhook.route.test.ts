/**
 * 9PSB notification route: 9PSB resends anything not answered with code 00
 */

import { NextRequest } from 'next/server';

jest.mock('@/services/transfer-payment.service', () => ({
  handleTransferNotification: jest.fn(),
}));

import { handleTransferNotification } from '@/services/transfer-payment.service';
import { POST } from '@/app/api/webhooks/9psb/route';

const handle = handleTransferNotification as jest.Mock;

const notification = () =>
  new NextRequest('https://api.example.com/api/webhooks/9psb', {
    method: 'POST',
    headers: { authorization: 'Basic OXBzYjpzZWNyZXQ=' },
    body: JSON.stringify({ transaction: { sessionid: 'S1' }, hash: 'ABC' }),
  });

describe('POST /api/webhooks/9psb', () => {
  it('passes the body and credentials on, and acknowledges with code 00', async () => {
    handle.mockResolvedValue('processed');

    const response = await POST(notification());

    expect(handle).toHaveBeenCalledWith(
      JSON.stringify({ transaction: { sessionid: 'S1' }, hash: 'ABC' }),
      'Basic OXBzYjpzZWNyZXQ='
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, status: 'success', code: '00', message: 'Acknowledged' });
  });

  it('rejects bad credentials or a bad hash', async () => {
    handle.mockResolvedValue('unauthorized');

    const response = await POST(notification());

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      success: false,
      status: 'failed',
      code: 'S1',
      message: 'Invalid credentials or hash',
    });
  });

  it.each([
    ['the payment is not confirmed yet', () => handle.mockResolvedValue('retry')],
    ['processing fails', () => {
      jest.spyOn(console, 'error').mockImplementation(() => undefined);
      handle.mockRejectedValue(new Error('database unavailable'));
    }],
  ])('asks 9PSB to send it again when %s', async (_label, arrange) => {
    arrange();

    const response = await POST(notification());

    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(await response.json()).toMatchObject({ success: false, status: 'failed', code: '99' });
  });
});
