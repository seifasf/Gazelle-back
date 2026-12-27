import { turuqRequest } from './client.js';
import {
  buildExchangeOrderPayload,
  buildNormalOrderPayload,
  buildRefundOrderPayload,
  explainTuruqCreateError,
  turuqIntegratorId,
  validateMappedOrderPayload,
  validateNormalOrderPayload,
} from './payloads.js';
import Variant from '../../models/Variant.js';
import '../../models/Product.js';
import logger from '../../utils/logger.js';

async function variantsForOrder(order) {
  const ids = [
    ...(order?.items || []).map((i) => i.variantId?._id || i.variantId),
    ...(order?.bostaReturnItems || []).map((i) => i.variantId?._id || i.variantId),
  ].filter(Boolean);
  if (!ids.length) return new Map();
  const query = Variant.find({ _id: { $in: ids } }).select(
    'sku title color size shopifyVariantId sellingPrice productId'
  );
  if (order.isExchangeOrder && !order.isReturnOrder) {
    query.populate('productId', 'title');
  }
  const rows = await query;
  return new Map(rows.map((v) => [String(v._id), v]));
}

export async function listTuruqOrdersByOids(oids) {
  const list = (oids || [])
    .map((id) => String(id || '').replace(/\D/g, ''))
    .filter(Boolean)
    .slice(0, 100);
  if (!list.length) return { data: [], missingOids: [] };
  try {
    const data = await turuqRequest('/orders', {
      method: 'GET',
      query: { oids: list.join(',') },
    });
    return {
      data: Array.isArray(data?.data) ? data.data : [],
      missingOids: Array.isArray(data?.missingOids) ? data.missingOids : [],
    };
  } catch (err) {
    if (err.upstreamStatus === 404 || err.statusCode === 404) {
      return { data: [], missingOids: list };
    }
    throw err;
  }
}

export async function getTuruqOrderByOid(oid) {
  const { data } = await listTuruqOrdersByOids([oid]);
  return data[0] || null;
}

export async function getTuruqPaymentStatuses(orderIds) {
  const ids = (orderIds || []).map((id) => String(id || '').trim()).filter(Boolean).slice(0, 100);
  if (!ids.length) return [];
  const data = await turuqRequest('/orders/integration/paymentStatus', {
    method: 'POST',
    body: { orderIds: ids },
  });
  return Array.isArray(data?.results) ? data.results : [];
}

async function findExistingByIntegratorId(integratorId) {
  if (!integratorId) return null;
  let cursor;
  for (let page = 0; page < 5; page += 1) {
    const data = await turuqRequest('/orders', {
      method: 'GET',
      query: {
        limit: 100,
        type: 'OPENAPI',
        ...(cursor ? { cursor } : {}),
      },
    });
    const hit = (data?.data || []).find((row) => Number(row.integratorId) === Number(integratorId));
    if (hit) return hit;
    if (!data?.pagination?.hasNextPage || !data?.pagination?.nextCursor) break;
    cursor = data.pagination.nextCursor;
  }
  return null;
}

function applyLiveToOrder(order, live) {
  if (!live) return order;
  if (live.OID != null) order.turuqOid = String(live.OID);
  if (live.status != null) order.turuqOrderStatus = String(live.status);
  if (live.integratorId != null) order.turuqIntegratorId = Number(live.integratorId);
  order.turuqTrackingNumber = order.turuqOid || order.turuqTrackingNumber;
  order.turuqSyncedAt = new Date();
  return order;
}

async function postCreate(path, payload, order) {
  try {
    return await turuqRequest(path, { method: 'POST', body: payload });
  } catch (err) {
    if (err.upstreamStatus === 409 || err.statusCode === 409) {
      const existing = await findExistingByIntegratorId(payload.integratorId || order.turuqIntegratorId);
      if (existing?.OID) {
        logger.info(
          { oid: existing.OID, integratorId: payload.integratorId, orderId: String(order._id) },
          'Turuq integratorId already exists — reusing live order'
        );
        return { OID: existing.OID, reused: true, live: existing };
      }
    }
    const explained = explainTuruqCreateError(err.message, payload);
    if (explained !== err.message) {
      const wrapped = new Error(explained);
      wrapped.statusCode = err.statusCode || 400;
      wrapped.upstreamStatus = err.upstreamStatus;
      wrapped.payload = err.payload;
      throw wrapped;
    }
    throw err;
  }
}

export async function createTuruqOrder(order, customer) {
  if (!order?.shippingAddress?.line1 || !String(order.shippingAddress?.city || '').trim()) {
    const err = new Error(
      'Order is missing street or city. Open the order, fix the shipping address, then retry Turuq.'
    );
    err.statusCode = 400;
    throw err;
  }

  const variantsById = await variantsForOrder(order);
  let path = '/orders/integration';
  let payload;
  let kind = 'normal';

  if (order.isReturnOrder) {
    path = '/orders/refund';
    payload = buildRefundOrderPayload(order, customer, variantsById);
    kind = 'refund';
  } else if (order.isExchangeOrder) {
    // Gazelle ships from its own warehouse; normal deliveries need no Turuq product mapping.
    path = '/orders/integration';
    payload = buildExchangeOrderPayload(order, customer, variantsById);
    kind = 'exchange';
  } else {
    payload = buildNormalOrderPayload(order, customer, variantsById);
  }

  const errors =
    kind === 'refund'
      ? validateMappedOrderPayload(payload, { kind })
      : validateNormalOrderPayload(payload);
  if (errors.length) {
    const err = new Error(errors[0]);
    err.statusCode = 400;
    err.details = errors;
    throw err;
  }

  const created = await postCreate(path, payload, order);
  const oid = String(created?.OID || '').trim();
  if (!oid) {
    const err = new Error('Turuq created the order but did not return an OID');
    err.statusCode = 502;
    throw err;
  }

  let live = created.live || null;
  try {
    live = (await getTuruqOrderByOid(oid)) || live;
  } catch (err) {
    logger.warn({ err: err.message, oid }, 'Turuq order created but OID lookup failed');
  }

  applyLiveToOrder(order, live);
  order.turuqOid = oid;
  order.turuqTrackingNumber = oid;
  order.turuqIntegratorId = payload.integratorId || turuqIntegratorId(order);
  order.turuqOrderType = kind === 'normal' ? 'outbound' : kind;
  order.turuqShipmentStatus = 'created';
  order.turuqShipmentError = null;
  if (!order.turuqOrderStatus) order.turuqOrderStatus = live?.status || 'pending';

  return {
    orderCode: oid,
    oid,
    trackingNumber: oid,
    trackingUrl: null,
    orderStatus: order.turuqOrderStatus,
    integratorId: order.turuqIntegratorId,
    created: !created.reused,
    live,
  };
}

export default {
  createTuruqOrder,
  listTuruqOrdersByOids,
  getTuruqOrderByOid,
  getTuruqPaymentStatuses,
};
