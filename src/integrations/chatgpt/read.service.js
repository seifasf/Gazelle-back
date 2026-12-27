import mongoose from 'mongoose';
import Order from '../../models/Order.js';
import OrderStatusHistory from '../../models/OrderStatusHistory.js';
import Product from '../../models/Product.js';
import Variant from '../../models/Variant.js';
import { ORDER_STATUSES, SHIPPING_METHODS, ORDER_SOURCES } from '../../constants/index.js';
import { omsCodCollectAmount } from '../../utils/omsCod.js';

export class ReadError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

const ORDER_FIELDS = [
  'shopifyOrderId', 'shopifyOrderName', 'orderSource', 'manualSource', 'shippingMethod',
  'shippingAddress.city', 'shippingAddress.zone', 'paymentMethod', 'shippingFee',
  'onlinePaymentStatus', 'internalStatus', 'bostaTrackingNumber', 'bostaShipmentStatus',
  'flextockTrackingNumber', 'flextockOrderCode', 'flextockOrderStatus', 'flextockShipmentStatus',
  'turuqOid', 'turuqTrackingNumber', 'turuqOrderStatus', 'turuqShipmentStatus',
  'totalSellingPrice', 'discountAmount', 'cancellationReason', 'returnReason',
  'refundAmount', 'refundPaid', 'refundPaidAt', 'isExchangeOrder', 'isReturnOrder',
  'isRepairOrder', 'isPreorder', 'exchangeCreditAmount', 'exchangeFromOrderId',
  'returnFromOrderId', 'items.variantId', 'items.sku', 'items.quantity',
  'items.unitSellingPrice', 'bostaReturnItems.variantId', 'bostaReturnItems.sku',
  'bostaReturnItems.quantity', 'bostaReturnItems.unitSellingPrice',
  'placedAt', 'verifiedAt', 'deliveredAt', 'updatedAt', 'delayedUntil',
].join(' ');

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const page = {
  page: { type: 'integer', minimum: 1, maximum: 10000, default: 1, description: 'Page number, starting at 1.' },
  limit: { type: 'integer', minimum: 1, maximum: 100, default: 20, description: 'Results per page (1-100).' },
};
const dates = {
  from: { type: 'string', format: 'date', description: 'First order placement date, inclusive, YYYY-MM-DD (Africa/Cairo).' },
  to: { type: 'string', format: 'date', description: 'Last order placement date, inclusive, YYYY-MM-DD (Africa/Cairo).' },
};
const orderFilters = {
  status: {
    type: 'string',
    description: `One or more comma-separated statuses: ${ORDER_STATUSES.join(', ')}.`,
  },
  type: {
    type: 'string',
    enum: ['normal', 'return', 'exchange', 'repair', 'preorder'],
    description: 'Order type.',
  },
  shippingMethod: { type: 'string', enum: SHIPPING_METHODS, description: 'Shipping method.' },
  paymentMethod: { type: 'string', enum: ['cod', 'online'], description: 'Payment method.' },
  source: { type: 'string', enum: ORDER_SOURCES, description: 'Where the order was created.' },
  sku: { type: 'string', maxLength: 100, description: 'Exact SKU in the order items or collected return items.' },
  ...dates,
};

function validate(properties, input, required = []) {
  if (input == null) input = {};
  if (typeof input !== 'object' || Array.isArray(input)) throw new ReadError('Parameters must be an object');
  const out = {};
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(properties, key)) throw new ReadError(`Unknown parameter: ${key}`);
  }
  for (const [key, spec] of Object.entries(properties)) {
    let value = input[key];
    if (value === undefined || value === '') {
      if (required.includes(key)) throw new ReadError(`Missing required parameter: ${key}`);
      if (spec.default !== undefined) out[key] = spec.default;
      continue;
    }
    if (spec.type === 'integer') {
      if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
      if (!Number.isInteger(value)) throw new ReadError(`${key} must be an integer`);
      if (value < spec.minimum || value > spec.maximum) {
        throw new ReadError(`${key} must be between ${spec.minimum} and ${spec.maximum}`);
      }
    } else if (spec.type === 'boolean') {
      if (value === 'true') value = true;
      if (value === 'false') value = false;
      if (typeof value !== 'boolean') throw new ReadError(`${key} must be true or false`);
    } else {
      if (typeof value !== 'string') throw new ReadError(`${key} must be a string`);
      value = value.trim();
      if (!value) throw new ReadError(`${key} must not be empty`);
      if (value.length > (spec.maxLength || 1000)) throw new ReadError(`${key} is too long`);
    }
    if (spec.enum && !spec.enum.includes(value)) {
      throw new ReadError(`${key} must be one of: ${spec.enum.join(', ')}`);
    }
    out[key] = value;
  }
  return out;
}

function cairoOffsetMs(date) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'Africa/Cairo',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date).map((p) => [p.type, p.value])
  );
  const local = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return local - Math.floor(date.getTime() / 1000) * 1000;
}

export function cairoDayStart(value, addDays = 0) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new ReadError('Dates must use YYYY-MM-DD');
  const utc = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(utc.getTime()) || utc.toISOString().slice(0, 10) !== value) {
    throw new ReadError('Invalid date');
  }
  utc.setUTCDate(utc.getUTCDate() + addDays);
  const first = new Date(utc.getTime() - cairoOffsetMs(utc));
  return new Date(utc.getTime() - cairoOffsetMs(first));
}

function orderQuery(p) {
  const and = [];
  if (p.status) {
    const statuses = p.status.split(',').map((s) => s.trim()).filter(Boolean);
    const invalid = statuses.filter((s) => !ORDER_STATUSES.includes(s));
    if (!statuses.length || invalid.length) throw new ReadError(`Invalid status: ${invalid.join(', ') || p.status}`);
    and.push({ internalStatus: { $in: statuses } });
  }
  if (p.type === 'return') and.push({ isReturnOrder: true, isExchangeOrder: { $ne: true } });
  if (p.type === 'exchange') and.push({ isExchangeOrder: true });
  if (p.type === 'repair') and.push({ isRepairOrder: true });
  if (p.type === 'preorder') and.push({ isPreorder: true });
  if (p.type === 'normal') {
    and.push({
      isReturnOrder: { $ne: true },
      isExchangeOrder: { $ne: true },
      isRepairOrder: { $ne: true },
    });
  }
  if (p.shippingMethod) and.push({ shippingMethod: p.shippingMethod });
  if (p.paymentMethod) and.push({ paymentMethod: p.paymentMethod });
  if (p.source) and.push({ orderSource: p.source });
  if (p.sku) {
    const sku = new RegExp(`^${escapeRegex(p.sku)}$`, 'i');
    and.push({ $or: [{ 'items.sku': sku }, { 'bostaReturnItems.sku': sku }] });
  }
  if (p.from || p.to) {
    const range = {};
    if (p.from) range.$gte = cairoDayStart(p.from);
    if (p.to) range.$lt = cairoDayStart(p.to, 1);
    if (range.$gte && range.$lt && range.$gte >= range.$lt) throw new ReadError('from must be on or before to');
    and.push({ placedAt: range });
  }
  return and.length ? { $and: and } : {};
}

function orderType(o) {
  if (o.isExchangeOrder) return 'exchange';
  if (o.isReturnOrder) return 'return';
  if (o.isRepairOrder) return 'repair';
  return 'normal';
}

function orderRef(o) {
  return o.shopifyOrderName || o.shopifyOrderId || String(o._id);
}

async function serializeOrders(orders) {
  const variantIds = new Set();
  const linkedIds = new Set();
  for (const o of orders) {
    for (const i of [...(o.items || []), ...(o.bostaReturnItems || [])]) {
      if (i.variantId) variantIds.add(String(i.variantId));
    }
    if (o.exchangeFromOrderId) linkedIds.add(String(o.exchangeFromOrderId));
    if (o.returnFromOrderId) linkedIds.add(String(o.returnFromOrderId));
  }
  const [variants, linked] = await Promise.all([
    variantIds.size
      ? Variant.find({ _id: { $in: [...variantIds] } }).select('title color size productId')
        .populate('productId', 'title').lean()
      : [],
    linkedIds.size
      ? Order.find({ _id: { $in: [...linkedIds] } }).select('shopifyOrderName shopifyOrderId').lean()
      : [],
  ]);
  const byVariant = new Map(variants.map((v) => [String(v._id), v]));
  const byOrder = new Map(linked.map((o) => [String(o._id), orderRef(o)]));
  const line = (i) => {
    const v = byVariant.get(String(i.variantId || ''));
    return {
      sku: i.sku || null,
      product: v?.productId?.title || i.title || v?.title || null,
      color: i.color || v?.color || null,
      size: i.size ?? v?.size ?? null,
      quantity: i.quantity ?? null,
      unitPrice: i.unitSellingPrice ?? null,
    };
  };
  return orders.map((o) => {
    let trackingNumber = null;
    let courierStatus = null;
    let shipmentStatus = null;
    if (o.shippingMethod === 'turuq') {
      trackingNumber = o.turuqOid || o.turuqTrackingNumber || null;
      courierStatus = o.turuqOrderStatus || null;
      shipmentStatus = o.turuqShipmentStatus || 'none';
    } else if (o.shippingMethod === 'flextock') {
      trackingNumber = o.flextockTrackingNumber || o.flextockOrderCode || null;
      courierStatus = o.flextockOrderStatus || null;
      shipmentStatus = o.flextockShipmentStatus || 'none';
    } else if (!o.shippingMethod || o.shippingMethod === 'bosta') {
      trackingNumber = o.bostaTrackingNumber || null;
      shipmentStatus = o.bostaShipmentStatus || 'none';
    }
    return {
      id: String(o._id),
      orderNumber: orderRef(o),
      type: orderType(o),
      isPreorder: Boolean(o.isPreorder),
      status: o.internalStatus,
      source: o.orderSource || null,
      placedAt: o.placedAt || null,
      deliveredAt: o.deliveredAt || null,
      updatedAt: o.updatedAt || null,
      delayedUntil: o.delayedUntil || null,
      city: o.shippingAddress?.city || null,
      zone: o.shippingAddress?.zone || null,
      currency: 'EGP',
      paymentMethod: o.paymentMethod || null,
      onlinePaymentStatus: o.onlinePaymentStatus || null,
      totalSellingPrice: o.totalSellingPrice ?? 0,
      discountAmount: o.discountAmount ?? 0,
      shippingFee: o.shippingFee ?? 0,
      cashToCollect: omsCodCollectAmount(o),
      shipping: {
        method: o.shippingMethod || null,
        trackingNumber,
        courierStatus,
        shipmentStatus,
      },
      items: (o.items || []).map(line),
      collectItems: (o.bostaReturnItems || []).map(line),
      originalOrder: byOrder.get(String(o.exchangeFromOrderId || o.returnFromOrderId || '')) || null,
      returnReason: o.returnReason || null,
      cancellationReason: o.cancellationReason || null,
      refundAmount: o.refundAmount ?? 0,
      exchangeCreditAmount: o.exchangeCreditAmount ?? 0,
      refundPaid: Boolean(o.refundPaid),
      refundPaidAt: o.refundPaidAt || null,
    };
  });
}

function pagination(total, p, count) {
  return {
    page: p.page,
    limit: p.limit,
    total,
    hasMore: (p.page - 1) * p.limit + count < total,
  };
}

async function listOrders(p) {
  const query = orderQuery(p);
  const [orders, total] = await Promise.all([
    Order.find(query).select(ORDER_FIELDS).sort({ placedAt: -1, _id: -1 })
      .skip((p.page - 1) * p.limit).limit(p.limit).lean(),
    Order.countDocuments(query),
  ]);
  return { data: await serializeOrders(orders), pagination: pagination(total, p, orders.length) };
}

async function getOrder({ orderNumber }) {
  const ref = orderNumber.trim();
  const candidates = [ref];
  if (/^\d+$/.test(ref)) candidates.push(`#${ref}`);
  if (/^m-\d+$/i.test(ref)) candidates.push(ref.toUpperCase());
  const or = [{ shopifyOrderName: { $in: candidates } }];
  if (mongoose.isValidObjectId(ref) && /^[a-f0-9]{24}$/i.test(ref)) or.push({ _id: ref });
  const orders = await Order.find({ $or: or }).select(ORDER_FIELDS).limit(2).lean();
  if (!orders.length) throw new ReadError('Order not found', 404);
  if (orders.length > 1) throw new ReadError('Multiple orders match; use the order id', 409);
  const order = orders[0];
  const [[data], history] = await Promise.all([
    serializeOrders([order]),
    OrderStatusHistory.find({ orderId: order._id }).select('fromStatus toStatus source createdAt')
      .sort({ createdAt: -1 }).limit(50).lean(),
  ]);
  return {
    data: {
      ...data,
      history: history.map((h) => ({
        fromStatus: h.fromStatus || null,
        toStatus: h.toStatus,
        source: h.source,
        at: h.createdAt,
      })),
    },
  };
}

async function summarizeOrders(p) {
  const rows = await Order.aggregate([
    { $match: orderQuery(p) },
    {
      $group: {
        _id: '$internalStatus',
        count: { $sum: 1 },
        totalSellingPrice: { $sum: { $ifNull: ['$totalSellingPrice', 0] } },
        refundAmount: { $sum: { $ifNull: ['$refundAmount', 0] } },
      },
    },
    { $sort: { _id: 1 } },
  ]);
  return {
    currency: 'EGP',
    totalOrders: rows.reduce((sum, r) => sum + r.count, 0),
    data: rows.map((r) => ({
      status: r._id,
      count: r.count,
      totalSellingPrice: Math.round(r.totalSellingPrice * 100) / 100,
      refundAmount: Math.round(r.refundAmount * 100) / 100,
    })),
  };
}

async function listInventory(p) {
  const and = [];
  const productQuery = {};
  if (p.productStatus !== 'all') productQuery.status = p.productStatus;
  if (p.q) {
    const search = new RegExp(escapeRegex(p.q), 'i');
    const matching = await Product.find({ ...productQuery, title: search }).select('_id').lean();
    and.push({
      $or: [
        { productId: { $in: matching.map((x) => x._id) } },
        { sku: search },
        { barcode: search },
      ],
    });
  }
  if (p.productStatus !== 'all') {
    const products = await Product.find(productQuery).select('_id').lean();
    and.push({ productId: { $in: products.map((x) => x._id) } });
  }
  if (p.sku) and.push({ sku: new RegExp(`^${escapeRegex(p.sku)}$`, 'i') });
  if (p.size) and.push({ size: new RegExp(`^${escapeRegex(p.size)}$`, 'i') });
  if (p.color) and.push({ color: new RegExp(`^${escapeRegex(p.color)}$`, 'i') });
  if (p.stock === 'out_of_stock') and.push({ realStock: { $lte: 0 } });
  if (p.stock === 'in_stock') and.push({ realStock: { $gt: 0 } });
  if (p.stock === 'low_stock') {
    and.push({ $expr: { $lte: [{ $ifNull: ['$realStock', 0] }, { $ifNull: ['$lowStockThreshold', 5] }] } });
  }
  const query = and.length ? { $and: and } : {};
  const [variants, total] = await Promise.all([
    Variant.find(query)
      .select('productId sku barcode title color size sellingPrice realStock onHoldStock onlineStock lowStockThreshold')
      .populate('productId', 'title status')
      .sort({ sku: 1, _id: 1 }).skip((p.page - 1) * p.limit).limit(p.limit).lean(),
    Variant.countDocuments(query),
  ]);
  return {
    currency: 'EGP',
    data: variants.map((v) => ({
      id: String(v._id),
      product: v.productId?.title || null,
      productStatus: v.productId?.status || null,
      sku: v.sku,
      barcode: v.barcode || null,
      color: v.color || null,
      size: v.size ?? null,
      sellingPrice: v.sellingPrice ?? null,
      warehouseStock: v.realStock ?? 0,
      onHoldStock: v.onHoldStock ?? 0,
      shopifyOnlineStock: v.onlineStock ?? 0,
      lowStockThreshold: v.lowStockThreshold ?? 5,
    })),
    pagination: pagination(total, p, variants.length),
  };
}

export const READ_OPERATIONS = [
  {
    name: 'list_orders',
    path: '/orders',
    description: 'List Gazelle orders, newest first. Filter by status, type, courier, payment, SKU, or placement date. Use status=pending_refund for pending refunds.',
    properties: { ...orderFilters, ...page },
    required: [],
    run: listOrders,
  },
  {
    name: 'get_order',
    path: '/orders/{orderNumber}',
    description: 'Get one Gazelle order and its recent status history by order number, for example M-1564 or #46201, or by its Gazelle id.',
    properties: {
      orderNumber: { type: 'string', maxLength: 100, description: 'Order number such as M-1564, #46201, 46201, or the Gazelle order id.' },
    },
    required: ['orderNumber'],
    run: getOrder,
  },
  {
    name: 'summarize_orders',
    path: '/orders-summary',
    description: 'Count all matching Gazelle orders grouped by status, with sums of selling prices and recorded refund amounts in EGP. These sums are raw totals, not accounting revenue.',
    properties: orderFilters,
    required: [],
    run: summarizeOrders,
  },
  {
    name: 'list_inventory',
    path: '/inventory',
    description: 'List Gazelle product variants and stock. Search by product name, SKU, barcode, size, or color. warehouseStock is the Gazelle warehouse source of truth.',
    properties: {
      q: { type: 'string', maxLength: 100, description: 'Search product name, SKU, or barcode.' },
      sku: { type: 'string', maxLength: 100, description: 'Exact SKU.' },
      size: { type: 'string', maxLength: 30, description: 'Exact size.' },
      color: { type: 'string', maxLength: 60, description: 'Exact color.' },
      productStatus: { type: 'string', enum: ['active', 'draft', 'archived', 'all'], default: 'active', description: 'Product status. Defaults to active.' },
      stock: { type: 'string', enum: ['all', 'in_stock', 'out_of_stock', 'low_stock'], default: 'all', description: 'Filter warehouse stock. low_stock means warehouse stock is at or below its threshold.' },
      ...page,
    },
    required: [],
    run: listInventory,
  },
];

export async function runReadOperation(name, input = {}) {
  const op = READ_OPERATIONS.find((o) => o.name === name);
  if (!op) throw new ReadError('Unknown operation', 404);
  const params = validate(op.properties, input, op.required);
  return op.run(params);
}
