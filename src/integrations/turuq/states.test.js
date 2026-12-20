import test from 'node:test';
import assert from 'node:assert/strict';
import { mapTuruqStatusToInternal, TURUQ_INTERNAL } from './states.js';

test('maps Turuq Open API statuses onto OMS courier states', () => {
  assert.equal(mapTuruqStatusToInternal('pending'), TURUQ_INTERNAL.awaiting);
  assert.equal(mapTuruqStatusToInternal('packed'), TURUQ_INTERNAL.awaiting);
  assert.equal(mapTuruqStatusToInternal('pickedUp'), TURUQ_INTERNAL.picked);
  assert.equal(mapTuruqStatusToInternal('outForDelivery'), TURUQ_INTERNAL.transit);
  assert.equal(mapTuruqStatusToInternal('delivered'), TURUQ_INTERNAL.delivered);
  assert.equal(mapTuruqStatusToInternal('collected'), TURUQ_INTERNAL.delivered);
  assert.equal(mapTuruqStatusToInternal('unreachable'), TURUQ_INTERNAL.failed);
  assert.equal(mapTuruqStatusToInternal('returned'), 'back_from_turuq');
  assert.equal(mapTuruqStatusToInternal('cancelled'), TURUQ_INTERNAL.returned);
  assert.equal(mapTuruqStatusToInternal('RTW'), TURUQ_INTERNAL.returning);
  assert.equal(mapTuruqStatusToInternal('QC'), TURUQ_INTERNAL.returning);
});

test('unknown Turuq statuses stay unmapped', () => {
  assert.equal(mapTuruqStatusToInternal('totally_new_status'), null);
});
