import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BOSTA_COURIER_ACTIVE_STATUSES,
  BOSTA_POLL,
  linkedBostaCourierQuery,
} from './pollPolicy.js';

test('scheduled Bosta polling stays slower than the old 3 / 15 / 30 minute loop', () => {
  assert.equal(BOSTA_POLL.statesEvery, '30 minutes');
  assert.equal(BOSTA_POLL.fallbackEvery, '2 hours');
  assert.equal(BOSTA_POLL.returnsEvery, '6 hours');
  assert.ok(BOSTA_POLL.statesLimit <= 40);
  assert.ok(BOSTA_POLL.fallbackLimit <= 30);
  assert.ok(BOSTA_POLL.returnsMaxPages <= 8);
});

test('courier poll only targets live Bosta shipments, not delivered history', () => {
  assert.equal(BOSTA_COURIER_ACTIVE_STATUSES.includes('delivered'), false);
  assert.equal(BOSTA_COURIER_ACTIVE_STATUSES.includes('cancelled'), false);
  assert.equal(BOSTA_COURIER_ACTIVE_STATUSES.includes('in_transit'), true);
  const query = linkedBostaCourierQuery();
  assert.deepEqual(query.internalStatus.$in, BOSTA_COURIER_ACTIVE_STATUSES);
});
