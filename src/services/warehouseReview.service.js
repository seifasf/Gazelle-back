import ExcelJS from 'exceljs';
import Order from '../models/Order.js';
import InventoryLedger from '../models/InventoryLedger.js';
import Variant from '../models/Variant.js';
import Product from '../models/Product.js';
import '../models/Customer.js';
import '../models/User.js';
import { workbookBuffer, styleHeaderRow } from '../utils/excelExport.js';

const WAREHOUSE_STATUSES = ['pending_verification', 'verified_ready_for_shipping'];

function dayKey(date) {
  if (!date) return 'unknown';
  return new Date(date).toISOString().slice(0, 10);
}

function queueDate(order) {
  if (order.internalStatus === 'verified_ready_for_shipping') {
    return order.verifiedAt || order.placedAt;
  }
  return order.placedAt;
}

function daysWaiting(fromDate) {
  if (!fromDate) return null;
  const ms = Date.now() - new Date(fromDate).getTime();
  return Math.max(0, Math.floor(ms / (1000 * 60 * 60 * 24)));
}

function statusLabel(status) {
  if (status === 'verified_ready_for_shipping') return 'Ready to ship (scan & pack)';
  if (status === 'pending_verification') return 'Pending verification';
  return status;
}

function flattenOrder(order) {
  const qDate = queueDate(order);
  const skus = (order.items || []).map((i) => `${i.sku}×${i.quantity}`).join(', ');
  const units = (order.items || []).reduce((s, i) => s + i.quantity, 0);
  const customer = order.customerId;
  return {
    queueDay: dayKey(qDate),
    queueAt: qDate,
    orderId: String(order._id),
    orderRef: order.shopifyOrderId,
    status: order.internalStatus,
    statusLabel: statusLabel(order.internalStatus),
    customerName: customer?.fullName || order.shippingAddress?.fullName || '—',
    phone: customer?.phone || order.shippingAddress?.phone || '',
    city: order.shippingAddress?.city || '',
    skus,
    units,
    valueEgp: order.totalSellingPrice ?? 0,
    paymentMethod: order.paymentMethod === 'online' ? 'Online' : 'COD',
    shippingMethod: order.shippingMethod || '',
    daysWaiting: daysWaiting(qDate),
    assignedStockManager: order.assignedStockManagerId?.name || '',
    placedAt: order.placedAt,
    verifiedAt: order.verifiedAt,
    isCreatorOrder: Boolean(order.isCreatorOrder),
  };
}

export async function getWarehouseBacklog({ from, to } = {}) {
  const orders = await Order.find({
    internalStatus: { $in: WAREHOUSE_STATUSES },
    $nor: [{
      internalStatus: 'verified_ready_for_shipping',
      isReturnOrder: true,
      isExchangeOrder: { $ne: true },
    }],
  })
    .populate('customerId', 'fullName phone')
    .populate('assignedStockManagerId', 'name')
    .sort({ verifiedAt: 1, placedAt: 1 })
    .lean();

  let rows = orders.map(flattenOrder);

  if (from || to) {
    rows = rows.filter((r) => {
      const d = r.queueDay;
      if (d === 'unknown') return false;
      if (from && d < String(from).slice(0, 10)) return false;
      if (to && d > String(to).slice(0, 10)) return false;
      return true;
    });
  }

  const byDay = {};
  for (const row of rows) {
    const key = row.queueDay;
    if (!byDay[key]) {
      byDay[key] = {
        day: key,
        orderCount: 0,
        pendingVerification: 0,
        readyToShip: 0,
        units: 0,
        valueEgp: 0,
        oldestDaysWaiting: 0,
      };
    }
    const bucket = byDay[key];
    bucket.orderCount += 1;
    bucket.units += row.units;
    bucket.valueEgp += row.valueEgp;
    if (row.status === 'pending_verification') bucket.pendingVerification += 1;
    if (row.status === 'verified_ready_for_shipping') bucket.readyToShip += 1;
    bucket.oldestDaysWaiting = Math.max(bucket.oldestDaysWaiting, row.daysWaiting ?? 0);
  }

  const dailySummary = Object.values(byDay).sort((a, b) => b.day.localeCompare(a.day));
  rows.sort((a, b) => {
    const dayCmp = b.queueDay.localeCompare(a.queueDay);
    if (dayCmp !== 0) return dayCmp;
    return (b.daysWaiting ?? 0) - (a.daysWaiting ?? 0);
  });

  const readyToShip = rows.filter((r) => r.status === 'verified_ready_for_shipping');
  const pendingVerification = rows.filter((r) => r.status === 'pending_verification');

  return {
    generatedAt: new Date().toISOString(),
    range: { from: from || null, to: to || null },
    totals: {
      orders: rows.length,
      readyToShip: readyToShip.length,
      pendingVerification: pendingVerification.length,
      units: rows.reduce((s, r) => s + r.units, 0),
      valueEgp: rows.reduce((s, r) => s + r.valueEgp, 0),
      oldestDaysWaiting: rows.reduce((m, r) => Math.max(m, r.daysWaiting ?? 0), 0),
    },
    dailySummary,
    orders: rows,
  };
}

export async function exportWarehouseBacklogExcel(query = {}) {
  const data = await getWarehouseBacklog(query);
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Gazelle OMS';
  workbook.created = new Date();

  const summarySheet = workbook.addWorksheet('Daily summary');
  summarySheet.columns = [
    { header: 'Queue day', key: 'day', width: 14 },
    { header: 'Orders waiting', key: 'orderCount', width: 16 },
    { header: 'Ready to ship', key: 'readyToShip', width: 14 },
    { header: 'Pending verify', key: 'pendingVerification', width: 16 },
    { header: 'Units', key: 'units', width: 10 },
    { header: 'Value (EGP)', key: 'valueEgp', width: 14 },
    { header: 'Oldest wait (days)', key: 'oldestDaysWaiting', width: 18 },
  ];
  for (const row of data.dailySummary) summarySheet.addRow(row);
  styleHeaderRow(summarySheet);

  const ordersSheet = workbook.addWorksheet('Orders in warehouse');
  ordersSheet.columns = [
    { header: 'Queue day', key: 'queueDay', width: 12 },
    { header: 'Order #', key: 'orderRef', width: 16 },
    { header: 'Status', key: 'statusLabel', width: 28 },
    { header: 'Customer', key: 'customerName', width: 22 },
    { header: 'Phone', key: 'phone', width: 14 },
    { header: 'City', key: 'city', width: 14 },
    { header: 'SKUs', key: 'skus', width: 36 },
    { header: 'Units', key: 'units', width: 8 },
    { header: 'Value (EGP)', key: 'valueEgp', width: 12 },
    { header: 'Payment', key: 'paymentMethod', width: 10 },
    { header: 'Shipping', key: 'shippingMethod', width: 14 },
    { header: 'Days waiting', key: 'daysWaiting', width: 14 },
    { header: 'Verified at', key: 'verifiedAt', width: 20 },
    { header: 'Placed at', key: 'placedAt', width: 20 },
    { header: 'Creator', key: 'isCreatorOrder', width: 10 },
  ];
  for (const row of data.orders) {
    ordersSheet.addRow({
      ...row,
      verifiedAt: row.verifiedAt ? new Date(row.verifiedAt).toISOString() : '',
      placedAt: row.placedAt ? new Date(row.placedAt).toISOString() : '',
      isCreatorOrder: row.isCreatorOrder ? 'Yes' : '',
    });
  }
  styleHeaderRow(ordersSheet);

  const buffer = await workbookBuffer(workbook);
  const stamp = new Date().toISOString().slice(0, 10);
  return { buffer, filename: `warehouse-backlog-${stamp}.xlsx`, data };
}

/**
 * Pieces entered into warehouse:
 * - Manual stock intake / count (+real via real_stock_increment_manual)
 * - Returns / exchange collect confirmed at warehouse (+real via real_stock_increment_return)
 */
function escapeRegex(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const STOCK_BACK_LEDGER_TYPES = ['real_stock_increment_manual', 'real_stock_increment_return'];

export async function listStockIntakes({ from, to, search, limit = 100, skip = 0 } = {}) {
  const filter = {
    ledgerType: { $in: STOCK_BACK_LEDGER_TYPES },
    quantityDelta: { $gt: 0 },
  };
  if (from || to) {
    filter.createdAt = {};
    if (from) filter.createdAt.$gte = new Date(`${String(from).slice(0, 10)}T00:00:00.000Z`);
    if (to) filter.createdAt.$lte = new Date(`${String(to).slice(0, 10)}T23:59:59.999Z`);
  }

  const term = String(search || '').trim();
  if (term) {
    const regex = { $regex: escapeRegex(term), $options: 'i' };
    const tokens = term.split(/\s+/).filter(Boolean);

    const titleFilter =
      tokens.length > 1
        ? { $and: tokens.map((t) => ({ title: { $regex: escapeRegex(t), $options: 'i' } })) }
        : { title: regex };

    const [productIds, variantIds] = await Promise.all([
      Product.find(titleFilter).distinct('_id'),
      Variant.find({
        $or: [
          { sku: regex },
          { barcode: regex },
          { title: regex },
          { color: regex },
        ],
      }).distinct('_id'),
    ]);

    const byProduct =
      productIds.length > 0
        ? await Variant.find({ productId: { $in: productIds } }).distinct('_id')
        : [];

    const idSet = new Set([...variantIds, ...byProduct].map(String));
    filter.variantId = { $in: [...idSet] };
  }

  const lim = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const sk = Math.max(Number(skip) || 0, 0);

  const [rows, total, unitsAgg] = await Promise.all([
    InventoryLedger.find(filter)
      .sort({ createdAt: -1 })
      .skip(sk)
      .limit(lim)
      .populate({
        path: 'variantId',
        select: 'sku title color size imageUrl realStock productId',
        populate: { path: 'productId', select: 'title imageUrl' },
      })
      .populate('actorUserId', 'name email')
      .populate('orderId', 'shopifyOrderName shopifyOrderId')
      .lean(),
    InventoryLedger.countDocuments(filter),
    InventoryLedger.aggregate([
      { $match: filter },
      { $group: { _id: null, units: { $sum: '$quantityDelta' } } },
    ]),
  ]);

  const entries = rows.map((row) => {
    const v = row.variantId && typeof row.variantId === 'object' ? row.variantId : null;
    const product = v?.productId && typeof v.productId === 'object' ? v.productId : null;
    const order = row.orderId && typeof row.orderId === 'object' ? row.orderId : null;
    const isReturn = row.ledgerType === 'real_stock_increment_return';
    const orderRef =
      order?.shopifyOrderName ||
      (order?.shopifyOrderId ? String(order.shopifyOrderId) : '') ||
      '';
    return {
      id: String(row._id),
      enteredAt: row.createdAt,
      quantity: row.quantityDelta,
      source: isReturn ? 'return' : 'intake',
      reasonCode: isReturn
        ? orderRef
          ? `return · ${orderRef}`
          : 'return'
        : row.reasonCode || 'restock',
      sku: v?.sku || '—',
      title: product?.title || v?.title || v?.sku || '—',
      color: v?.color || '',
      size: v?.size != null ? String(v.size) : '',
      imageUrl: v?.imageUrl || product?.imageUrl || '',
      realStockNow: v?.realStock ?? null,
      variantId: v?._id ? String(v._id) : null,
      orderId: order?._id ? String(order._id) : row.orderId ? String(row.orderId) : null,
      orderRef: orderRef || null,
      enteredBy: row.actorUserId?.name || row.actorUserId?.email || (isReturn ? 'Returns' : '—'),
    };
  });

  const unitsEntered = Number(unitsAgg[0]?.units) || 0;

  return {
    generatedAt: new Date().toISOString(),
    range: { from: from || null, to: to || null },
    total,
    unitsEntered,
    limit: lim,
    skip: sk,
    entries,
  };
}

export async function exportStockIntakesExcel(query = {}) {
  const data = await listStockIntakes({ ...query, limit: 5000, skip: 0 });
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Gazelle OMS';
  workbook.created = new Date();

  const sheet = workbook.addWorksheet('Stock entered');
  sheet.columns = [
    { header: 'Entered at', key: 'enteredAt', width: 22 },
    { header: 'Source', key: 'source', width: 10 },
    { header: 'Product', key: 'title', width: 32 },
    { header: 'SKU', key: 'sku', width: 20 },
    { header: 'Color', key: 'color', width: 14 },
    { header: 'Size', key: 'size', width: 10 },
    { header: 'Qty entered', key: 'quantity', width: 12 },
    { header: 'WH stock now', key: 'realStockNow', width: 14 },
    { header: 'Reason / order', key: 'reasonCode', width: 22 },
    { header: 'Entered by', key: 'enteredBy', width: 20 },
  ];
  for (const row of data.entries) {
    sheet.addRow({
      ...row,
      enteredAt: row.enteredAt ? new Date(row.enteredAt).toISOString() : '',
    });
  }
  styleHeaderRow(sheet);

  const buffer = await workbookBuffer(workbook);
  const stamp = new Date().toISOString().slice(0, 10);
  return { buffer, filename: `warehouse-stock-entered-${stamp}.xlsx`, data };
}

/** Current warehouse stock levels (all SKUs + amounts). */
export async function exportCurrentStockExcel() {
  const { exportInventoryCountExcel } = await import('./product.service.js');
  return exportInventoryCountExcel();
}

export default {
  getWarehouseBacklog,
  exportWarehouseBacklogExcel,
  listStockIntakes,
  exportStockIntakesExcel,
  exportCurrentStockExcel,
};
