import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { shouldQueuePendingRefund } from './pendingRefundQueue.js';

describe('shouldQueuePendingRefund', () => {
  it('queues COD refund pickups', () => {
    assert.equal(
      shouldQueuePendingRefund({ isReturnOrder: true, paymentMethod: 'cod' }),
      true
    );
  });

  it('queues online-payment refund pickups', () => {
    assert.equal(
      shouldQueuePendingRefund({ isReturnOrder: true, paymentMethod: 'online' }),
      true
    );
  });

  it('queues exchange credit for COD and online', () => {
    assert.equal(
      shouldQueuePendingRefund({
        isExchangeOrder: true,
        exchangeCreditAmount: 200,
        paymentMethod: 'cod',
      }),
      true
    );
    assert.equal(
      shouldQueuePendingRefund({
        isExchangeOrder: true,
        exchangeCreditAmount: 200,
        paymentMethod: 'online',
      }),
      true
    );
  });

  it('skips already-paid refunds and exchanges with no credit', () => {
    assert.equal(
      shouldQueuePendingRefund({ isReturnOrder: true, refundPaid: true }),
      false
    );
    assert.equal(
      shouldQueuePendingRefund({ isExchangeOrder: true, exchangeCreditAmount: 0 }),
      false
    );
  });
});
