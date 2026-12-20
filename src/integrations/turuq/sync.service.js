import Order from '../../models/Order.js';
import Settings from '../../models/Settings.js';
import { isTuruqConfigured, testTuruqConnection } from './client.js';
import { getTuruqPaymentStatuses, listTuruqOrdersByOids } from './orders.service.js';
import { mapTuruqStatusToInternal } from './states.js';
import * as orderService from '../../services/order.service.js';
import logger from '../../utils/logger.js';

const OPEN_STATUSES = [
  'verified_ready_for_shipping',
  'repaired_shoe',
  'awaiting_bosta_pickup',
  'picked_up_by_bosta',
  'in_transit',
  'failed_delivery',
  'returning_to_origin',
  'back_from_turuq',
];

export async function applyTuruqStatusToOrder(order, live, paymentStatus) {
  if (!order || !live) return { updated: false };
  const nextStatus = live.status != null ? String(live.status) : order.turuqOrderStatus;
  const oid = live.OID != null ? String(live.OID) : order.turuqOid;

  const patch = {
    turuqOid: oid || undefined,
    turuqOrderStatus: nextStatus,
    turuqTrackingNumber: oid || order.turuqTrackingNumber,
    turuqSyncedAt: new Date(),
    turuqShipmentStatus: 'created',
    turuqShipmentError: null,
  };
  if (live.integratorId != null) patch.turuqIntegratorId = Number(live.integratorId);
  if (paymentStatus) patch.turuqPaymentStatus = String(paymentStatus);
  await Order.updateOne({ _id: order._id }, { $set: patch });

  const mapped = mapTuruqStatusToInternal(nextStatus);
  if (mapped && mapped !== order.internalStatus) {
    try {
      await orderService.transitionOrderStatus(order._id, mapped, {
        source: 'turuq_poll',
        note: `Turuq ${nextStatus}${oid ? ` · ${oid}` : ''}`,
      });
    } catch (err) {
      logger.warn(
        { err: err.message, orderId: String(order._id), from: order.internalStatus, to: mapped },
        'Turuq status mapped but OMS transition skipped'
      );
    }
  }
  return { updated: true, mapped };
}

export async function syncTuruqOrderStates({ limit = 80 } = {}) {
  if (!(await isTuruqConfigured())) return { skipped: true, reason: 'not_configured' };

  const probe = await testTuruqConnection();
  await Settings.updateOne(
    { key: 'global' },
    {
      $set: {
        turuqLastSyncAt: new Date(),
        turuqConnectionHealthy: Boolean(probe.ok),
        turuqLastError: probe.ok ? null : (probe.error || 'Turuq auth failed'),
      },
    },
    { upsert: true }
  );
  if (!probe.ok) {
    logger.warn({ err: probe.error }, 'Turuq sync skipped — auth failed');
    return { skipped: true, reason: 'auth_failed', error: probe.error, checked: 0, updated: 0 };
  }

  const orders = await Order.find({
    shippingMethod: 'turuq',
    turuqOid: { $exists: true, $ne: null },
    internalStatus: { $in: [...OPEN_STATUSES, 'delivered'] },
  })
    .sort({ turuqSyncedAt: 1, updatedAt: 1 })
    .limit(limit)
    .select('turuqOid turuqOrderStatus turuqPaymentStatus internalStatus paymentMethod');

  let checked = 0;
  let updated = 0;
  const chunks = [];
  for (let i = 0; i < orders.length; i += 100) chunks.push(orders.slice(i, i + 100));

  for (const chunk of chunks) {
    const oids = chunk.map((o) => o.turuqOid).filter(Boolean);
    let liveRows = [];
    try {
      const listed = await listTuruqOrdersByOids(oids);
      liveRows = listed.data || [];
    } catch (err) {
      logger.warn({ err: err.message }, 'Turuq OID batch lookup failed');
      continue;
    }
    const byOid = new Map(liveRows.map((row) => [String(row.OID).replace(/^0+/, '') || String(row.OID), row]));
    const lookup = (oid) => {
      const raw = String(oid || '');
      return byOid.get(raw) || byOid.get(raw.replace(/^0+/, '')) || liveRows.find((r) => String(r.OID) === raw);
    };

    const unpaidDelivered = chunk.filter(
      (o) => o.internalStatus === 'delivered' && o.paymentMethod !== 'online' && o.turuqPaymentStatus !== 'PAID'
    );
    let payments = [];
    if (unpaidDelivered.length) {
      try {
        payments = await getTuruqPaymentStatuses(unpaidDelivered.map((o) => o.turuqOid));
      } catch (err) {
        logger.warn({ err: err.message }, 'Turuq payment-status poll failed');
      }
    }
    const payById = new Map(
      payments.map((row) => [String(row.orderId || '').replace(/^0+/, ''), row.paymentStatus || row.error])
    );

    for (const order of chunk) {
      checked += 1;
      const live = lookup(order.turuqOid);
      if (!live) {
        await Order.updateOne(
          { _id: order._id },
          { $set: { turuqShipmentError: 'Turuq OID not found on poll', turuqSyncedAt: new Date() } }
        );
        continue;
      }
      const pay = payById.get(String(order.turuqOid).replace(/^0+/, '')) || null;
      const result = await applyTuruqStatusToOrder(order, live, pay);
      if (result.updated) updated += 1;
    }
  }

  return { skipped: false, checked, updated, authOk: true };
}

export default { syncTuruqOrderStates, applyTuruqStatusToOrder };
