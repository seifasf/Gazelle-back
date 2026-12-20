import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ORDER_EXPORT_MAX,
  buildOrderExportRow,
  normalizeExportOrderIds,
  orderExportItems,
  orderExportLabel,
} from './orderExport.service.js';

test('normalizeExportOrderIds rejects empty, invalid, and oversized lists', () => {
  assert.throws(() => normalizeExportOrderIds([]), /Select at least one order/);
  assert.throws(() => normalizeExportOrderIds(['not-an-id']), /invalid/);
  const tooMany = Array.from({ length: ORDER_EXPORT_MAX + 1 }, (_, i) =>
    String(i + 1).padStart(24, 'a')
  );
  assert.throws(() => normalizeExportOrderIds(tooMany), /limited to/);
});

test('normalizeExportOrderIds dedupes valid ids and keeps request order', () => {
  const a = '64b0f2c8a1b2c3d4e5f60718';
  const b = '64b0f2c8a1b2c3d4e5f60719';
  assert.deepEqual(normalizeExportOrderIds([a, b, a, ` ${b} `]), [a, b]);
});

test('order export row uses list totals, SKU lines, and courier tracking', () => {
  const row = buildOrderExportRow({
    shopifyOrderName: '#46142',
    shopifyOrderId: '46142',
    orderSource: 'shopify',
    internalStatus: 'verified_ready_for_shipping',
    shippingMethod: 'turuq',
    paymentMethod: 'cod',
    shippingFee: 95,
    totalSellingPrice: 1490,
    shippingAddress: {
      fullName: 'Ahmed Ramadan',
      phone: '01012345678',
      city: 'Tanta',
      zone: 'Gharbia',
      line1: '55 el gish st',
    },
    items: [
      {
        sku: 'GMB-481-41',
        quantity: 1,
        variantId: { title: 'Bulky Black Plain', size: 41, color: 'Black', productId: { title: 'Bulky Black Plain' } },
      },
      {
        sku: 'GMB-484-45',
        quantity: 1,
        variantId: { title: 'Bulky Black Laces Loafer', size: 45, color: 'Black' },
      },
    ],
    turuqOid: '0123456789012',
    placedAt: '2026-12-19T13:53:00.000Z',
  });

  assert.equal(orderExportLabel({ shopifyOrderName: '46142' }), '#46142');
  assert.equal(row.order, '#46142');
  assert.equal(row.status, 'Ready to Ship');
  assert.equal(row.shipping, 'Turuq');
  assert.equal(row.payment, 'COD');
  assert.equal(row.units, 2);
  assert.equal(row.codCollect, 1610);
  assert.equal(row.tracking, '0123456789012');
  assert.match(row.items, /GMB-481-41/);
  assert.match(orderExportItems({ isRepairOrder: true, repairItemName: 'Loafer repair' }), /Loafer repair/);
});
