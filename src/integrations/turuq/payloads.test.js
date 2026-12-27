import test from 'node:test';
import assert from 'node:assert/strict';
import { turuqGovernorate } from './address.js';
import {
  turuqIntegratorId,
  turuqPhone,
  buildNormalOrderPayload,
  buildRefundOrderPayload,
  validateNormalOrderPayload,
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

test('refund payload uses normal delivery fields and asks the courier to collect the return', () => {
  const order = {
    isReturnOrder: true,
    shopifyOrderId: 'M-1500',
    paymentMethod: 'cod',
    totalSellingPrice: 500,
    shippingFee: 50,
    shippingAddress: {
      fullName: 'Omar Hassan',
      phone: '01009876543',
      line1: '45 Tahrir St',
      city: 'Cairo',
    },
    items: [{ variantId: 'other', sku: 'GZ-OTHER', quantity: 1, unitSellingPrice: 500 }],
    bostaReturnItems: [{ variantId: 'ret', sku: 'GZ-RET', quantity: 2, unitSellingPrice: 0 }],
  };
  const variants = new Map([
    ['ret', { _id: 'ret', title: '40 / Black', color: 'Black', size: '40', sellingPrice: 500, productId: { title: 'Ankle Boots' } }],
  ]);
  const payload = buildRefundOrderPayload(order, { fullName: 'Omar Hassan', phone: '01009876543' }, variants);
  assert.equal(payload.type, undefined);
  assert.equal(payload.total, 0);
  assert.equal(payload.integratorId, 1_000_001_500);
  assert.equal(payload.customer.first_name, 'Omar');
  assert.equal(payload.products.length, 1);
  assert.equal(payload.products[0].id, 'ret');
  assert.equal(payload.products[0].UID, undefined);
  assert.equal(payload.products[0].quantity, 2);
  assert.equal(payload.products[0].price, '500.00');
  assert.match(payload.products[0].name, /COLLECT FROM CUSTOMER - Ankle Boots/);
  assert.match(payload.notes, /COLLECTION ONLY/);
  assert.match(payload.notes, /COLLECT: Ankle Boots \(Black \/ Size 40\) x2/);
  assert.deepEqual(validateNormalOrderPayload(payload), []);

  const fallback = buildRefundOrderPayload({ ...order, bostaReturnItems: [] }, null, variants);
  assert.equal(fallback.products[0].id, 'other');
  assert.deepEqual(validateNormalOrderPayload(fallback), []);
});

test('exchange uses normal delivery fields and tells the courier what to collect', async () => {
  const { buildExchangeOrderPayload } = await import('./payloads.js');
  const variants = new Map([
    ['old', { _id: 'old', sku: 'OLD-40', title: '40 / Black', color: 'Black', size: '40', productId: { title: 'Ankle Boots' } }],
    ['new', { _id: 'new', sku: 'NEW-40', title: '40 / Black', color: 'Black', size: '40', productId: { title: 'Knee-High Boots' } }],
  ]);
  const order = {
    isExchangeOrder: true,
    orderSource: 'manual',
    shopifyOrderId: 'M-1564',
    shopifyOrderName: 'M-1564',
    paymentMethod: 'cod',
    totalSellingPrice: 1200,
    exchangeCreditAmount: 1000,
    shippingFee: 50,
    shippingAddress: { fullName: 'Sara Ahmed', phone: '01012345678', line1: '15 El-Nasr St', city: 'Cairo' },
    items: [{ variantId: 'new', sku: 'NEW-40', quantity: 1, unitSellingPrice: 1200 }],
    bostaReturnItems: [{ variantId: 'old', sku: 'OLD-40', quantity: 1, unitSellingPrice: 1000 }],
  };
  const payload = buildExchangeOrderPayload(order, null, variants);
  assert.deepEqual(validateNormalOrderPayload(payload), []);
  assert.equal(payload.type, undefined);
  assert.equal(payload.total, 250);
  assert.equal(payload.integratorId, 1_000_001_564);
  assert.equal(payload.products.length, 1);
  assert.equal(payload.products[0].name, 'EXCHANGE - Knee-High Boots');
  assert.equal(payload.products[0].id, 'new');
  assert.equal(payload.products[0].UID, undefined);
  assert.match(payload.notes, /^EXCHANGE.*M-1564/);
  assert.match(payload.notes, /COLLECT: Ankle Boots \(Black \/ Size 40\) x1/);
  assert.match(payload.notes, /DELIVER: Knee-High Boots \(Black \/ Size 40\) x1/);
  assert.match(payload.products[0].properties[0], /Ankle Boots/);

  const long = buildExchangeOrderPayload({ ...order, verificationNote: 'x'.repeat(1000) }, null, variants);
  assert.equal(long.notes.length, 500);
  assert.match(long.notes, /COLLECT: Ankle Boots/);
});
