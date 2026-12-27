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

export function turuqMappedProducts(lines, variantsById = new Map(), { exchangeType } = {}) {
  return (lines || [])
    .map((item) => {
      const variant = variantOf(item, variantsById);
      const uid = String(item.sku || variant?.sku || '').trim();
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

function exchangeItemName(item, variant) {
  const productTitle = variant?.productId?.title;
  if (productTitle) return String(productTitle);
  return String(item?.title || variant?.title || item?.sku || variant?.sku || 'Product');
}

function exchangeItemDescription(item, variantsById) {
  const variant = variantOf(item, variantsById);
  const qty = Math.max(1, Number(item.quantity) || 1);
  return `${exchangeItemName(item, variant)} (${itemVariantLabel(item, variant)}) x${qty}`;
}

/**
 * Gazelle stores its own stock and uses Turuq only as a courier.
 * Send exchanges as normal deliveries with collection instructions,
 * because the normal endpoint does not require products registered in Turuq.
 */
export function buildExchangeOrderPayload(order, customer, variantsById = new Map()) {
  const payload = buildNormalOrderPayload(order, customer, variantsById);
  const returned = (order?.bostaReturnItems || [])
    .map((item) => exchangeItemDescription(item, variantsById))
    .join('; ');
  const added = (order?.items || [])
    .map((item) => exchangeItemDescription(item, variantsById))
    .join('; ');
  const collect = returned || 'the original item from the customer';
  const ref = order?.shopifyOrderName || order?.shopifyOrderId || 'Gazelle exchange';

  payload.products = payload.products.map((product, index) => {
    const item = order.items[index];
    const variant = variantOf(item, variantsById);
    const id = item.variantId?._id || item.variantId || variant?._id;
    return {
      ...product,
      id: id ? String(id) : `exchange-${index + 1}`,
      name: `EXCHANGE - ${exchangeItemName(item, variant)}`,
      // Exchange lines often store 0 here; the amount to collect remains payload.total.
      price: Number(item.unitSellingPrice) > 0 ? product.price : priceString(variant?.sellingPrice),
      properties: [`EXCHANGE - استبدال: collect from customer: ${collect}`],
    };
  });

  payload.notes = [
    `EXCHANGE - استبدال ${ref}: deliver the new item and collect the old item from the customer.`,
    `COLLECT: ${collect}.`,
    added ? `DELIVER: ${added}.` : null,
    order?.verificationNote,
  ]
    .filter(Boolean)
    .join(' ')
    .slice(0, 500);

  return payload;
}

/** Collection-only return sent through the normal endpoint, without requiring Turuq product mapping. */
export function buildRefundOrderPayload(order, customer, variantsById = new Map()) {
  const lines = (order?.bostaReturnItems && order.bostaReturnItems.length)
    ? order.bostaReturnItems
    : (order?.items || []);
  const products = turuqNormalProducts({ items: lines }, variantsById).map((product, index) => {
    const item = lines[index];
    const variant = variantOf(item, variantsById);
    const id = item.variantId?._id || item.variantId || variant?._id;
    return {
      ...product,
      id: id ? String(id) : `refund-${index + 1}`,
      name: `RETURN - COLLECT FROM CUSTOMER - ${exchangeItemName(item, variant)}`,
      price: Number(item.unitSellingPrice) > 0 ? product.price : priceString(variant?.sellingPrice),
      properties: ['RETURN - مرتجع: collect this item from the customer and bring it to Gazelle warehouse.'],
    };
  });
  const collect = lines.map((item) => exchangeItemDescription(item, variantsById)).join('; ');
  const ref = order?.shopifyOrderName || order?.shopifyOrderId || 'Gazelle refund pickup';
  const integratorId = turuqIntegratorId(order);
  const payload = {
    customer: customerBlock(order, customer),
    products,
    total: 0,
    notes: [
      `RETURN - مرتجع ${ref}: COLLECTION ONLY. Collect the item from the customer and bring it to Gazelle warehouse. Do not deliver a package. Do not collect money.`,
      collect ? `COLLECT: ${collect}.` : null,
      order?.verificationNote,
    ]
      .filter(Boolean)
      .join(' ')
      .slice(0, 500),
  };
  if (integratorId) payload.integratorId = integratorId;
  return payload;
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
  if (lower.includes('governorate') || lower.includes('invalid address') || lower.includes('address')) {
    return `Turuq rejected the address (${city || 'unknown city'}). Use a supported governorate name, then retry.`;
  }
  if (lower.includes('unknown product identifier')) {
    return `${raw} Map these Gazelle SKUs in the Turuq dashboard, then retry.`;
  }
  if (lower.includes('integratorid already exists')) {
    return 'This order number is already on Turuq. Check the Turuq dashboard or retry Send.';
  }
  return raw;
}
