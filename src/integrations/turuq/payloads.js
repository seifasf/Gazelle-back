import { isOrderPrepaid, omsCodCollectAmount } from '../../utils/omsCod.js';
import { digitsOnly, normalizeEgPhoneDigits } from '../../utils/phone.js';
import { turuqGovernorate } from './address.js';

export const TURUQ_DEFAULT_WEIGHT_KG = 0.5;

function money2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function priceString(n) {
  return money2(n).toFixed(2);
}

export function turuqPhone(phone) {
  const core = normalizeEgPhoneDigits(phone);
  if (core.length === 10) return `0${core}`;
  const digits = digitsOnly(phone);
  if (digits.startsWith('20') && digits.length >= 12) return `0${digits.slice(2, 12)}`;
  return digits;
}

export function splitCustomerName(fullName) {
  const parts = String(fullName || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (!parts.length) return { first_name: 'Customer', last_name: 'Gazelle', name: 'Customer' };
  if (parts.length === 1) return { first_name: parts[0], last_name: parts[0], name: parts[0] };
  return {
    first_name: parts[0],
    last_name: parts.slice(1).join(' '),
    name: parts.join(' '),
  };
}

/**
 * Turuq integratorId must be a unique positive integer.
 * Shopify orders use the Shopify order number.
 * Manual M-#### uses 1_000_000_000 + seq so it cannot collide with Shopify imports.
 */
export function turuqIntegratorId(order) {
  if (order?.turuqIntegratorId) {
    const stored = Number(order.turuqIntegratorId);
    if (Number.isInteger(stored) && stored > 0) return stored;
  }
  const shopifyName = String(order?.shopifyOrderName || '').replace(/\D/g, '');
  const shopifyNum = Number(shopifyName);
  const manualRef = String(order?.shopifyOrderId || '');
  const isManual = order?.orderSource === 'manual' || manualRef.startsWith('M-');
  if (isManual) {
    const seq = Number(manualRef.replace(/\D/g, '')) || shopifyNum;
    if (Number.isInteger(seq) && seq > 0) return 1_000_000_000 + seq;
  }
  if (Number.isInteger(shopifyNum) && shopifyNum > 0) return shopifyNum;
  const fallback = Number(String(order?._id || '').replace(/\D/g, '').slice(-9));
  if (Number.isInteger(fallback) && fallback > 0) return 2_000_000_000 + fallback;
  return null;
}

function variantOf(item, variantsById) {
  const id = item?.variantId?._id || item?.variantId;
  if (id && variantsById?.get) return variantsById.get(String(id)) || null;
  if (item?.variantId && typeof item.variantId === 'object') return item.variantId;
  return null;
}

function itemName(item, variant) {
  return variant?.title || item?.title || item?.sku || 'Product';
}

function itemVariantLabel(item, variant) {
  const color = item?.color || variant?.color;
  const size = item?.size ?? variant?.size;
  return [color, size != null && size !== '' ? `Size ${size}` : null].filter(Boolean).join(' / ') || 'Default';
}

export function turuqNormalProducts(order, variantsById = new Map()) {
  if (order?.isRepairOrder) {
    const total = Number(order.totalSellingPrice) || 0;
    return [
      {
        id: 'REPAIR',
        name: String(order.repairItemName || 'Repaired shoe'),
        quantity: 1,
        price: priceString(total),
        variant: 'Repair',
        weight: TURUQ_DEFAULT_WEIGHT_KG,
        properties: [],
      },
    ];
  }
  return (order?.items || []).map((item) => {
    const variant = variantOf(item, variantsById);
    const discount = Number(item.discountAmount) || 0;
    const row = {
      id: String(item.sku || variant?.sku || '').trim() || 'SKU',
      name: itemName(item, variant),
      quantity: Math.max(1, Number(item.quantity) || 1),
      price: priceString(item.unitSellingPrice),
      variant: itemVariantLabel(item, variant),
      weight: TURUQ_DEFAULT_WEIGHT_KG,
      properties: [],
    };
    if (discount > 0) row.discount = priceString(discount);
    if (variant?.shopifyVariantId) row.variant_id = String(variant.shopifyVariantId);
    return row;
  });
}

function shopifyVariantNumericId(item, variant) {
  const raw = variant?.shopifyVariantId || item?.variantId?.shopifyVariantId || item?.shopifyVariantId || '';
  return String(raw).replace(/\D/g, '');
}

/**
 * Turuq exchange/refund UID: stored Turuq id, 13-digit barcode, Gazelle SKU,
 * then Shopify variant id when retrying an unknown-product rejection.
 */
export function turuqLineUid(item, variant, { uidMode } = {}) {
  if (uidMode === 'shopifyVariant') {
    const numeric = shopifyVariantNumericId(item, variant);
    if (numeric) return numeric;
  }
  const mapped = String(variant?.turuqUid || item?.turuqUid || '').trim();
  if (mapped) return mapped;
  const barcode = String(variant?.barcode || item?.barcode || '').replace(/\D/g, '');
  if (/^\d{13}$/.test(barcode)) return barcode;
  return String(item?.sku || variant?.sku || '').trim();
}

export function turuqMappedProducts(lines, variantsById = new Map(), { exchangeType, uidMode } = {}) {
  return (lines || [])
    .map((item) => {
      const variant = variantOf(item, variantsById);
      const uid = turuqLineUid(item, variant, { uidMode });
      const qty = Math.max(1, Number(item.quantity) || 1);
      const row = {
        UID: uid,
        quantity: qty,
        price: money2(item.unitSellingPrice ?? variant?.sellingPrice),
        weight: TURUQ_DEFAULT_WEIGHT_KG,
      };
      if (exchangeType) row.type = exchangeType;
      return row;
    })
    .filter((row) => row.UID);
}

function customerBlock(order, customer, { strictPhone = false } = {}) {
  const fullName =
    order?.shippingAddress?.fullName || customer?.fullName || order?.customerId?.fullName || '';
  const names = splitCustomerName(fullName);
  const phone = turuqPhone(order?.shippingAddress?.phone || customer?.phone || '');
  const line1 = String(order?.shippingAddress?.line1 || '').trim();
  const line2 = String(order?.shippingAddress?.line2 || '').trim();
  const city = String(order?.shippingAddress?.city || '').trim();
  const zone = String(order?.shippingAddress?.zone || '').trim();
  const address = [line1, line2, zone, city].filter(Boolean).join(', ');
  const governorate = turuqGovernorate(city, zone);

  if (strictPhone) {
    return {
      name: names.name,
      phone,
      address,
      governorate,
    };
  }
  return {
    first_name: names.first_name,
    last_name: names.last_name,
    phone,
    address,
    governorate,
  };
}

export function turuqCodTotal(order) {
  if (!order) return 0;
  if (order.isReturnOrder || isOrderPrepaid(order)) return 0;
  return omsCodCollectAmount(order);
}

export function buildNormalOrderPayload(order, customer, variantsById = new Map()) {
  const notes = [
    order?.verificationNote,
    order?.isCreatorOrder ? 'Creator order' : null,
    order?.shopifyOrderName || order?.shopifyOrderId,
  ]
    .filter(Boolean)
    .join(' · ');
  const integratorId = turuqIntegratorId(order);
  const payload = {
    customer: customerBlock(order, customer),
    products: turuqNormalProducts(order, variantsById),
    total: turuqCodTotal(order),
  };
  if (notes) payload.notes = notes.slice(0, 500);
  if (integratorId) payload.integratorId = integratorId;
  return payload;
}

export function buildExchangeOrderPayload(order, customer, variantsById = new Map(), { uidMode } = {}) {
  const added = turuqMappedProducts(order?.items || [], variantsById, { exchangeType: 'ADDED', uidMode });
  const returned = turuqMappedProducts(order?.bostaReturnItems || [], variantsById, {
    exchangeType: 'RETURNED',
    uidMode,
  });
  return {
    customer: customerBlock(order, customer, { strictPhone: true }),
    products: [...returned, ...added],
    type: 'EXCHANGE',
    notes: String(order?.shopifyOrderName || order?.shopifyOrderId || 'Gazelle exchange'),
    priceDifference: turuqCodTotal(order),
    handlesShipping: 'BRAND',
  };
}

export function buildRefundOrderPayload(order, customer, variantsById = new Map(), { uidMode } = {}) {
  const lines = (order?.bostaReturnItems && order.bostaReturnItems.length)
    ? order.bostaReturnItems
    : (order?.items || []);
  return {
    customer: customerBlock(order, customer, { strictPhone: true }),
    products: turuqMappedProducts(lines, variantsById, { uidMode }),
    type: 'REFUND',
    notes: String(order?.shopifyOrderName || order?.shopifyOrderId || 'Gazelle refund pickup'),
    refundedAmount: 0,
    handlesShipping: 'BRAND',
  };
}

function phoneOk(phone, { strict = false } = {}) {
  const p = String(phone || '');
  if (strict) return /^01\d{9}$/.test(p);
  return p.replace(/\D/g, '').length >= 10;
}

export function validateNormalOrderPayload(payload) {
  const errors = [];
  const c = payload?.customer || {};
  if (!c.first_name) errors.push('Turuq needs the customer first name');
  if (!c.last_name) errors.push('Turuq needs the customer last name');
  if (!phoneOk(c.phone)) errors.push('Turuq needs a valid Egyptian phone number');
  if (!c.address || c.address.length < 2) errors.push('Turuq needs a street address');
  if (!c.governorate) {
    errors.push('City must map to a Turuq governorate (Cairo, Giza, Alexandria, …)');
  }
  if (!Array.isArray(payload?.products) || !payload.products.length) {
    errors.push('Turuq order needs at least one product');
  }
  for (const p of payload?.products || []) {
    if (!p.id || !p.name || !p.variant) errors.push(`Product ${p.id || '?'} is missing id, name, or variant`);
    if (!(Number(p.quantity) >= 1)) errors.push(`Product ${p.id} quantity must be at least 1`);
    if (!(Number(p.weight) > 0)) errors.push(`Product ${p.id} needs a weight`);
  }
  if (payload?.integratorId != null) {
    const id = Number(payload.integratorId);
    if (!Number.isInteger(id) || id <= 0) errors.push('Turuq integratorId must be a positive whole number');
  }
  if (!Number.isFinite(Number(payload?.total))) errors.push('Turuq total must be a number (0 for prepaid)');
  return errors;
}

export function validateMappedOrderPayload(payload, { kind }) {
  const errors = [];
  const c = payload?.customer || {};
  if (!c.name || c.name.length < 2) errors.push('Turuq needs the customer full name');
  if (!phoneOk(c.phone, { strict: true })) {
    errors.push('Turuq exchange/refund needs an 11-digit phone starting with 01');
  }
  if (!c.address || c.address.length < 2) errors.push('Turuq needs a street address');
  if (!c.governorate) {
    errors.push('City must map to a Turuq governorate (Cairo, Giza, Alexandria, …)');
  }
  if (!Array.isArray(payload?.products) || !payload.products.length) {
    errors.push('At least one product is required.');
  }
  for (const p of payload?.products || []) {
    if (!p.UID) errors.push('Each Turuq exchange/refund line needs a mapped SKU');
  }
  if (kind === 'exchange') {
    if (payload?.type !== 'EXCHANGE') errors.push('Exchange payload type must be EXCHANGE');
    if (!Number.isFinite(Number(payload?.priceDifference))) errors.push('priceDifference is required');
  }
  if (kind === 'refund') {
    if (payload?.type !== 'REFUND') errors.push('Refund payload type must be REFUND');
    if (!Number.isFinite(Number(payload?.refundedAmount))) errors.push('refundedAmount is required');
  }
  if (!['CUSTOMER', 'BRAND'].includes(payload?.handlesShipping)) {
    errors.push('handlesShipping must be CUSTOMER or BRAND');
  }
  return errors;
}

export function explainTuruqCreateError(message, payload) {
  const raw = String(message || '');
  const lower = raw.toLowerCase();
  const city = payload?.customer?.governorate || payload?.customer?.address || '';
  if (lower.includes('unknown product identifier')) {
    return `${raw} Map these Gazelle SKUs in the Turuq dashboard, then retry.`;
  }
  if (lower.includes('governorate') || lower.includes('invalid address') || lower.includes('address')) {
    return `Turuq rejected the address (${city || 'unknown city'}). Use a supported governorate name, then retry.`;
  }
  if (lower.includes('integratorid already exists')) {
    return 'This order number is already on Turuq. Check the Turuq dashboard or retry Send.';
  }
  return raw;
}

/** Address / phone / governorate failures can be retried after Fix address. SKU mapping cannot. */
export function turuqFailureNeedsAddressFix(message) {
  const msg = String(message || '').toLowerCase();
  if (!msg) return false;
  if (/unknown product|product identifier|mapped sku|map these gazelle skus/.test(msg)) return false;
  return /governorate|invalid address|street address|missing street|needs a street|needs the customer|phone|city must map|\baddress\b/.test(
    msg
  );
}

/**
 * Bosta / Flextock failed creates are often address problems, so saving the ship-to
 * clears them for retry. Turuq SKU mapping failures must stay visible.
 */
export function clearFailedShipmentsAfterAddressSave(order) {
  if (!order) return order;
  if (order.bostaShipmentStatus === 'failed' && !order.bostaDeliveryId) {
    order.bostaShipmentStatus = 'none';
    order.bostaShipmentError = null;
  }
  if (order.flextockShipmentStatus === 'failed' && !order.flextockOrderCode) {
    order.flextockShipmentStatus = 'none';
    order.flextockShipmentError = null;
  }
  if (order.turuqShipmentStatus === 'failed' && !order.turuqOid) {
    const leftTuruq = order.shippingMethod !== 'turuq';
    if (leftTuruq || turuqFailureNeedsAddressFix(order.turuqShipmentError)) {
      order.turuqShipmentStatus = 'none';
      order.turuqShipmentError = null;
    }
  }
  return order;
}
