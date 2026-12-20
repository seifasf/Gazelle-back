import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  availableForParkedOrder,
  parkedLinesCoveredByStock,
  SOFT_QUEUE_STATUSES,
} from './preorderStock.js';

describe('preorderStock', () => {
  it('treats preorder as a soft queue that does not block other parked orders', () => {
    assert.equal(SOFT_QUEUE_STATUSES.has('preorder'), true);
    assert.equal(SOFT_QUEUE_STATUSES.has('pending_verification'), false);
  });

  it('covers a line when warehouse real minus pipeline holds meets qty', () => {
    const stockById = new Map([['v1', { real: 2, hold: 1 }]]);
    const holds = new Map([['v1', 1]]);
    assert.equal(
      parkedLinesCoveredByStock([{ variantId: 'v1', quantity: 1 }], stockById, holds),
      true
    );
    assert.equal(
      parkedLinesCoveredByStock([{ variantId: 'v1', quantity: 2 }], stockById, holds),
      false
    );
  });

  it('requires every line on a multi-SKU preorder', () => {
    const stockById = new Map([
      ['v1', { real: 3, hold: 0 }],
      ['v2', { real: 0, hold: 0 }],
    ]);
    const holds = new Map();
    assert.equal(
      parkedLinesCoveredByStock(
        [
          { variantId: 'v1', quantity: 1 },
          { variantId: 'v2', quantity: 1 },
        ],
        stockById,
        holds
      ),
      false
    );
  });

  it('computes leftover shelf after competing holds', () => {
    assert.equal(availableForParkedOrder(5, 2), 3);
    assert.equal(availableForParkedOrder(0, 0), 0);
  });
});
