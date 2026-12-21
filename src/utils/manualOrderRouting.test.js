import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { resolveManualOrderCreateRouting } from './manualOrderRouting.js';

describe('resolveManualOrderCreateRouting', () => {
  it('sends a local shipping refund to Back from local, not Fulfillment', () => {
    assert.deepEqual(
      resolveManualOrderCreateRouting({
        customerReturn: true,
        shippingMethod: 'local_shipping',
      }),
      { initialStatus: 'back_from_local_shipping', localReturnIntent: 'failed' }
    );
  });

  it('keeps a local shipping exchange on Ready to ship for Fulfillment', () => {
    assert.deepEqual(
      resolveManualOrderCreateRouting({
        exchange: true,
        shippingMethod: 'local_shipping',
      }),
      { initialStatus: 'verified_ready_for_shipping', localReturnIntent: undefined }
    );
  });

  it('keeps Bosta refunds on Returning to Warehouse', () => {
    assert.equal(
      resolveManualOrderCreateRouting({
        customerReturn: true,
        shippingMethod: 'bosta',
      }).initialStatus,
      'returning_to_origin'
    );
  });

  it('keeps pickup refunds and Turuq refunds on Ready to ship', () => {
    assert.equal(
      resolveManualOrderCreateRouting({
        customerReturn: true,
        shippingMethod: 'pickup',
      }).initialStatus,
      'verified_ready_for_shipping'
    );
    assert.equal(
      resolveManualOrderCreateRouting({
        customerReturn: true,
        shippingMethod: 'turuq',
      }).initialStatus,
      'verified_ready_for_shipping'
    );
  });

  it('parks a preorder until stock is restocked', () => {
    assert.equal(
      resolveManualOrderCreateRouting({ preorder: true }).initialStatus,
      'preorder'
    );
  });
});
