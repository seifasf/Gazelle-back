import test from 'node:test';
import assert from 'node:assert/strict';
import { turuqGovernorate } from './address.js';
import {
  turuqIntegratorId,
  turuqPhone,
  turuqLineUid,
  buildNormalOrderPayload,
  buildExchangeOrderPayload,
  buildRefundOrderPayload,
  validateNormalOrderPayload,
  validateMappedOrderPayload,
  turuqFailureNeedsAddressFix,
  clearFailedShipmentsAfterAddressSave,
} from './payloads.js';

test('maps Cairo neighborhoods and Arabic city names to Turuq governorates', () => {
  assert.equal(turuqGovernorate('cairo'), 'Cairo');
  assert.equal(turuqGovernorate('زيتون'), 'Cairo');
  assert.equal(turuqGovernorate('Tagamou3'), 'Cairo');
  assert.equal(turuqGovernorate('الجيزة'), 'Giza');
  assert.equal(turuqGovernorate('Sharqia'), 'Sharkeya');
  assert.equal(turuqGovernorate('Faiyum'), 'Fayoum');
  assert.equal(turuqGovernorate('unknown-city'), null);
});

test('normalizes Egyptian phones to 01XXXXXXXXX', () => {
  assert.equal(turuqPhone('+201012345678'), '01012345678');
  assert.equal(turuqPhone('01012345678'), '01012345678');
});

test('Shopify orders keep the Shopify number; manual M- codes use the 1e9 range', () => {
  assert.equal(turuqIntegratorId({ shopifyOrderName: '#45349', shopifyOrderId: '99' }), 45349);
  assert.equal(
    turuqIntegratorId({ orderSource: 'manual', shopifyOrderId: 'M-1413', shopifyOrderName: 'M-1413' }),
    1_000_001_413
  );
});

test('normal create payload uses COD total, prepaid 0, and required product fields', () => {
  const order = {
    shopifyOrderName: '#45349',
    shopifyOrderId: '45349',
    paymentMethod: 'cod',
    totalSellingPrice: 750,
    shippingFee: 50,
    shippingAddress: {
      fullName: 'Ahmed Ali',
      phone: '01012345678',
      line1: '15 El-Nasr St',
      city: 'cairo',
      zone: 'Maadi',
    },
    items: [{ sku: 'GZ-1', quantity: 1, unitSellingPrice: 750, color: 'Black', size: 42 }],
  };
  const payload = buildNormalOrderPayload(order, { fullName: 'Ahmed Ali', phone: '01012345678' });
  assert.equal(payload.customer.governorate, 'Cairo');
  assert.equal(payload.customer.first_name, 'Ahmed');
  assert.equal(payload.integratorId, 45349);
  assert.equal(payload.products[0].price, '750.00');
  assert.equal(payload.products[0].weight, 0.5);
  assert.ok(payload.total > 0);
  assert.deepEqual(validateNormalOrderPayload(payload), []);

  const prepaid = buildNormalOrderPayload(
    { ...order, paymentMethod: 'online', onlinePaymentStatus: 'paid' },
    { fullName: 'Ahmed Ali' }
  );
  assert.equal(prepaid.total, 0);
});

test('refund payload uses mapped SKU UIDs and 01 phone', () => {
  const payload = buildRefundOrderPayload(
    {
      isReturnOrder: true,
      shopifyOrderId: 'M-1500',
      shippingAddress: {
        fullName: 'Omar Hassan',
        phone: '01009876543',
        line1: '45 Tahrir St',
        city: 'Cairo',
      },
      items: [{ sku: 'GZ-RET', quantity: 1, unitSellingPrice: 500 }],
    },
    { fullName: 'Omar Hassan', phone: '01009876543' }
  );
  assert.equal(payload.type, 'REFUND');
  assert.equal(payload.products[0].UID, 'GZ-RET');
  assert.equal(payload.handlesShipping, 'BRAND');
  assert.deepEqual(validateMappedOrderPayload(payload, { kind: 'refund' }), []);
});

test('exchange UID prefers Turuq id, then 13-digit barcode, then SKU', () => {
  assert.equal(turuqLineUid({ sku: 'GBMB-401-41' }, { turuqUid: '0001234567890' }), '0001234567890');
  assert.equal(turuqLineUid({ sku: 'GBMB-401-41' }, { barcode: '1010133088801' }), '1010133088801');
  assert.equal(turuqLineUid({ sku: 'GBMB-401-41' }, {}), 'GBMB-401-41');
  assert.equal(
    turuqLineUid(
      { sku: 'GBMB-401-41' },
      { shopifyVariantId: 'gid://shopify/ProductVariant/47799007346914' },
      { uidMode: 'shopifyVariant' }
    ),
    '47799007346914'
  );
});

test('exchange payload retry can send Shopify variant ids', () => {
  const variantsById = new Map([
    ['v1', { sku: 'GBMB-401-41', shopifyVariantId: 'gid://shopify/ProductVariant/47799007346914', sellingPrice: 900 }],
  ]);
  const payload = buildExchangeOrderPayload(
    {
      shopifyOrderName: 'M-1550',
      shippingAddress: { fullName: 'Omar Hassan', phone: '01009876543', line1: '45 Tahrir St', city: 'Cairo' },
      items: [{ sku: 'GBMB-401-41', variantId: 'v1', quantity: 1, unitSellingPrice: 900 }],
      bostaReturnItems: [{ sku: 'GBMB-401-41', variantId: 'v1', quantity: 1, unitSellingPrice: 900 }],
    },
    { fullName: 'Omar Hassan', phone: '01009876543' },
    variantsById,
    { uidMode: 'shopifyVariant' }
  );
  assert.equal(payload.products[0].UID, '47799007346914');
  assert.equal(payload.products[1].UID, '47799007346914');
});

test('saving address keeps Turuq SKU mapping failures and clears address failures', () => {
  assert.equal(
    turuqFailureNeedsAddressFix(
      'Unknown product identifier(s): GBMB-401-41 Map these Gazelle SKUs in the Turuq dashboard, then retry.'
    ),
    false
  );
  assert.equal(turuqFailureNeedsAddressFix('Turuq needs a street address'), true);

  const skuFail = {
    shippingMethod: 'turuq',
    turuqShipmentStatus: 'failed',
    turuqShipmentError: 'Unknown product identifier(s): GBMB-401-41',
  };
  clearFailedShipmentsAfterAddressSave(skuFail);
  assert.equal(skuFail.turuqShipmentStatus, 'failed');
  assert.match(skuFail.turuqShipmentError, /Unknown product identifier/);

  const addressFail = {
    shippingMethod: 'turuq',
    turuqShipmentStatus: 'failed',
    turuqShipmentError: 'Turuq rejected the address (Cairo). Use a supported governorate name, then retry.',
  };
  clearFailedShipmentsAfterAddressSave(addressFail);
  assert.equal(addressFail.turuqShipmentStatus, 'none');
  assert.equal(addressFail.turuqShipmentError, null);
});
