import mongoose from 'mongoose';
import Order from '../models/Order.js';
import { omsCodCollectAmount } from '../utils/omsCod.js';

export const ORDER_EXPORT_MAX = 500;

export const STOCK_MANAGER_EXPORT_STATUSES = [
  'verified_ready_for_shipping',
  'repaired_shoe',
  'awaiting_bosta_pickup',
  'out_of_stock',
  'picked_up_by_bosta',
  'local_shipping',
  'back_from_local_shipping',
  'back_from_pickup',
  'back_from_flextock',
  'back_from_turuq',
  'in_transit',
  'returning_to_origin',
  'returned_awaiting_receipt',
  'returned_to_stock',
];

const STATUS_LABELS = {
  preorder: 'Preorder',
  pending_verification: 'Pending Verification',
  verified_ready_for_shipping: 'Ready to Ship',
  repaired_shoe: 'Repaired Shoe',
  awaiting_bosta_pickup: 'Awaiting courier pickup',
  picked_up_by_bosta: 'Picked Up',
  local_shipping: 'Local shipping',
  back_from_local_shipping: 'Back from local shipping',
  back_from_pickup: 'Back from pickup',
  back_from_flextock: 'Back from Flextock',
  back_from_turuq: 'Back from Turuq',
  in_transit: 'In Transit',
  delivered: 'Delivered',
  out_of_stock: 'Out of Stock',
  no_response: 'No Response',
  failed_delivery: 'Failed Delivery',
  refund_orders: 'Refund orders',
  returning_to_origin: 'Returning to Warehouse',
  returned_awaiting_receipt: 'Back at Bosta',
  pending_refund: 'Pending Refund',
  returned_to_stock: 'Returned to Stock',
  cancelled: 'Cancelled',
};

const SHIPPING_LABELS = {
  bosta: 'Bosta',
  flextock: 'Flextock',
  turuq: 'Turuq',
  local_shipping: 'Local shipping',
  pickup: 'Pick up',
};

const ORDER_EXPORT_COLUMNS = [
  { header: 'Order', key: 'order', width: 14 },
  { header: 'Source', key: 'source', width: 12 },
  { header: 'Type', key: 'type', width: 12 },
  { header: 'Status', key: 'status', width: 22 },
  { header: 'Customer', key: 'customer', width: 22 },
  { header: 'Phone', key: 'phone', width: 16 },
  { header: 'City', key: 'city', width: 14 },
  { header: 'Zone', key: 'zone', width: 16 },
  { header: 'Address', key: 'address', width: 40 },
  { header: 'Shipping', key: 'shipping', width: 14 },
  { header: 'Payment', key: 'payment', width: 12 },
  { header: 'Items', key: 'items', width: 48 },
  { header: 'Units', key: 'units', width: 8 },
  { header: 'Shipping fee (EGP)', key: 'shippingFee', width: 16 },
  { header: 'Goods total (EGP)', key: 'goodsTotal', width: 16 },
  { header: 'COD collect (EGP)', key: 'codCollect', width: 16 },
  { header: 'Tracking', key: 'tracking', width: 20 },
  { header: 'Placed', key: 'placed', width: 20 },
  { header: 'Note', key: 'note', width: 32 },
];

function httpError(message, statusCode) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

export function normalizeExportOrderIds(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const ids = [];
  const seen = new Set();
  for (const value of list) {
    const id = String(value || '').trim();
    if (!id || seen.has(id)) continue;
    if (!mongoose.isValidObjectId(id)) {
      throw httpError('One or more order ids are invalid', 400);
    }
    seen.add(id);
    ids.push(id);
  }
  if (!ids.length) throw httpError('Select at least one order to export', 400);
  if (ids.length > ORDER_EXPORT_MAX) {
    throw httpError(`Export is limited to ${ORDER_EXPORT_MAX} orders at a time`, 400);
  }
  return ids;
}

function isPlaceholderName(name) {
  const n = String(name || '').trim();
  return !n || /^unknown$/i.test(n);
}

function isPlaceholderPhone(phone) {
  const p = String(phone || '').trim();
  if (!p || /^unknown$/i.test(p)) return true;
  if (/^shopify-(cust|order)-/i.test(p)) return true;
  return p.replace(/\D/g, '').length < 10;
}

export function orderExportLabel(order) {
  const name = String(order?.shopifyOrderName || '').trim();
  if (name) return name.startsWith('#') || /^M-/i.test(name) ? name : `#${name}`;
  const id = String(order?.shopifyOrderId || '').trim();
  if (id) return /^M-/i.test(id) || id.startsWith('#') ? id : `#${id}`;
  return String(order?._id || '');
}

export function orderExportName(order) {
  const customer = order?.customerId && typeof order.customerId === 'object' ? order.customerId : null;
  const names = [order?.shippingAddress?.fullName, customer?.fullName];
  for (const name of names) {
    if (!isPlaceholderName(name)) return String(name).trim();
  }
  return '';
}

export function orderExportPhone(order) {
  const customer = order?.customerId && typeof order.customerId === 'object' ? order.customerId : null;
  const phones = [order?.shippingAddress?.phone, customer?.phone];
  for (const phone of phones) {
    if (!isPlaceholderPhone(phone)) return String(phone).trim();
  }
  return '';
}

export function orderExportType(order) {
  if (order?.isRepairOrder) return 'Repair';
  if (order?.isExchangeOrder) return 'Exchange';
  if (order?.isReturnOrder) return 'Return';
  if (order?.isCreatorOrder) return 'Creator';
  if (order?.isOfferOrder) return 'Offer';
  return 'Sale';
}

export function orderExportItems(order) {
  if (order?.isRepairOrder) return order.repairItemName || 'Repaired shoe';
  const lines = Array.isArray(order?.items) ? order.items : [];
  if (!lines.length) return '';
  return lines
    .map((line) => {
      const variant = line.variantId && typeof line.variantId === 'object' ? line.variantId : null;
      const title = variant?.productId?.title || variant?.title || line.title || line.sku || 'Item';
      const parts = [line.sku || variant?.sku, title].filter(Boolean);
      if (variant?.size != null || line.size != null) parts.push(String(variant?.size ?? line.size));
      if (variant?.color || line.color) parts.push(String(variant?.color || line.color));
      const qty = Number(line.quantity) || 0;
      return `${parts.join(' · ')}${qty ? ` ×${qty}` : ''}`;
    })
    .join('; ');
}

export function orderExportUnits(order) {
  if (order?.isRepairOrder) return 1;
  return (order?.items || []).reduce((sum, line) => sum + (Number(line.quantity) || 0), 0);
}

export function orderExportTracking(order) {
  return (
    order?.bostaTrackingNumber
    || order?.flextockTrackingNumber
    || order?.flextockOrderCode
    || order?.turuqOid
    || order?.turuqTrackingNumber
    || ''
  );
}

function formatPlaced(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('en-GB', {
    timeZone: 'Africa/Cairo',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function buildOrderExportRow(order) {
  const address = order?.shippingAddress || {};
  return {
    order: orderExportLabel(order),
    source: order?.orderSource === 'manual' ? 'Manual' : 'Shopify',
    type: orderExportType(order),
    status: STATUS_LABELS[order?.internalStatus] || order?.internalStatus || '',
    customer: orderExportName(order),
    phone: orderExportPhone(order),
    city: address.city || '',
    zone: address.zone || '',
    address: [address.line1, address.line2].filter(Boolean).join(', '),
    shipping: SHIPPING_LABELS[order?.shippingMethod] || order?.shippingMethod || '',
    payment: order?.paymentMethod === 'online' ? 'Online' : 'COD',
    items: orderExportItems(order),
    units: orderExportUnits(order),
    shippingFee: Number(order?.shippingFee) || 0,
    goodsTotal: Number(order?.totalSellingPrice) || 0,
    codCollect: omsCodCollectAmount(order),
    tracking: orderExportTracking(order),
    placed: formatPlaced(order?.placedAt),
    note: String(order?.returnReasonNote || order?.localShippingNote || '').trim(),
  };
}

export async function exportSelectedOrdersExcel({ orderIds, role } = {}) {
  const ids = normalizeExportOrderIds(orderIds);
  const filter = { _id: { $in: ids } };
  if (role === 'stock_manager') {
    filter.internalStatus = { $in: STOCK_MANAGER_EXPORT_STATUSES };
  }

  const orders = await Order.find(filter)
    .select(
      'shopifyOrderName shopifyOrderId orderSource shippingAddress shippingMethod paymentMethod internalStatus items shippingFee totalSellingPrice exchangeCreditAmount isReturnOrder isExchangeOrder isRepairOrder isCreatorOrder isOfferOrder repairItemName returnReasonNote localShippingNote bostaTrackingNumber flextockTrackingNumber flextockOrderCode turuqOid turuqTrackingNumber placedAt customerId onlinePaymentStatus onlinePaidAt'
    )
    .populate('customerId', 'fullName phone')
    .populate({
      path: 'items.variantId',
      select: 'title color size sku productId',
      populate: { path: 'productId', select: 'title' },
    })
    .lean();

  const byId = new Map(orders.map((order) => [String(order._id), order]));
  const ordered = ids.map((id) => byId.get(id)).filter(Boolean);
  if (!ordered.length) {
    throw httpError('None of the selected orders can be exported', 404);
  }

  const ExcelJS = (await import('exceljs')).default;
  const { workbookBuffer, styleHeaderRow } = await import('../utils/excelExport.js');
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Orders');
  sheet.columns = ORDER_EXPORT_COLUMNS;
  styleHeaderRow(sheet);
  for (const order of ordered) sheet.addRow(buildOrderExportRow(order));

  const stamp = new Date().toISOString().slice(0, 10);
  const buffer = await workbookBuffer(workbook);
  return {
    buffer,
    filename: `gazelle-orders-${stamp}.xlsx`,
    total: ordered.length,
    requested: ids.length,
  };
}

export default {
  ORDER_EXPORT_MAX,
  STOCK_MANAGER_EXPORT_STATUSES,
  normalizeExportOrderIds,
  buildOrderExportRow,
  exportSelectedOrdersExcel,
};
