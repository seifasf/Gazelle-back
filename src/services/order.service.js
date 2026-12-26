import Order from '../models/Order.js';
import User from '../models/User.js';
import OrderStatusHistory from '../models/OrderStatusHistory.js';
import Variant from '../models/Variant.js';
import Customer from '../models/Customer.js';
import InventoryLedger from '../models/InventoryLedger.js';
import mongoose from 'mongoose';
import { withTransaction } from '../utils/transaction.js';
import { isManualOrderRef } from '../utils/orderRefs.js';
import { assertCollectFromPriorOrder, healCollectToPriorOrder } from '../utils/assertCollectFromPriorOrder.js';
import Settings from '../models/Settings.js';
import { assertTransition, isTerminalStatus } from './orderStateMachine.js';
import {
  applyLedgerEntries,
  notifyNegativeStockCrossings,
  buildHoldReserveEntries,
  buildDeliveryEntries,
  buildDeliveryStockEntries,
  buildMissingHoldEntries,
  buildPreDeliveryReleaseEntries,
  buildPostDeliveryReturnEntries,
  buildOutstandingReturnRestockEntries,
  buildOutstandingHoldReleaseEntries,
  buildFullOrderHoldReleaseEntries,
  buildManualAdjustmentEntry,
  buildStockIntakeEntries,
  netOrderLedgerQty,
} from './inventory.service.js';
import { CONFIRMABLE_RETURN_STATUSES, exchangeConfirmActions } from './returnStockPlan.js';
import {
  TERMINAL_ORDER_STATUSES,
  ORDER_STATUSES,
  ORDERS_PLACED_FROM_YMD,
  LOCAL_SHIPPING_FEE,
  DEFAULT_BOSTA_SHIPPING_FEE,
  JOB_NAMES,
} from '../constants/index.js';
import { resolveShopifyZoneShippingFee } from '../constants/shippingZones.js';
import { phoneMatchRegexes, normalizeEgPhoneDigits } from '../utils/phone.js';
import { getAgenda } from '../config/agenda.js';
import {
  notifyOrderVerified,
  notifyFailedDelivery,
  notifyReturnToOrigin,
  notifyNewOrder,
  checkVariantsLowStock,
} from './notification.service.js';
import { recordDeliveryJournal } from './accounting.service.js';
import { recordCustomerCancellation } from './customer.service.js';
import { annotateOfferItems } from './offerOrder.service.js';
import logger from '../utils/logger.js';
import { assertContactReadyToConfirm } from '../utils/shopifyShippingAddress.js';
import { classifyInboundInventory } from '../integrations/shopify/inventoryEcho.js';
import { parseStaffShippingFee, resolveLocalShippingFee } from '../utils/localShippingFee.js';
import { SOFT_QUEUE_STATUSES, parkedLinesCoveredByStock } from './preorderStock.js';
import { resolveManualOrderCreateRouting } from '../utils/manualOrderRouting.js';
import { shouldQueuePendingRefund } from '../utils/pendingRefundQueue.js';

async function recordStatusChange(
  { orderId, fromStatus, toStatus, source, actorUserId, note },
  session
) {
  await OrderStatusHistory.create(
    [{ orderId, fromStatus, toStatus, source, actorUserId, note }],
    { session }
  );
}

const REPAIR_BLOCKED_STATUSES = new Set([
  'pending_verification',
  'no_response',
  'verified_ready_for_shipping',
  'out_of_stock',
]);

async function transitionOrder(order, toStatus, meta, session) {
  const fromStatus = order.internalStatus;
  assertTransition(fromStatus, toStatus);
  if (order.isRepairOrder && REPAIR_BLOCKED_STATUSES.has(toStatus)) {
    const err = new Error('Repair orders skip stock lanes — move it back to Repaired Shoe instead');
    err.statusCode = 400;
    throw err;
  }
  if (!order.isRepairOrder && toStatus === 'repaired_shoe') {
    const err = new Error('Only repair orders can move to Repaired Shoe');
    err.statusCode = 400;
    throw err;
  }
  if (fromStatus === 'verified_ready_for_shipping' && toStatus === 'returning_to_origin' && !order.isReturnOrder) {
    const err = new Error('Only return pickups can go from Ready to ship to Returning to Warehouse');
    err.statusCode = 400;
    throw err;
  }

  const $set = {
    internalStatus: toStatus,
    lastStatusUpdateAt: new Date(),
  };
  const $unset = {};

  if (toStatus === 'repaired_shoe' && (fromStatus === 'local_shipping' || fromStatus === 'awaiting_bosta_pickup')) {
    $unset.localShippingMarkedAt = 1;
  }
  if (toStatus === 'verified_ready_for_shipping') {
    $set.verifiedAt = new Date();
    if (fromStatus === 'out_of_stock') {
      $set.returnedFromOutOfStockAt = new Date();
    }
    if (fromStatus === 'local_shipping' || fromStatus === 'awaiting_bosta_pickup') {
      $unset.localShippingMarkedAt = 1;
    }
  }
  if (
    fromStatus === 'verified_ready_for_shipping'
    && toStatus !== 'verified_ready_for_shipping'
  ) {
    $unset.returnedFromOutOfStockAt = 1;
  }
  if (toStatus === 'delivered') {
    $set.deliveredAt = new Date();
    $set.closedAt = new Date();
  }
  if (TERMINAL_ORDER_STATUSES.includes(toStatus)) {
    $set.closedAt = new Date();
  }

  const mongoUpdate = { $set };
  if (Object.keys($unset).length) mongoUpdate.$unset = $unset;

  await Order.updateOne({ _id: order._id }, mongoUpdate, { session });
  await recordStatusChange(
    {
      orderId: order._id,
      fromStatus,
      toStatus,
      source: meta.source,
      actorUserId: meta.actorUserId,
      note: meta.note,
    },
    session
  );

  return { fromStatus, toStatus };
}

function collectVariantIds(ledgerDocs, items = []) {
  const ids = new Set();
  for (const d of ledgerDocs || []) {
    const vid = d?.variantId?._id ?? d?.variantId;
    if (vid != null) ids.add(String(vid));
  }
  for (const item of items || []) {
    const vid = item?.variantId?._id ?? item?.variantId;
    if (vid != null) ids.add(String(vid));
  }
  return [...ids];
}

async function enqueueShopifySync(
  ledgerDocs,
  { forcePolicyFull = true, variantIds: extraIds = [], strict = false, maxAttempts = 3 } = {}
) {
  const docs = Array.isArray(ledgerDocs) ? ledgerDocs : [];
  const variantIds = [
    ...new Set([
      ...collectVariantIds(docs),
      ...(Array.isArray(extraIds) ? extraIds.map((id) => (id != null ? String(id) : null)) : []),
    ].filter(Boolean)),
  ];
  if (!variantIds.length) return { synced: [], failed: [] };

  const { syncVariantAvailableToShopify } = await import(
    '../integrations/shopify/pushWarehouseStock.service.js'
  );
  const { getShopifyWritePolicy, enableShopifyInventorySync } = await import(
    '../integrations/shopify/writePolicy.js'
  );

  // Stock moves must always reach Shopify — keep write policy enabled.
  if (forcePolicyFull) {
    await enableShopifyInventorySync();
  } else {
    const policy = await getShopifyWritePolicy();
    if (policy !== 'full') return { synced: [], failed: [], skippedPolicy: true };
  }

  const synced = [];
  const failed = [];
  const attempts = Math.max(1, Math.min(5, Number(maxAttempts) || 3));

  for (const variantId of variantIds) {
    let lastErr = null;
    let ok = false;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        const result = await syncVariantAvailableToShopify(variantId);
        synced.push({ variantId, ...(result || {}) });
        ok = true;
        break;
      } catch (err) {
        lastErr = err;
        logger.warn(
          { err: err?.message || err, variantId, attempt },
          'Shopify stock sync attempt failed'
        );
        if (attempt < attempts) await new Promise((r) => setTimeout(r, 300 * attempt));
      }
    }
    if (!ok) {
      failed.push({ variantId, error: lastErr?.message || String(lastErr) });
      try {
        const agenda = getAgenda();
        await agenda.now(JOB_NAMES.SHOPIFY_OUTBOUND_INVENTORY, { variantId });
      } catch {
        // Agenda may not be initialized in scripts/tests
      }
    }
  }

  if (failed.length) {
    logger.error(
      { failedCount: failed.length, failed },
      'Shopify stock sync still failing after retries — queued Agenda jobs'
    );
    if (strict) {
      const err = new Error(
        `Shopify stock sync failed for ${failed.length} SKU(s): ${failed.map((f) => f.error).join('; ')}`
      );
      err.statusCode = 502;
      err.shopifySyncFailed = failed;
      throw err;
    }
  }

  return { synced, failed };
}

async function afterLedgerApplied(ledgerDocs, opts = {}) {
  await notifyNegativeStockCrossings(ledgerDocs?._negativeCrossings || []);
  const sync = await enqueueShopifySync(ledgerDocs, { forcePolicyFull: true, ...opts });

  // Any +real stock (intake or return) should try to unblock Out of stock orders.
  if (!opts.skipOosAutoRelease) {
    const restockIds = [
      ...new Set(
        (Array.isArray(ledgerDocs) ? ledgerDocs : [])
          .filter(
            (d) =>
              d &&
              (d.ledgerType === 'real_stock_increment_manual' ||
                d.ledgerType === 'real_stock_increment_return') &&
              Number(d.quantityDelta) > 0
          )
          .map((d) => d.variantId?._id ?? d.variantId)
          .filter(Boolean)
          .map(String)
      ),
    ];
    if (restockIds.length) {
      setImmediate(() => {
        releaseOutOfStockOrdersIfRestocked(restockIds, {
          actorUserId: opts.actorUserId || null,
          note: opts.oosNote || 'Auto: stock back — order ready to ship',
        }).catch((err) => {
          logger.error({ err }, 'OOS auto-release after ledger failed');
        });
      });
    }
  }

  return sync;
}

/** Public: push Shopify sellable (real − all holds) after hold/real ledger commits. */
export async function syncShopifySellableAfterLedger(ledgerDocs, opts = {}) {
  return afterLedgerApplied(ledgerDocs, opts);
}

/** Force-push current OMS sellable for explicit variant ids (returns / intakes). */
export async function forceSyncVariantsToShopify(variantIds = [], opts = {}) {
  return enqueueShopifySync([], { forcePolicyFull: true, variantIds, maxAttempts: 2, ...opts });
}

/** Warehouse just changed — call Shopify inventorySet now. Never throw. */
async function pushSellableNow(variantIds) {
  const ids = [...new Set((variantIds || []).filter(Boolean).map((id) => String(id)))];
  if (!ids.length) return { synced: [], failed: [] };
  try {
    return await enqueueShopifySync([], {
      forcePolicyFull: true,
      variantIds: ids,
      maxAttempts: 2,
      strict: false,
    });
  } catch (err) {
    logger.error({ err, count: ids.length }, 'Shopify inventory API call failed');
    try {
      const agenda = getAgenda();
      for (const variantId of ids) {
        await agenda.now(JOB_NAMES.SHOPIFY_OUTBOUND_INVENTORY, { variantId });
      }
    } catch {
      /* Agenda may be down in scripts */
    }
    return {
      synced: [],
      failed: ids.map((variantId) => ({ variantId, error: err?.message || String(err) })),
      queued: true,
    };
  }
}

/**
 * Two-way inventory:
 * OMS sellable (real − hold) ↔ Shopify available at the warehouse location.
 * Echoes and stale copies of our own pushes are ignored (see inventoryEcho.js).
 * Shopify sales are ignored once the order webhook has reserved hold (sellable
 * already matches). Decreases are delayed so orders/create can land first, and an
 * unexplained drop is re-checked once more before it is applied as an admin edit.
 */
const SHOPIFY_INBOUND_DECREASE_DELAY_MS = 12_000;
export const SHOPIFY_INBOUND_DECREASE_RECHECK_MS = 5 * 60_000;
const SHOPIFY_RECENT_ORDER_WINDOW_MS = 15 * 60_000;

async function recentShopifyOrderQty(variantId, windowMs = SHOPIFY_RECENT_ORDER_WINDOW_MS) {
  const since = new Date(Date.now() - windowMs);
  const orders = await Order.find({
    shopifyOrderId: { $nin: [null, ''] },
    placedAt: { $gte: since },
    'items.variantId': variantId,
    internalStatus: { $ne: 'cancelled' },
  })
    .select('items')
    .lean();
  const id = String(variantId);
  let qty = 0;
  for (const order of orders) {
    for (const item of order.items || []) {
      if (String(item.variantId) === id) qty += Number(item.quantity) || 0;
    }
  }
  return qty;
}

async function markOnlineStock(variantId, available) {
  const qty = Math.max(0, Math.round(Number(available) || 0));
  await Variant.updateOne(
    { _id: variantId },
    {
      $set: {
        onlineStock: qty,
        shopifyAvailable: qty > 0,
      },
    }
  );
}

/**
 * Set warehouse so OMS sellable matches Shopify available.
 * Does not push back to Shopify (Shopify is already at that number).
 * `eventAt` is the webhook's `updated_at`; with `allowDefer`, an unexplained drop
 * returns `{ deferDecrease: true }` instead of being applied.
 */
export async function applyShopifyAvailableToWarehouse(
  variantId,
  shopifyAvailable,
  { eventAt = null, allowDefer = false } = {}
) {
  const targetAvail = Math.max(0, Math.round(Number(shopifyAvailable)));
  if (!Number.isFinite(Number(shopifyAvailable))) return null;

  const variant = await Variant.findById(variantId);
  if (!variant) return null;

  const real = Number(variant.realStock) || 0;
  const hold = Math.max(0, Number(variant.onHoldStock) || 0);
  const omsSellable = Math.max(0, real - hold);
  const previousOnline = variant.onlineStock ?? null;

  if (targetAvail === omsSellable) {
    if (previousOnline !== targetAvail) await markOnlineStock(variant._id, targetAvail);
    return { adjusted: false, matched: true };
  }

  const echoKind = classifyInboundInventory({
    targetAvail,
    lastPushAt: variant.lastShopifyPushAt,
    pushHistory: variant.shopifyPushHistory,
    eventAt,
  });
  if (echoKind) {
    logger.info(
      { variantId: String(variant._id), sku: variant.sku, targetAvail, previousOnline, eventAt, echoKind },
      echoKind === 'stale'
        ? 'Ignoring Shopify inventory webhook older than the last OMS push'
        : 'Ignoring Shopify inventory webhook echo of OMS push'
    );
    return { adjusted: false, ignoredEcho: true, echoKind };
  }

  const drop = omsSellable - targetAvail;
  if (drop > 0) {
    const recentSold = await recentShopifyOrderQty(variant._id);
    if (recentSold >= drop) {
      await markOnlineStock(variant._id, targetAvail);
      logger.info(
        { sku: variant.sku, drop, recentSold, targetAvail, omsSellable },
        'Shopify available drop matches recent Shopify orders — warehouse unchanged'
      );
      return { adjusted: false, ignoredSale: true };
    }
    if (allowDefer) {
      logger.info(
        { sku: variant.sku, drop, recentSold, targetAvail, omsSellable },
        'Shopify available drop without a matching order yet — re-checking later'
      );
      return { adjusted: false, deferDecrease: true };
    }
  }

  const targetReal = targetAvail + hold;
  const delta = targetReal - real;
  if (delta === 0) {
    await markOnlineStock(variant._id, targetAvail);
    return { adjusted: false, matched: true };
  }

  logger.info(
    { sku: variant.sku, real, hold, omsSellable, targetAvail, delta },
    'Applying Shopify admin inventory edit to OMS warehouse'
  );

  const result = await manualStockAdjustment({
    variantId: variant._id,
    quantityDelta: delta,
    reasonCode: delta > 0 ? 'shopify_restock' : 'shopify_count',
    actorUserId: null,
    skipOosAutoRelease: delta < 0,
    skipShopifySync: true,
  });

  await markOnlineStock(variant._id, targetAvail);
  return { ...result, adjusted: true, delta, targetAvail };
}

export async function ingestShopifyAvailableIncrease(variantId, shopifyAvailable) {
  return applyShopifyAvailableToWarehouse(variantId, shopifyAvailable);
}

export async function queueShopifyInventoryIngest(variantId, shopifyAvailable, { eventAt = null } = {}) {
  const targetAvail = Math.max(0, Math.round(Number(shopifyAvailable)));
  if (!Number.isFinite(Number(shopifyAvailable))) return null;

  const variant = await Variant.findById(variantId).select('realStock onHoldStock');
  if (!variant) return null;
  const omsSellable = Math.max(
    0,
    (Number(variant.realStock) || 0) - Math.max(0, Number(variant.onHoldStock) || 0)
  );

  if (targetAvail >= omsSellable) {
    return applyShopifyAvailableToWarehouse(variantId, targetAvail, { eventAt });
  }

  try {
    const agenda = getAgenda();
    const job = agenda.create(JOB_NAMES.SHOPIFY_INBOUND_INVENTORY, {
      variantId: String(variantId),
      shopifyAvailable: targetAvail,
      eventAt: eventAt || null,
      recheck: false,
    });
    job.unique({ 'data.variantId': String(variantId) });
    job.schedule(new Date(Date.now() + SHOPIFY_INBOUND_DECREASE_DELAY_MS));
    await job.save();
    return { queued: true, shopifyAvailable: targetAvail };
  } catch (err) {
    logger.warn({ err: err?.message || err }, 'Could not debounce Shopify inbound inventory');
    return applyShopifyAvailableToWarehouse(variantId, targetAvail, { eventAt });
  }
}

export async function verifyOrder(orderId, actorUserId, { outcome, note, shippingMethod }) {
  const order = await Order.findById(orderId).populate('items.variantId');
  if (!order) {
    const err = new Error('Order not found');
    err.statusCode = 404;
    throw err;
  }

  const verifiable = ['pending_verification', 'no_response'];
  if (!verifiable.includes(order.internalStatus)) {
    const err = new Error('Order is not waiting for verification');
    err.statusCode = 400;
    throw err;
  }

  if (outcome === 'customer_cancelled') {
    const cancelNote = typeof note === 'string' ? note.trim() : '';
    if (!cancelNote) {
      const err = new Error('A cancellation note is required');
      err.statusCode = 400;
      throw err;
    }
    return cancelOrder(orderId, actorUserId, { reason: 'customer_changed_mind', note: cancelNote });
  }

  if (outcome === 'no_response') {
    const updated = await withTransaction(async (session) => {
      const fresh = await Order.findById(orderId).session(session);
      fresh.verificationLog.push({ outcome, note, actorUserId });
      if (!fresh.assignedOrdersManagerId) fresh.assignedOrdersManagerId = actorUserId;
      await fresh.save({ session });
      if (fresh.internalStatus !== 'no_response') {
        await transitionOrder(
          fresh,
          'no_response',
          {
            source: 'user_action',
            actorUserId,
            note: note || 'Customer did not respond',
          },
          session
        );
      }
      return Order.findById(orderId).session(session);
    });
    return updated;
  }

  if (outcome !== 'confirmed') {
    // e.g. customer_requested_changes — log only, stay in current queue state.
    order.verificationLog.push({ outcome, note, actorUserId });
    await order.save();
    return order;
  }

  assertContactReadyToConfirm(order);

  const verified = await withTransaction(async (session) => {
    const fresh = await Order.findById(orderId).session(session);
    fresh.verificationLog.push({ outcome, note, actorUserId });
    if (!fresh.assignedOrdersManagerId) fresh.assignedOrdersManagerId = actorUserId;
    if (shippingMethod) {
      const switchedMethod = (fresh.shippingMethod || 'bosta') !== shippingMethod;
      fresh.shippingMethod = shippingMethod;
      if (shippingMethod === 'local_shipping') {
        if (switchedMethod) fresh.shippingFee = LOCAL_SHIPPING_FEE;
      } else if (shippingMethod === 'pickup') {
        fresh.shippingFee = 0;
      } else if (
        (shippingMethod === 'flextock' || shippingMethod === 'turuq')
        && switchedMethod
        && !(Number(fresh.shippingFee) > 0)
      ) {
        fresh.shippingFee = DEFAULT_BOSTA_SHIPPING_FEE;
      }
    }
    fresh.delayedUntil = undefined;
    fresh.delayNote = undefined;
    fresh.delayNotifiedOn = undefined;
    await fresh.save({ session });
    await Order.updateOne(
      { _id: fresh._id },
      { $unset: { delayedUntil: 1, delayNote: 1, delayNotifiedOn: 1 } },
      { session }
    );

    // Manual orders reserve at creation and Shopify orders at ingest; an order sent back to
    // Pending keeps its hold, so only top up what is missing.
    const ledgerDocs = await ensureOrderStockHeld(fresh._id, fresh.items, session);

    await transitionOrder(
      fresh,
      'verified_ready_for_shipping',
      { source: 'user_action', actorUserId, note },
      session
    );
    const updated = await Order.findById(orderId).session(session);
    updated._ledgerDocs = ledgerDocs;
    return updated;
  });

  await afterLedgerApplied(verified?._ledgerDocs, {
    variantIds: collectVariantIds(verified?._ledgerDocs, verified?.items),
  });

  if (verified?.orderSource !== 'manual' && !isManualOrderRef(verified?.shopifyOrderId)) {
    try {
      const { markShopifyOrderFulfilled } = await import(
        '../integrations/shopify/fulfillShopifyOrder.service.js'
      );
      await markShopifyOrderFulfilled(verified);
    } catch (err) {
      logger.warn(
        { err: err?.message || err, orderId: String(verified?._id) },
        'Shopify fulfill on verify failed — OMS verified; retry from admin if needed'
      );
    }
  }

  await notifyOrderVerified(verified);

  if (verified?.shippingMethod === 'pickup') {
    try {
      const { zeroShopifyShippingForPickup } = await import(
        '../integrations/shopify/zeroPickupShipping.service.js'
      );
      await zeroShopifyShippingForPickup(verified);
    } catch (err) {
      logger.warn(
        { err: err?.message || err, orderId: String(verified?._id) },
        'Shopify pickup shipping zero failed — OMS fee is 0; retry by saving shipping method'
      );
    }
  }

  return verified;
}

export async function cancelOrder(orderId, actorUserId, { reason, note, source = 'user_action' }) {
  const cancelNote = typeof note === 'string' ? note.trim() : '';
  // Shopify-originated cancels already have context; staff cancels need an explicit note.
  if (source !== 'shopify_webhook' && !cancelNote) {
    const err = new Error('A cancellation note is required');
    err.statusCode = 400;
    throw err;
  }

  const peek = await Order.findById(orderId).select('shippingMethod internalStatus flextockOrderCode turuqOid');
  if (
    source === 'user_action' &&
    peek?.shippingMethod === 'local_shipping' &&
    ['local_shipping', 'failed_delivery'].includes(peek.internalStatus)
  ) {
    return returnLocalShippingToStock(orderId, actorUserId, {
      note: cancelNote,
      reason,
      intent: 'cancel',
    });
  }
  if (
    source === 'user_action' &&
    peek?.shippingMethod === 'flextock' &&
    [
      'awaiting_bosta_pickup',
      'picked_up_by_bosta',
      'in_transit',
      'failed_delivery',
    ].includes(peek.internalStatus)
  ) {
    return returnFlextockToStock(orderId, actorUserId, {
      note: cancelNote,
      reason,
      intent: 'cancel',
      cancelRemote: true,
    });
  }
  if (
    source === 'user_action' &&
    peek?.shippingMethod === 'turuq' &&
    [
      'awaiting_bosta_pickup',
      'picked_up_by_bosta',
      'in_transit',
      'failed_delivery',
    ].includes(peek.internalStatus)
  ) {
    return returnTuruqToStock(orderId, actorUserId, {
      note: cancelNote,
      reason,
      intent: 'cancel',
    });
  }

  let newlyCancelled = false;
  const cancelled = await withTransaction(async (session) => {
    newlyCancelled = false;
    const order = await Order.findById(orderId).session(session);
    if (!order) {
      const err = new Error('Order not found');
      err.statusCode = 404;
      throw err;
    }

    // Already cancelled: still clear any leftover on-hold (idempotent repair).
    if (order.internalStatus === 'cancelled') {
      const releaseEntries = await buildFullOrderHoldReleaseEntries(order._id, session);
      const ledgerDocs = releaseEntries.length
        ? await applyLedgerEntries(releaseEntries, session)
        : [];
      return {
        order: await Order.findById(orderId).session(session),
        ledgerDocs,
        restockVariantIds: releaseEntries.map((e) => e.variantId),
      };
    }

    if (isTerminalStatus(order.internalStatus)) {
      const err = new Error('Order already in terminal state');
      err.statusCode = 400;
      throw err;
    }

    const shopifyDriven = source === 'shopify_webhook' || source === 'shopify_import';
    const cancellable = shopifyDriven
      ? [
          'pending_verification',
          'no_response',
          'verified_ready_for_shipping',
          'out_of_stock',
          'local_shipping',
          'awaiting_bosta_pickup',
          'picked_up_by_bosta',
          'in_transit',
          'failed_delivery',
        ]
      : [
          'pending_verification',
          'no_response',
          'verified_ready_for_shipping',
          'repaired_shoe',
          'out_of_stock',
          'preorder',
          'local_shipping',
        ];
    if (!cancellable.includes(order.internalStatus)) {
      const err = new Error('Order cannot be cancelled at this stage');
      err.statusCode = 400;
      throw err;
    }

    // Clear every remaining hold on this order (not only current line qtys).
    const ledgerEntries = await buildFullOrderHoldReleaseEntries(order._id, session);
    const ledgerDocs = ledgerEntries.length
      ? await applyLedgerEntries(ledgerEntries, session)
      : [];

    order.cancellationReason = reason;
    await order.save({ session });

    await transitionOrder(
      order,
      'cancelled',
      { source, actorUserId, note: cancelNote || reason },
      session
    );

    await recordCustomerCancellation(order.customerId, session);

    newlyCancelled = true;
    return {
      order: await Order.findById(orderId).session(session),
      ledgerDocs,
      restockVariantIds: ledgerEntries.map((e) => e.variantId),
    };
  });

  await afterLedgerApplied(cancelled?.ledgerDocs, {
    actorUserId,
    oosNote: 'Auto: cancelled order released hold',
  });

  if (cancelled?.restockVariantIds?.length) {
    await releaseOutOfStockOrdersIfRestocked(cancelled.restockVariantIds, {
      actorUserId,
      note: 'Auto: cancel released hold — stock free for Ready to ship',
    });
  }

  const cancelledOrder = cancelled?.order || cancelled;

  // Cancel on Shopify after OMS commit (skip when Shopify already cancelled / manual orders).
  if (
    newlyCancelled &&
    source !== 'shopify_webhook' &&
    cancelledOrder?.orderSource === 'shopify' &&
    cancelledOrder?.shopifyOrderId
  ) {
    try {
      const { cancelShopifyOrder } = await import('../integrations/shopify/mutations/orderCancel.js');
      await cancelShopifyOrder({
        shopifyOrderId: cancelledOrder.shopifyOrderId,
        reason,
        staffNote: cancelNote || reason,
        notifyCustomer: false,
        refund: cancelledOrder.paymentMethod === 'online',
      });
    } catch (err) {
      // OMS cancel already succeeded — surface Shopify failure without rolling back.
      const logger = (await import('../utils/logger.js')).default;
      logger.error(
        { err: err?.message || err, orderId: String(cancelledOrder._id), shopifyOrderId: cancelledOrder.shopifyOrderId },
        'Failed to cancel order on Shopify after OMS cancel'
      );
      cancelledOrder.shopifyCancelWarning = err?.message || 'Failed to cancel on Shopify';
    }
  }

  return cancelledOrder;
}

async function executeDelivered(order, { source, actorUserId, note }, session) {
  // Shopify fulfillment is verify-queue cleanup only — never OMS delivery.
  if (source === 'shopify_webhook') {
    const err = new Error(
      'Shopify fulfillment cannot mark OMS delivered — use Bosta / pickup confirmation'
    );
    err.statusCode = 400;
    throw err;
  }

  // Release remaining hold for this order + always decrement warehouse stock.
  const ledgerEntries = await buildDeliveryStockEntries(order._id, order.items, session);
  let ledgerDocs = [];
  try {
    if (ledgerEntries.length) {
      ledgerDocs = await applyLedgerEntries(ledgerEntries, session);
    }
    // Clear any leftover hold (edited lines / orphans) after delivery finalize.
    const leftoverHold = await buildFullOrderHoldReleaseEntries(order._id, session);
    if (leftoverHold.length) {
      for (const e of leftoverHold) e.reasonCode = 'delivery_clear_leftover_hold';
      const extra = await applyLedgerEntries(leftoverHold, session);
      ledgerDocs = [...ledgerDocs, ...extra];
    }
  } catch (err) {
    // Historical imports / courier: still mark delivered; log inventory gap.
    // shopify_webhook is rejected above — never a soft-skip path for Shopify fulfill.
    if (source === 'bosta_webhook' || source === 'shopify_import') {
      logger.warn(
        { err: err.message, orderId: order._id, source },
        'Delivery stock ledger skipped (insufficient stock) — status still applied'
      );
    } else {
      throw err;
    }
  }
  await transitionOrder(order, 'delivered', { source, actorUserId, note }, session);
  await Customer.updateOne({ _id: order.customerId }, { $inc: { lifetimeDelivered: 1 } }, { session });
  const delivered = await Order.findById(order._id).session(session);
  // Best-effort accounting — must not block delivery. Repair service is not a sale.
  if (!delivered.isRepairOrder) await recordDeliveryJournal(delivered, actorUserId);
  delivered._ledgerDocs = ledgerDocs;
  return delivered;
}

/**
 * When Bosta says the package was never actually delivered, unwind a false OMS
 * "delivered" (Shopify fulfill cleanup used to set this). Real post-sale returns
 * keep the sale decrement until warehouse confirm restocks.
 */
export async function unwindFalseDeliveredSale(orderId, { note } = {}) {
  const result = await withTransaction(async (session) => {
    const order = await Order.findById(orderId).session(session);
    if (!order || order.internalStatus !== 'delivered') {
      return { skipped: true, reason: 'not_delivered' };
    }

    const restock = await buildOutstandingReturnRestockEntries(order._id, order.items, session);
    const hold = await buildMissingHoldEntries(order._id, order.items, session);
    let ledgerDocs = [];
    if (restock.length) {
      for (const e of restock) e.reasonCode = 'undo_false_delivered';
      ledgerDocs = await applyLedgerEntries(restock, session);
    }
    if (hold.length) {
      for (const e of hold) e.reasonCode = 'undo_false_delivered_rehold';
      const extra = await applyLedgerEntries(hold, session);
      ledgerDocs = [...ledgerDocs, ...extra];
    }

    if (order.deliveredAt || order.closedAt) {
      order.deliveredAt = undefined;
      order.closedAt = undefined;
      await order.save({ session });
    }

    await Customer.updateOne(
      { _id: order.customerId, lifetimeDelivered: { $gte: 1 } },
      { $inc: { lifetimeDelivered: -1 } },
      { session }
    );

    return {
      skipped: false,
      restocked: restock.length,
      reheld: hold.length,
      ledgerDocs,
      orderId: String(order._id),
      items: order.items,
      note:
        note ||
        'Unwound false delivered sale (Shopify fulfill ≠ Bosta delivery) — stock/hold realigned',
    };
  });

  if (!result.skipped) {
    await afterLedgerApplied(result.ledgerDocs, {
      variantIds: collectVariantIds(result.ledgerDocs, result.items),
    });
  }
  return result;
}

export async function markDelivered(orderId, source, actorUserId, note, existingSession) {
  const run = async (session) => {
    const order = await Order.findById(orderId).session(session);
    if (!order) {
      const err = new Error('Order not found');
      err.statusCode = 404;
      throw err;
    }
    return executeDelivered(order, { source, actorUserId, note }, session);
  };

  if (existingSession) return run(existingSession);
  const delivered = await withTransaction(run);
  await afterLedgerApplied(delivered?._ledgerDocs);
  // Delivery decrements warehouse stock — flag anything that dropped low / negative.
  await checkVariantsLowStock((delivered?.items || []).map((i) => i.variantId));
  return delivered;
}

/**
 * Local shipping partial delivery:
 * - deliveredQuantity → finalize stock (release hold + decrement real)
 * - remaining units → release hold only (back to sellable warehouse/Shopify)
 * Order is marked delivered with only the delivered lines/qty kept.
 */
export async function partialLocalDelivery(orderId, actorUserId, { deliveries = [], note } = {}) {
  const delivered = await withTransaction(async (session) => {
    const order = await Order.findById(orderId).session(session);
    if (!order) {
      const err = new Error('Order not found');
      err.statusCode = 404;
      throw err;
    }
    if (order.shippingMethod !== 'local_shipping') {
      const err = new Error('Partial delivery is only for local shipping orders');
      err.statusCode = 400;
      throw err;
    }
    if (order.internalStatus !== 'local_shipping') {
      const err = new Error('Order must be in Local shipping to partial-deliver');
      err.statusCode = 400;
      throw err;
    }

    const totalUnits = (order.items || []).reduce((s, i) => s + (Number(i.quantity) || 0), 0);
    if (totalUnits < 2) {
      const err = new Error('Partial delivery needs more than one piece on the order');
      err.statusCode = 400;
      throw err;
    }

    const byItemId = new Map(
      (Array.isArray(deliveries) ? deliveries : []).map((d) => [
        String(d.itemId || d._id || ''),
        Math.floor(Number(d.deliveredQuantity ?? d.deliveredQty ?? d.quantity)),
      ])
    );

    const deliveredLines = [];
    const undeliveredLines = [];
    const deliveredLabels = [];
    const returnedLabels = [];

    for (const item of order.items || []) {
      const lineQty = Number(item.quantity) || 0;
      if (lineQty < 1 || !item.variantId) continue;

      const key = String(item._id);
      if (!byItemId.has(key)) {
        const err = new Error(`Missing delivery qty for item ${item.sku || key}`);
        err.statusCode = 400;
        throw err;
      }
      const deliveredQty = byItemId.get(key);
      if (!Number.isFinite(deliveredQty) || deliveredQty < 0 || deliveredQty > lineQty) {
        const err = new Error(
          `Delivered qty for ${item.sku || 'item'} must be between 0 and ${lineQty}`
        );
        err.statusCode = 400;
        throw err;
      }
      const returnedQty = lineQty - deliveredQty;

      if (deliveredQty > 0) {
        deliveredLines.push({
          variantId: item.variantId,
          sku: item.sku,
          quantity: deliveredQty,
          unitSellingPrice: item.unitSellingPrice,
          unitCogs: item.unitCogs,
          isOnOffer: item.isOnOffer,
          offerType: item.offerType,
          unitCompareAtPrice: item.unitCompareAtPrice,
        });
        deliveredLabels.push(`${item.sku}×${deliveredQty}`);
      }
      if (returnedQty > 0) {
        undeliveredLines.push({
          variantId: item.variantId,
          sku: item.sku,
          quantity: returnedQty,
        });
        returnedLabels.push(`${item.sku}×${returnedQty}`);
      }
    }

    const deliveredUnits = deliveredLines.reduce((s, i) => s + i.quantity, 0);
    const returnedUnits = undeliveredLines.reduce((s, i) => s + i.quantity, 0);
    if (deliveredUnits < 1) {
      const err = new Error('Select at least one piece as delivered (or cancel the order)');
      err.statusCode = 400;
      throw err;
    }
    if (returnedUnits < 1) {
      const err = new Error('All pieces marked delivered — use full Delivered instead');
      err.statusCode = 400;
      throw err;
    }

    // Finalize stock for delivered units; release remaining hold for unreceived units
    // (back to sellable warehouse / Shopify). Use outstanding-hold helper so partial
    // qty on the same SKU cannot over-release.
    const deliveryEntries = await buildDeliveryStockEntries(order._id, deliveredLines, session);
    // Apply delivery first so hold math for undelivered lines sees updated net hold.
    let ledgerDocs = [];
    if (deliveryEntries.length) {
      ledgerDocs = await applyLedgerEntries(deliveryEntries, session);
    }
    const releaseEntries = await buildOutstandingHoldReleaseEntries(
      order._id,
      undeliveredLines,
      session
    );
    if (releaseEntries.length) {
      const released = await applyLedgerEntries(releaseEntries, session);
      ledgerDocs = [...ledgerDocs, ...released];
      if (released._negativeCrossings?.length) {
        ledgerDocs._negativeCrossings = [
          ...(ledgerDocs._negativeCrossings || []),
          ...released._negativeCrossings,
        ];
      }
    }
    // Clear any leftover hold (edited/removed lines) so delivered orders never leave orphans.
    const leftoverHold = await buildFullOrderHoldReleaseEntries(order._id, session);
    if (leftoverHold.length) {
      for (const e of leftoverHold) e.reasonCode = 'partial_delivery_clear_leftover_hold';
      const extra = await applyLedgerEntries(leftoverHold, session);
      ledgerDocs = [...ledgerDocs, ...extra];
    }

    const newTotal = deliveredLines.reduce(
      (s, i) => s + (Number(i.unitSellingPrice) || 0) * i.quantity,
      0
    );
    const newCogs = deliveredLines.reduce(
      (s, i) => s + (Number(i.unitCogs) || 0) * i.quantity,
      0
    );

    const staffNote =
      (typeof note === 'string' && note.trim()) ||
      `Partial local delivery · delivered ${deliveredLabels.join(', ')} · returned to stock ${returnedLabels.join(', ')}`;

    order.items = deliveredLines;
    order.totalSellingPrice = Math.round(newTotal * 100) / 100;
    order.totalCogsSnapshot = Math.round(newCogs * 100) / 100;
    order.verificationLog = order.verificationLog || [];
    order.verificationLog.push({
      outcome: 'confirmed',
      note: staffNote,
      actorUserId,
    });
    await order.save({ session });

    await transitionOrder(
      order,
      'delivered',
      { source: 'user_action', actorUserId, note: staffNote },
      session
    );
    await Customer.updateOne({ _id: order.customerId }, { $inc: { lifetimeDelivered: 1 } }, { session });

    const fresh = await Order.findById(order._id).session(session);
    await recordDeliveryJournal(fresh, actorUserId);
    fresh._ledgerDocs = ledgerDocs;
    fresh._partialSummary = {
      deliveredUnits,
      returnedUnits,
      deliveredLabels,
      returnedLabels,
    };
    return fresh;
  });

  await afterLedgerApplied(delivered?._ledgerDocs);
  await checkVariantsLowStock((delivered?.items || []).map((i) => i.variantId));

  // Unreceived pieces are sellable again — unblock any Out of stock orders waiting on them.
  const fromLedger = (delivered?._ledgerDocs || [])
    .filter((d) => d?.ledgerType === 'on_hold_release' && Number(d.quantityDelta) < 0)
    .map((d) => d.variantId?._id ?? d.variantId)
    .filter(Boolean);
  if (fromLedger.length) {
    await releaseOutOfStockOrdersIfRestocked(fromLedger, {
      actorUserId,
      note: 'Auto: partial local delivery returned pieces to stock',
    });
  }

  return delivered;
}

/**
 * Admin confirms the Flextock package is physically back (cancel / fail / exchange collect).
 * Moves to back_from_flextock — warehouse then scans on Returns (hold stays until scan).
 * Optionally cancels the Flextock outbound order when cancelRemote is true.
 */
export async function returnFlextockToStock(
  orderId,
  actorUserId,
  { note, intent, reason, cancelRemote = false } = {}
) {
  const result = await withTransaction(async (session) => {
    const order = await Order.findById(orderId).session(session);
    if (!order) {
      const err = new Error('Order not found');
      err.statusCode = 404;
      throw err;
    }
    if (order.shippingMethod !== 'flextock') {
      const err = new Error('Only Flextock orders can return this way');
      err.statusCode = 400;
      throw err;
    }
    const allowed = [
      'awaiting_bosta_pickup',
      'picked_up_by_bosta',
      'in_transit',
      'failed_delivery',
    ];
    const deliveredCollectBack =
      order.internalStatus === 'delivered'
      && (order.isExchangeOrder || order.isReturnOrder);
    if (!allowed.includes(order.internalStatus) && !deliveredCollectBack) {
      const err = new Error(
        'Order must be awaiting / with Flextock courier, Failed delivery, or a delivered Flextock exchange/refund to mark Back from Flextock'
      );
      err.statusCode = 400;
      throw err;
    }

    const kind = ['cancel', 'exchange', 'failed', 'refund'].includes(intent) ? intent : 'failed';
    order.localReturnIntent = kind === 'refund' ? 'failed' : kind;
    if (kind === 'cancel' && reason) order.cancellationReason = reason;
    await order.save({ session });

    const staffNote =
      (typeof note === 'string' && note.trim()) ||
      (kind === 'cancel'
        ? 'Cancel — package back from Flextock, scan on Returns'
        : kind === 'exchange'
          ? 'Exchange — package back from Flextock, scan on Returns'
          : deliveredCollectBack || order.isReturnOrder
            ? 'Collect / refund bag back from Flextock — scan on Returns'
            : 'Admin confirmed package is back from Flextock — scan on Returns');

    await transitionOrder(
      order,
      'back_from_flextock',
      { source: 'user_action', actorUserId, note: staffNote },
      session
    );

    return Order.findById(orderId).session(session);
  });

  if (cancelRemote && result?.flextockOrderCode) {
    try {
      const { cancelFlextockOrder } = await import('../integrations/flextock/orders.service.js');
      await cancelFlextockOrder(result.flextockOrderCode, result.flextockOrderType || 'outbound');
    } catch (err) {
      logger.warn(
        { err: err.message, orderId: String(orderId), code: result.flextockOrderCode },
        'Flextock cancel API failed after Back from Flextock — OMS already moved'
      );
    }
  }

  return result;
}

/**
 * Admin confirms the Turuq package is physically back (cancel / fail / exchange collect).
 * Moves to back_from_turuq — warehouse then scans on Returns (hold stays until scan).
 * Turuq Open API has no public cancel endpoint; poll will update carrier status separately.
 */
export async function returnTuruqToStock(
  orderId,
  actorUserId,
  { note, intent, reason } = {}
) {
  const result = await withTransaction(async (session) => {
    const order = await Order.findById(orderId).session(session);
    if (!order) {
      const err = new Error('Order not found');
      err.statusCode = 404;
      throw err;
    }
    if (order.shippingMethod !== 'turuq') {
      const err = new Error('Only Turuq orders can return this way');
      err.statusCode = 400;
      throw err;
    }
    const allowed = [
      'awaiting_bosta_pickup',
      'picked_up_by_bosta',
      'in_transit',
      'failed_delivery',
    ];
    const deliveredCollectBack =
      order.internalStatus === 'delivered'
      && (order.isExchangeOrder || order.isReturnOrder);
    if (!allowed.includes(order.internalStatus) && !deliveredCollectBack) {
      const err = new Error(
        'Order must be awaiting / with Turuq courier, Failed delivery, or a delivered Turuq exchange/refund to mark Back from Turuq'
      );
      err.statusCode = 400;
      throw err;
    }

    const kind = ['cancel', 'exchange', 'failed', 'refund'].includes(intent) ? intent : 'failed';
    order.localReturnIntent = kind === 'refund' ? 'failed' : kind;
    if (kind === 'cancel' && reason) order.cancellationReason = reason;
    await order.save({ session });

    const staffNote =
      (typeof note === 'string' && note.trim()) ||
      (kind === 'cancel'
        ? 'Cancel — package back from Turuq, scan on Returns'
        : kind === 'exchange'
          ? 'Exchange — package back from Turuq, scan on Returns'
          : deliveredCollectBack || order.isReturnOrder
            ? 'Collect / refund bag back from Turuq — scan on Returns'
            : 'Admin confirmed package is back from Turuq — scan on Returns');

    await transitionOrder(
      order,
      'back_from_turuq',
      { source: 'user_action', actorUserId, note: staffNote },
      session
    );

    return Order.findById(orderId).session(session);
  });

  return result;
}

/**
 * Admin confirms the local courier brought the package back.
 * Moves to back_from_local_shipping — warehouse then scans on Returns (hold stays until scan).
 */
export async function returnLocalShippingToStock(orderId, actorUserId, { note, intent, reason } = {}) {
  return withTransaction(async (session) => {
    const order = await Order.findById(orderId).session(session);
    if (!order) {
      const err = new Error('Order not found');
      err.statusCode = 404;
      throw err;
    }
    if (order.shippingMethod !== 'local_shipping') {
      const err = new Error('Only local shipping orders can return this way');
      err.statusCode = 400;
      throw err;
    }
    const allowed = ['local_shipping', 'failed_delivery'];
    // Post-delivery local exchange / refund: collect bag comes back after the new pair was delivered.
    const deliveredCollectBack =
      order.internalStatus === 'delivered'
      && (order.isExchangeOrder || order.isReturnOrder);
    if (!allowed.includes(order.internalStatus) && !deliveredCollectBack) {
      const err = new Error(
        'Order must be in Local shipping, Failed delivery, or a delivered local exchange/refund to mark back from local shipping'
      );
      err.statusCode = 400;
      throw err;
    }

    const kind = ['cancel', 'exchange', 'failed', 'refund'].includes(intent) ? intent : 'failed';
    order.localReturnIntent = kind === 'refund' ? 'failed' : kind;
    if (kind === 'cancel' && reason) order.cancellationReason = reason;
    await order.save({ session });

    const staffNote =
      (typeof note === 'string' && note.trim()) ||
      (kind === 'cancel'
        ? 'Cancel — package back from local shipping, scan on Returns'
        : kind === 'exchange'
          ? 'Exchange — package back from local shipping, scan on Returns'
          : deliveredCollectBack || order.isReturnOrder
            ? 'Collect / refund bag back from local shipping — scan on Returns'
            : 'Admin confirmed package is back from local shipping — scan on Returns');

    await transitionOrder(
      order,
      'back_from_local_shipping',
      { source: 'user_action', actorUserId, note: staffNote },
      session
    );

    return Order.findById(orderId).session(session);
  });
}

/**
 * Staff confirms the customer left collect / refund items at the store.
 * Moves to back_from_pickup — warehouse then scans on Returns.
 */
export async function returnPickupToStock(orderId, actorUserId, { note, intent } = {}) {
  return withTransaction(async (session) => {
    const order = await Order.findById(orderId).session(session);
    if (!order) {
      const err = new Error('Order not found');
      err.statusCode = 404;
      throw err;
    }
    if (order.shippingMethod !== 'pickup') {
      const err = new Error('Only store pickup orders can return this way');
      err.statusCode = 400;
      throw err;
    }

    const readyCollect =
      order.internalStatus === 'verified_ready_for_shipping'
      && (order.isReturnOrder || order.isExchangeOrder);
    const deliveredCollectBack =
      order.internalStatus === 'delivered'
      && (order.isExchangeOrder || order.isReturnOrder);

    if (!readyCollect && !deliveredCollectBack) {
      const err = new Error(
        'Order must be a Ready pickup return/exchange, or a delivered pickup exchange/refund, to mark Back from pickup'
      );
      err.statusCode = 400;
      throw err;
    }

    const kind = ['exchange', 'failed', 'refund'].includes(intent) ? intent : 'failed';
    order.localReturnIntent = kind === 'refund' ? 'failed' : kind;
    await order.save({ session });

    const staffNote =
      (typeof note === 'string' && note.trim()) ||
      (order.isExchangeOrder
        ? 'Collect left at store — Back from pickup, scan on Returns'
        : 'Refund items left at store — Back from pickup, scan on Returns');

    await transitionOrder(
      order,
      'back_from_pickup',
      { source: 'user_action', actorUserId, note: staffNote },
      session
    );

    return Order.findById(orderId).session(session);
  });
}

import { computeCustomerRefundAmount } from '../utils/computeCustomerRefundAmount.js';

/**
 * Money owed back to the customer for a return / exchange-with-credit.
 * Prefer stored refundAmount, then collect line prices, then linked prior order lines.
 */
export { computeCustomerRefundAmount };

export async function confirmReturnedToStock(
  orderId,
  actorUserId,
  { note, returnReason, returnReasonNote } = {}
) {
  const result = await withTransaction(async (session) => {
    const order = await Order.findById(orderId).session(session);
    if (!order) {
      const err = new Error('Order not found');
      err.statusCode = 404;
      throw err;
    }

    if (!CONFIRMABLE_RETURN_STATUSES.includes(order.internalStatus)) {
      const err = new Error(
        'Only returning / Back at Bosta / back from local shipping / back from pickup / back from Flextock / back from Turuq orders can be confirmed into warehouse stock'
      );
      err.statusCode = 400;
      throw err;
    }

    // Critical: collect must be what the customer already has on the original order.
    // Heal wrong sizes (deliver SKU saved as collect) before restocking.
    const priorId = order.exchangeFromOrderId || order.returnFromOrderId;
    if (priorId && (order.isExchangeOrder || order.isReturnOrder)) {
      const prior = await Order.findById(priorId).session(session);
      if (prior) {
        const rawCollect =
          Array.isArray(order.bostaReturnItems) && order.bostaReturnItems.length
            ? order.bostaReturnItems
            : order.isReturnOrder
              ? order.items
              : [];
        if (rawCollect.length) {
          const { items: healed, changed, fixes } = healCollectToPriorOrder(rawCollect, prior);
          assertCollectFromPriorOrder(healed, prior, {
            kind: order.isReturnOrder ? 'return' : 'exchange',
          });
          if (changed) {
            order.bostaReturnItems = healed;
            order.verificationLog = order.verificationLog || [];
            order.verificationLog.push({
              outcome: 'confirmed',
              note: `Auto-fixed collect to original order sizes: ${fixes
                .map((f) => `${f.from}→${f.to}`)
                .join(', ')}`,
              actorUserId,
              createdAt: new Date(),
            });
          }
        }
      }
    }

    // Persist the structured reason for analytics.
    // Never wipe an order-manager note with an empty warehouse note.
    if (returnReason) order.returnReason = returnReason;
    if (typeof returnReasonNote === 'string' && returnReasonNote.trim()) {
      const warehouseNote = returnReasonNote.trim().slice(0, 500);
      if (!order.returnReasonNote) {
        order.returnReasonNote = warehouseNote;
      } else if (warehouseNote !== order.returnReasonNote.trim()) {
        order.returnReasonNote = `${order.returnReasonNote.trim()}\n[Warehouse]: ${warehouseNote}`.slice(0, 500);
      }
    }

    /**
     * What physically arrives at the warehouse:
     * - Exchange (sold): COLLECT lines (bostaReturnItems) → +real stock
     * - Exchange (never sold): outbound package came back → release hold only
     * - Refund CRP: pickup lines → +real stock
     * - Post-sale RTO: order.items that were decremented → +real stock
     * - Pre-sale refused: release remaining hold on order.items only
     *
     * Use ledger truth (decrement vs return) — do not trust deliveredAt alone.
     */
    const collectLines =
      Array.isArray(order.bostaReturnItems) && order.bostaReturnItems.length > 0
        ? order.bostaReturnItems
        : order.items;

    const fmtLines = (lines) =>
      (lines || []).map((i) => `${i.sku || '?'}×${i.quantity || 0}`).join(', ') || 'none';

    let ledgerEntries = [];
    let restockVariantIds = [];
    let confirmNote;

    const skipCollectRestock = Boolean(order.skipCollectRestock);

    if (order.isExchangeOrder) {
      const collectRestock = await buildOutstandingReturnRestockEntries(
        order._id,
        collectLines,
        session
      );
      const outboundRestock = await buildOutstandingReturnRestockEntries(
        order._id,
        order.items,
        session
      );
      const outboundHold = await buildOutstandingHoldReleaseEntries(order._id, order.items, session);
      const actions = exchangeConfirmActions(order, {
        outboundRestockLen: outboundRestock.length,
        hasCollectLines: Boolean(collectLines?.length),
      });

      const collectPlusReal = actions.applyCollectPlusReal
        ? collectRestock.length
          ? collectRestock
          : buildPostDeliveryReturnEntries(order._id, collectLines)
        : [];
      const outboundEntries = actions.applyOutboundRestock
        ? outboundRestock
        : actions.applyOutboundHold
          ? outboundHold
          : [];

      ledgerEntries = [...collectPlusReal, ...outboundEntries];
      restockVariantIds = [
        ...(actions.applyCollectPlusReal ? collectLines || [] : []),
        ...(actions.applyOutboundRestock ? order.items || [] : []),
      ]
        .map((i) => i.variantId)
        .filter(Boolean);

      if (skipCollectRestock) {
        confirmNote =
      note ||
          `Exception: factory-broken collect not restocked (${fmtLines(collectLines)})`;
      } else if (actions.applyCollectPlusReal && (actions.applyOutboundHold || actions.applyOutboundRestock)) {
        confirmNote =
          note ||
          `Exchange returned — restocked collect ${fmtLines(collectLines)}; outbound ${
            actions.applyOutboundRestock ? 'restocked' : 'hold released'
          } (${fmtLines(order.items)})`;
      } else if (actions.applyCollectPlusReal) {
        confirmNote =
          note || `Exchange collect received — restocked ${fmtLines(collectLines)}`;
      } else {
        confirmNote =
          note ||
          `Exchange not delivered — released hold on ${fmtLines(order.items)}`;
      }
    } else if (order.isReturnOrder) {
      ledgerEntries = await buildOutstandingReturnRestockEntries(order._id, collectLines, session);
      if (!ledgerEntries.length && collectLines?.length) {
        // Refund pickup: goods were never decremented against this CRP order — always +real.
        ledgerEntries = buildPostDeliveryReturnEntries(order._id, collectLines);
      }
      restockVariantIds = (collectLines || []).map((i) => i.variantId).filter(Boolean);
      confirmNote =
        note || `Refund pickup received — restocked ${fmtLines(collectLines)}`;
    } else {
      const restock = await buildOutstandingReturnRestockEntries(order._id, order.items, session);
      if (restock.length) {
        ledgerEntries = restock;
        restockVariantIds = (order.items || []).map((i) => i.variantId).filter(Boolean);
        confirmNote =
          note || `Physical receipt confirmed — returned to warehouse stock (${fmtLines(order.items)})`;
      } else {
        ledgerEntries = await buildOutstandingHoldReleaseEntries(order._id, order.items, session);
        confirmNote =
          note ||
          (ledgerEntries.length
            ? `Physical receipt confirmed — hold released, never sold (${fmtLines(order.items)})`
            : `Physical receipt confirmed — stock already aligned (${fmtLines(order.items)})`);
      }
    }

    const ledgerDocs = ledgerEntries.length
      ? await applyLedgerEntries(ledgerEntries, session)
      : [];

    // Always clear any leftover on-hold for this order (sold RTOs can still have
    // orphan holds if items were edited; undelivered paths may miss a line).
    const leftoverHold = await buildFullOrderHoldReleaseEntries(order._id, session);
    let allLedgerDocs = ledgerDocs;
    if (leftoverHold.length) {
      for (const e of leftoverHold) e.reasonCode = 'return_clear_leftover_hold';
      const extra = await applyLedgerEntries(leftoverHold, session);
      allLedgerDocs = [...ledgerDocs, ...extra];
    }

    const usesBackIntent = ['local_shipping', 'flextock', 'turuq'].includes(order.shippingMethod);
    const localIntent = usesBackIntent ? order.localReturnIntent : null;
    let nextStatus = 'returned_to_stock';

    if (localIntent === 'cancel') {
      nextStatus = 'cancelled';
    } else if (localIntent === 'exchange') {
      nextStatus = 'pending_verification';
    } else {
      let priorDoc = null;
      if (order.returnFromOrderId || order.exchangeFromOrderId) {
        const priorId = order.returnFromOrderId || order.exchangeFromOrderId;
        priorDoc = await Order.findById(priorId).session(session);
      }

      if (shouldQueuePendingRefund(order)) {
        nextStatus = 'pending_refund';
        const resolved = computeCustomerRefundAmount(order, priorDoc);
        if (resolved > 0) order.refundAmount = resolved;
      }
    }

    await transitionOrder(
      order,
      nextStatus,
      {
        source: 'user_action',
        actorUserId,
        note:
          nextStatus === 'cancelled'
            ? `${confirmNote} — cancelled after warehouse scan`
            : nextStatus === 'pending_verification'
              ? `${confirmNote} — scanned back, ready to exchange`
              : nextStatus === 'pending_refund'
                ? `${confirmNote} — scanned into warehouse stock; awaiting admin refund payout confirmation`
                : confirmNote,
      },
      session
    );

    if (nextStatus === 'cancelled') {
      await recordCustomerCancellation(order.customerId, session);
    } else {
      await Customer.updateOne(
        { _id: order.customerId },
        { $inc: { lifetimeRejectedOrReturned: 1 } },
        { session }
      );
    }

    return {
      order: await Order.findById(orderId).session(session),
      ledgerDocs: allLedgerDocs,
      restockVariantIds,
      nextStatus,
      syncVariantIds: [
        ...new Set(
          [
            ...(order.items || []).map((i) => i.variantId),
            ...(order.bostaReturnItems || []).map((i) => i.variantId),
            ...restockVariantIds,
            ...leftoverHold.map((e) => e.variantId),
          ]
            .map((id) => (id != null ? String(id) : null))
            .filter(Boolean)
        ),
      ],
    };
  });

  // Always force Shopify for every SKU on the return — even if ledger was hold-only
  // or a prior push failed. Retries + Agenda backup live inside enqueueShopifySync.
  await afterLedgerApplied(result.ledgerDocs, {
    forcePolicyFull: true,
    variantIds: result.syncVariantIds,
    actorUserId,
    oosNote: 'Auto: return confirmed — stock back, order ready to ship',
  });

  // Also release using explicit restock ids (covers edge cases where ledger docs
  // omit variantId shape). skipOos on afterLedger already queued one pass.
  const fromLedger = (result.ledgerDocs || [])
    .filter((d) => d?.ledgerType === 'real_stock_increment_return' && Number(d.quantityDelta) > 0)
    .map((d) => d.variantId?._id ?? d.variantId);
  const restockIds = [...new Set([...(result.restockVariantIds || []), ...fromLedger].filter(Boolean))];
  if (restockIds.length) {
    await releaseOutOfStockOrdersIfRestocked(restockIds, {
      actorUserId,
      note: 'Auto: return/exchange restocked SKUs — back to Ready to ship',
    });
  }

  const confirmed = result.order;
  if (
    result.nextStatus === 'cancelled' &&
    confirmed?.orderSource === 'shopify' &&
    confirmed?.shopifyOrderId
  ) {
    try {
      const { cancelShopifyOrder } = await import('../integrations/shopify/mutations/orderCancel.js');
      await cancelShopifyOrder({
        shopifyOrderId: confirmed.shopifyOrderId,
        reason: confirmed.cancellationReason || 'other',
        staffNote: 'Cancelled after warehouse scanned local-shipping return',
        notifyCustomer: false,
        refund: confirmed.paymentMethod === 'online',
      });
    } catch (err) {
      logger.warn(
        { err: err?.message || err, orderId: String(confirmed._id) },
        'Shopify cancel after local return scan failed'
      );
    }
  }

  return confirmed;
}

/**
 * After warehouse stock increases, move Out of stock orders back to Ready to ship
 * when every line can be covered by free warehouse stock + that order's existing hold.
 *
 * Pass variantIds to limit the scan; omit / empty to scan every out_of_stock order
 * (used by the periodic safety job).
 */
let oosReleaseChain = Promise.resolve();

export function releaseOutOfStockOrdersIfRestocked(variantIds, opts) {
  // The stock check runs outside the release transaction, so two concurrent runs (intake +
  // periodic scan) could both hand the same shelf units to different orders. Run one at a time.
  const run = oosReleaseChain.then(async () => {
    const oos = await releaseOutOfStockOrdersNow(variantIds, opts);
    const preorders = await releasePreorderOrdersNow(variantIds, opts);
    return { ...oos, preorders };
  });
  oosReleaseChain = run.catch(() => {});
  return run;
}

async function releaseOutOfStockOrdersNow(
  variantIds,
  { actorUserId = null, note } = {}
) {
  const ids = [
    ...new Set(
      (variantIds || [])
        .map((id) => String(id || '').trim())
        .filter((id) => mongoose.Types.ObjectId.isValid(id))
    ),
  ];

  const query = { internalStatus: 'out_of_stock' };
  if (ids.length) {
    query['items.variantId'] = { $in: ids.map((id) => new mongoose.Types.ObjectId(id)) };
  }

  const candidates = await Order.find(query)
    .sort({ verifiedAt: 1, placedAt: 1 })
    .select('_id items shopifyOrderName');

  if (!candidates.length) return { released: [], checked: 0 };

  const neededVariantIds = [
    ...new Set(
      candidates.flatMap((o) => (o.items || []).map((i) => String(i.variantId))).filter(Boolean)
    ),
  ];
  const variants = await Variant.find({ _id: { $in: neededVariantIds } }).select(
    'realStock onHoldStock sku'
  );
  const stockById = new Map(
    variants.map((v) => [
      String(v._id),
      { real: v.realStock ?? 0, hold: Math.max(0, v.onHoldStock ?? 0) },
    ])
  );

  const released = [];
  const releaseNote = note || 'Auto: stock restocked — back to Ready to ship';

  /**
   * Holds that truly compete for shelf stock: Ready to ship / with courier / etc.
   * Other Out-of-stock orders are a soft queue — they must not block each other
   * when warehouse real qty is enough for the oldest order (FIFO).
   */
  async function competingPipelineHold(variantId, excludeOrderId) {
    const vid = new mongoose.Types.ObjectId(String(variantId));
    const rows = await InventoryLedger.aggregate([
      {
        $match: {
          variantId: vid,
          orderId: { $ne: null },
          ledgerType: { $in: ['on_hold_reserve', 'on_hold_release'] },
        },
      },
      { $group: { _id: '$orderId', net: { $sum: '$quantityDelta' } } },
      { $match: { net: { $gt: 0 } } },
    ]);
    let competing = 0;
    for (const row of rows) {
      if (excludeOrderId && String(row._id) === String(excludeOrderId)) continue;
      const o = await Order.findById(row._id).select('internalStatus').lean();
      if (!o) continue;
      // Soft / terminal — do not treat as shelf competition.
      if (SOFT_QUEUE_STATUSES.has(o.internalStatus)) {
        continue;
      }
      competing += Number(row.net) || 0;
    }
    return competing;
  }

  for (const order of candidates) {
    const lines = order.items || [];
    if (!lines.length) continue;

    // Fresh warehouse real for this order's SKUs before deciding.
    for (const item of lines) {
      const key = String(item.variantId);
      const v = await Variant.findById(item.variantId).select('realStock onHoldStock');
      if (v) {
        stockById.set(key, {
          real: v.realStock ?? 0,
          hold: Math.max(0, v.onHoldStock ?? 0),
        });
      }
    }

    let fullyStocked = true;
    for (const item of lines) {
      const need = Number(item.quantity) || 0;
      const stock = stockById.get(String(item.variantId));
      if (!stock || need < 1) {
        fullyStocked = false;
        break;
      }
      // Shelf left after Ready/shipping holds only (other OOS do not block FIFO).
      const pipelineHold = await competingPipelineHold(item.variantId, order._id);
      const availableForOrder = stock.real - pipelineHold;
      if (availableForOrder < need) {
        fullyStocked = false;
        break;
      }
    }
    if (!fullyStocked) continue;

    try {
      let ledgerDocs = [];
      const didRelease = await withTransaction(async (session) => {
        const fresh = await Order.findById(order._id).session(session);
        if (!fresh || fresh.internalStatus !== 'out_of_stock') return false;
        ledgerDocs = await ensureOrderStockHeld(fresh._id, fresh.items, session);
        await transitionOrder(
          fresh,
          'verified_ready_for_shipping',
          {
            source: 'system',
            actorUserId,
            note: releaseNote,
          },
          session
        );
        return true;
      });
      if (didRelease) {
        await afterLedgerApplied(ledgerDocs, { skipOosAutoRelease: true });
        released.push(String(order._id));
        for (const item of lines) {
          const key = String(item.variantId);
          const v = await Variant.findById(item.variantId).select('realStock onHoldStock');
          if (v) {
            stockById.set(key, {
              real: v.realStock ?? 0,
              hold: Math.max(0, v.onHoldStock ?? 0),
            });
          }
        }
      }
    } catch (err) {
      logger.warn(
        { err: err?.message || err, orderId: String(order._id) },
        'Failed to auto-release out_of_stock order after restock'
      );
    }
  }

  if (released.length) {
    logger.info(
      { released: released.length, variantIds: ids.length ? ids : 'all' },
      'Auto-released out_of_stock orders after restock'
    );
  }

  return { released, checked: candidates.length };
}

/**
 * After warehouse stock increases, move Preorder orders to Verify when every line
 * can be covered. Holds stock at conversion so Verify matches Shopify pending orders.
 */
async function releasePreorderOrdersNow(
  variantIds,
  { actorUserId = null, note } = {}
) {
  const ids = [
    ...new Set(
      (variantIds || [])
        .map((id) => String(id || '').trim())
        .filter((id) => mongoose.Types.ObjectId.isValid(id))
    ),
  ];

  const query = { internalStatus: 'preorder' };
  if (ids.length) {
    query['items.variantId'] = { $in: ids.map((id) => new mongoose.Types.ObjectId(id)) };
  }

  const candidates = await Order.find(query)
    .sort({ placedAt: 1 })
    .select('_id items shopifyOrderName');

  if (!candidates.length) return { released: [], checked: 0 };

  const neededVariantIds = [
    ...new Set(
      candidates.flatMap((o) => (o.items || []).map((i) => String(i.variantId))).filter(Boolean)
    ),
  ];
  const variants = await Variant.find({ _id: { $in: neededVariantIds } }).select(
    'realStock onHoldStock sku'
  );
  const stockById = new Map(
    variants.map((v) => [
      String(v._id),
      { real: v.realStock ?? 0, hold: Math.max(0, v.onHoldStock ?? 0) },
    ])
  );

  const released = [];
  const releaseNote = note || 'Auto: SKU restocked — preorder moved to Verify';

  async function competingPipelineHold(variantId, excludeOrderId) {
    const vid = new mongoose.Types.ObjectId(String(variantId));
    const rows = await InventoryLedger.aggregate([
      {
        $match: {
          variantId: vid,
          orderId: { $ne: null },
          ledgerType: { $in: ['on_hold_reserve', 'on_hold_release'] },
        },
      },
      { $group: { _id: '$orderId', net: { $sum: '$quantityDelta' } } },
      { $match: { net: { $gt: 0 } } },
    ]);
    let competing = 0;
    for (const row of rows) {
      if (excludeOrderId && String(row._id) === String(excludeOrderId)) continue;
      const o = await Order.findById(row._id).select('internalStatus').lean();
      if (!o) continue;
      if (SOFT_QUEUE_STATUSES.has(o.internalStatus)) continue;
      competing += Number(row.net) || 0;
    }
    return competing;
  }

  for (const order of candidates) {
    const lines = order.items || [];
    if (!lines.length) continue;

    for (const item of lines) {
      const key = String(item.variantId);
      const v = await Variant.findById(item.variantId).select('realStock onHoldStock');
      if (v) {
        stockById.set(key, {
          real: v.realStock ?? 0,
          hold: Math.max(0, v.onHoldStock ?? 0),
        });
      }
    }

    const competingHoldByVariant = new Map();
    for (const item of lines) {
      competingHoldByVariant.set(
        String(item.variantId),
        await competingPipelineHold(item.variantId, order._id)
      );
    }
    if (!parkedLinesCoveredByStock(lines, stockById, competingHoldByVariant)) continue;

    try {
      let ledgerDocs = [];
      const didRelease = await withTransaction(async (session) => {
        const fresh = await Order.findById(order._id).session(session);
        if (!fresh || fresh.internalStatus !== 'preorder') return false;
        ledgerDocs = await ensureOrderStockHeld(fresh._id, fresh.items, session);
        await transitionOrder(
          fresh,
          'pending_verification',
          {
            source: 'system',
            actorUserId,
            note: releaseNote,
          },
          session
        );
        return true;
      });
      if (didRelease) {
        await afterLedgerApplied(ledgerDocs, { skipOosAutoRelease: true });
        released.push(String(order._id));
        for (const item of lines) {
          const key = String(item.variantId);
          const v = await Variant.findById(item.variantId).select('realStock onHoldStock');
          if (v) {
            stockById.set(key, {
              real: v.realStock ?? 0,
              hold: Math.max(0, v.onHoldStock ?? 0),
            });
          }
        }
      }
    } catch (err) {
      logger.warn(
        { err: err?.message || err, orderId: String(order._id) },
        'Failed to auto-move preorder to Verify after restock'
      );
    }
  }

  if (released.length) {
    logger.info(
      { released: released.length, variantIds: ids.length ? ids : 'all' },
      'Auto-moved preorders to Verify after restock'
    );
  }

  return { released, checked: candidates.length };
}

export function releasePreorderOrdersIfRestocked(variantIds, opts) {
  return releaseOutOfStockOrdersIfRestocked(variantIds, opts);
}

/** Periodic safety net: re-check every parked OOS / preorder against current warehouse stock. */
export async function scanOutOfStockOrdersForRelease() {
  return releaseOutOfStockOrdersIfRestocked([], {
    note: 'Auto: warehouse stock covers order — parked order released',
  });
}

export async function transitionOrderStatus(orderId, toStatus, meta) {
  const updated = await withTransaction(async (session) => {
    const order = await Order.findById(orderId).session(session);
    if (!order) {
      const err = new Error('Order not found');
      err.statusCode = 404;
      throw err;
    }

    if (toStatus === 'delivered') {
      return executeDelivered(order, meta, session);
    }

    let ledgerDocs = [];
    if (toStatus === 'verified_ready_for_shipping') {
      ledgerDocs = await ensureOrderStockHeld(order._id, order.items, session);
    }
    if (order.internalStatus === 'preorder' && toStatus === 'pending_verification') {
      for (const item of order.items || []) {
        const variant = await Variant.findById(item.variantId).session(session).select('sku realStock');
        const need = Number(item.quantity) || 0;
        if (!variant || (Number(variant.realStock) || 0) < need) {
          const err = new Error(
            `Preorder still waiting for stock${variant?.sku ? ` (${variant.sku})` : ''}`
          );
          err.statusCode = 409;
          throw err;
        }
      }
      ledgerDocs = await ensureOrderStockHeld(order._id, order.items, session);
    }

    await transitionOrder(order, toStatus, meta, session);
    const fresh = await Order.findById(orderId).session(session);
    fresh._ledgerDocs = ledgerDocs;
    return fresh;
  });

  if (toStatus === 'delivered' || toStatus === 'verified_ready_for_shipping' || toStatus === 'pending_verification') {
    await afterLedgerApplied(updated?._ledgerDocs, {
      variantIds: collectVariantIds(updated?._ledgerDocs, updated?.items),
    });
  } else if (toStatus === 'out_of_stock') {
    // Hold unchanged — re-push sellable (real − hold) in case create-time sync failed.
    await afterLedgerApplied([], {
      forcePolicyFull: true,
      variantIds: collectVariantIds([], updated?.items),
    });
  }
  if (toStatus === 'verified_ready_for_shipping') await notifyOrderVerified(updated);
  else if (toStatus === 'failed_delivery') await notifyFailedDelivery(updated);
  else if (
    toStatus === 'returned_awaiting_receipt'
    || toStatus === 'returning_to_origin'
    || toStatus === 'back_from_local_shipping'
    || toStatus === 'back_from_pickup'
    || toStatus === 'back_from_flextock'
    || toStatus === 'back_from_turuq'
  ) {
    await notifyReturnToOrigin(updated);
  } else if (toStatus === 'delivered') {
    await checkVariantsLowStock((updated?.items || []).map((i) => i.variantId));
  }

  return updated;
}

export async function reserveStockForOrder(orderId, items, session) {
  const entries = buildHoldReserveEntries(orderId, items);
  return applyLedgerEntries(entries, session);
}

/** Top up on_hold for any units not already reserved against this order. */
export async function ensureOrderStockHeld(orderId, items, session) {
  const entries = await buildMissingHoldEntries(orderId, items, session);
  if (!entries.length) return [];
  return applyLedgerEntries(entries, session);
}

export async function manualStockAdjustment({
  variantId,
  quantityDelta,
  reasonCode,
  actorUserId,
  skipOosAutoRelease = false,
  skipShopifySync = false,
}) {
  const result = await withTransaction(async (session) => {
    const entries = buildStockIntakeEntries({
      variantId,
      quantityDelta,
      reasonCode,
      actorUserId,
    });
    const ledgerDocs = await applyLedgerEntries(entries, session);
    const variant = await Variant.findById(variantId).session(session);
    return { variant, ledger: ledgerDocs[0], ledgerDocs, shopifySyncQueued: false };
  });
  await checkVariantsLowStock([variantId]);
  if (!skipOosAutoRelease && quantityDelta > 0) {
    result.oosReleased = await releaseOutOfStockOrdersIfRestocked([variantId], {
      actorUserId,
      note: 'Auto: stock intake restocked SKUs — back to Ready to ship',
    });
  }
  // Never throw after OMS commit — Shopify failure must not look like a failed intake
  // (retry would double warehouse stock). Queue Agenda on fail.
  if (!skipShopifySync) {
    result.shopifySync = await afterLedgerApplied(result.ledgerDocs, {
      forcePolicyFull: true,
      variantIds: [variantId],
      strict: false,
    });
  }
  return result;
}

export async function stockIntake({
  variantId,
  quantity,
  reasonCode,
  note,
  actorUserId,
  skipOosAutoRelease = false,
  skipShopifySync = false,
}) {
  if (quantity <= 0) {
    const err = new Error('Stock intake quantity must be positive');
    err.statusCode = 400;
    throw err;
  }
  return manualStockAdjustment({
    variantId,
    quantityDelta: quantity,
    reasonCode: reasonCode || 'restock',
    actorUserId,
    skipOosAutoRelease,
    skipShopifySync,
  });
}

/**
 * One Mongo transaction for the whole batch, then return. Shopify + OOS release
 * run after the response so the browser is not left on a dead 502 connection.
 */
export async function stockIntakeBatch({ items, reasonCode, actorUserId, inTransaction }) {
  if (!Array.isArray(items) || !items.length) {
    const err = new Error('items array is required');
    err.statusCode = 400;
    throw err;
  }

  const accepted = [];
  const entries = [];
  for (const item of items) {
    const quantity = Number(item.quantity);
    if (!item.variantId || !(quantity > 0)) continue;
    accepted.push({ variantId: item.variantId, quantity });
    entries.push(
      ...buildStockIntakeEntries({
        variantId: item.variantId,
        quantityDelta: quantity,
        reasonCode: reasonCode || 'restock',
        actorUserId,
      })
    );
  }

  if (!entries.length) {
    const err = new Error('Enter at least one size quantity greater than 0');
    err.statusCode = 400;
    throw err;
  }

  const { variantsById, ledgerDocs } = await withTransaction(async (session) => {
    if (inTransaction) await inTransaction(session);
    const docs = await applyLedgerEntries(entries, session);
    const ids = [...new Set(accepted.map((row) => row.variantId))];
    const variants = await Variant.find({ _id: { $in: ids } })
      .session(session)
      .select('sku realStock onHoldStock');
    return {
      ledgerDocs: docs,
      variantsById: new Map(variants.map((v) => [String(v._id), v])),
    };
  });

  await notifyNegativeStockCrossings(ledgerDocs?._negativeCrossings || []);
  await checkVariantsLowStock(accepted.map((row) => row.variantId));

  const restockedVariantIds = accepted.map((row) => row.variantId);
  const shopifySync = await pushSellableNow(restockedVariantIds);

  setImmediate(() => {
    releaseOutOfStockOrdersIfRestocked(restockedVariantIds, {
      actorUserId,
      note: 'Auto: stock intake restocked SKUs — back to Ready to ship',
    }).catch((err) => {
      logger.error({ err }, 'stock-intake batch OOS release failed');
    });
  });

  return {
    results: accepted.map((row) => {
      const variant = variantsById.get(String(row.variantId));
      return {
        variantId: row.variantId,
        quantity: row.quantity,
        sku: variant?.sku,
        realStock: variant?.realStock,
      };
    }),
    count: accepted.length,
    shopifySync,
    shopifySyncQueued: Boolean(shopifySync?.queued || shopifySync?.failed?.length),
    shopifyWarning: shopifySync?.failed?.length
      ? `Warehouse saved; Shopify still updating for ${shopifySync.failed.length} SKU(s)`
      : undefined,
  };
}

function staleStockCountError(rows, savedBefore = 0) {
  const list = rows.map((r) => `${r.sku} (was ${r.expected}, now ${r.current})`).join(', ');
  const saved = savedBefore ? ` ${savedBefore} earlier size(s) were already saved.` : '';
  const err = new Error(
    `Warehouse stock changed since you opened it: ${list}. Reload and enter the counts again.${saved}`
  );
  err.statusCode = 409;
  err.details = { stale: rows };
  return err;
}

/**
 * Set absolute warehouse realStock for many variants (open-stock count / Excel import).
 * Always pushes sellable qty (realStock − onHoldStock) to Shopify — all order holds count.
 */
export async function setRealStockBatch({ items, reasonCode = 'stock_count', actorUserId }) {
  if (!Array.isArray(items) || !items.length) {
    const err = new Error('items array is required');
    err.statusCode = 400;
    throw err;
  }

  const results = [];
  const allCrossings = [];

  // Absolute counts typed on an old screen would silently undo intakes/scans made since.
  const expectedRows = items.filter(
    (i) => i?.variantId && i.expectedRealStock != null && Number.isFinite(Number(i.expectedRealStock))
  );
  if (expectedRows.length) {
    const current = await Variant.find({ _id: { $in: expectedRows.map((i) => i.variantId) } })
      .select('sku realStock')
      .lean();
    const byId = new Map(current.map((v) => [String(v._id), v]));
    const stale = expectedRows
      .map((i) => ({ row: i, variant: byId.get(String(i.variantId)) }))
      .filter(({ row, variant }) => variant && (variant.realStock ?? 0) !== Number(row.expectedRealStock));
    if (stale.length) {
      throw staleStockCountError(
        stale.map(({ row, variant }) => ({
          sku: variant.sku,
          expected: Number(row.expectedRealStock),
          current: variant.realStock ?? 0,
        }))
      );
    }
  }

  for (const item of items) {
    const variantId = item.variantId;
    const target = Number(item.realStock ?? item.target ?? item.quantity);
    if (!variantId || !Number.isFinite(target)) continue;
    const expected =
      item.expectedRealStock != null && Number.isFinite(Number(item.expectedRealStock))
        ? Number(item.expectedRealStock)
        : null;

    const outcome = await withTransaction(async (session) => {
      const variant = await Variant.findById(variantId).session(session);
      if (!variant) {
        const err = new Error(`Variant not found: ${variantId}`);
        err.statusCode = 404;
        throw err;
      }
      const current = variant.realStock ?? 0;
      if (expected != null && current !== expected) {
        throw staleStockCountError([{ sku: variant.sku, expected, current }], results.length);
      }
      const delta = target - current;
      if (delta === 0) {
        return { variantId, sku: variant.sku, previous: current, realStock: current, changed: false };
      }
      const ledgerDocs = await applyLedgerEntries(
        [
          buildManualAdjustmentEntry({
            variantId,
            quantityDelta: delta,
            reasonCode,
            actorUserId,
          }),
        ],
        session
      );
      const updated = await Variant.findById(variantId).session(session);
      return {
        variantId,
        sku: updated.sku,
        previous: current,
        realStock: updated.realStock,
        changed: true,
        ledgerDocs,
      };
    });

    if (outcome.ledgerDocs?._negativeCrossings?.length) {
      allCrossings.push(...outcome.ledgerDocs._negativeCrossings);
    }
    results.push({
      variantId: outcome.variantId,
      sku: outcome.sku,
      previous: outcome.previous,
      realStock: outcome.realStock,
      changed: outcome.changed,
    });
  }

  await notifyNegativeStockCrossings(allCrossings);
  await checkVariantsLowStock(results.map((r) => r.variantId));

  if (!results.length) {
    const err = new Error('No valid stock set rows');
    err.statusCode = 400;
    throw err;
  }

  const shopifySync = await pushSellableNow(items.map((i) => i.variantId).filter(Boolean));

  const increasedIds = results
    .filter((r) => r.changed && r.realStock > r.previous)
    .map((r) => r.variantId);
  let oosReleased = { released: [], checked: 0 };
  if (increasedIds.length) {
    setImmediate(() => {
      releaseOutOfStockOrdersIfRestocked(increasedIds, {
        actorUserId,
        note: 'Auto: stock count restocked SKUs — back to Ready to ship',
      }).catch((err) => {
        logger.error({ err }, 'stock-set batch OOS release failed');
      });
    });
  }

  return { results, count: results.length, oosReleased, shopifySync };
}

/** Sequential manual codes: M-1000, M-1001, … (atomic via Settings). */
/** Match an existing customer by phone (any EG format) or create one; refresh name/email. */
export async function findOrCreateManualCustomer(customer, session) {
  let customerDoc = await Customer.findOne({ phone: customer.phone }).session(session);
  if (!customerDoc) {
    const core = normalizeEgPhoneDigits(customer.phone);
    if (core.length >= 7) {
      customerDoc = await Customer.findOne({
        $or: phoneMatchRegexes(customer.phone).map((re) => ({ phone: { $regex: re } })),
      }).session(session);
    }
  }
  if (!customerDoc) {
    [customerDoc] = await Customer.create(
      [{
        fullName: customer.fullName,
        phone: customer.phone,
        email: customer.email,
        riskFlag: customer.riskFlag || 'none',
      }],
      { session }
    );
    return customerDoc;
  }
  // Keep customer profile current so name/phone search stays accurate.
  const patch = {};
  if (customer.fullName && customer.fullName !== customerDoc.fullName) patch.fullName = customer.fullName;
  if (customer.email && customer.email !== customerDoc.email) patch.email = customer.email;
  if (Object.keys(patch).length) {
    Object.assign(customerDoc, patch);
    await customerDoc.save({ session });
  }
  return customerDoc;
}

export async function allocateManualOrderRef(session) {
  const START = 1000;
  const doc = await Settings.findOneAndUpdate(
    { key: 'global' },
    [
      {
        $set: {
          key: { $ifNull: ['$key', 'global'] },
          manualOrderNextSeq: {
            $add: [{ $ifNull: ['$manualOrderNextSeq', START - 1] }, 1],
          },
        },
      },
    ],
    { new: true, upsert: true, session }
  );
  const n = doc?.manualOrderNextSeq;
  if (!n || !Number.isFinite(n)) {
    const err = new Error('Failed to allocate manual order number');
    err.statusCode = 500;
    throw err;
  }
  return `M-${n}`;
}

/** Parse YYYY-MM-DD as Cairo noon; reject past dates. */
function parseCairoDelayDate(delayedUntil) {
  const ymd = String(delayedUntil || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) {
    const err = new Error('delayedUntil must be YYYY-MM-DD');
    err.statusCode = 400;
    throw err;
  }
  const until = new Date(`${ymd}T12:00:00+03:00`);
  if (Number.isNaN(until.getTime())) {
    const err = new Error('Invalid delay date');
    err.statusCode = 400;
    throw err;
  }
  const todayYmd = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  if (ymd < todayYmd) {
    const err = new Error('Delay date must be today or later');
    err.statusCode = 400;
    throw err;
  }
  return { ymd, until };
}

/** Ready-to-ship orders with a future ship-after date stay out of pick/fulfillment. */
function cairoTodayEnd() {
  const todayYmd = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  return new Date(`${todayYmd}T23:59:59.999+03:00`);
}

function shipAfterNotDueFilter() {
  const todayEnd = cairoTodayEnd();
  return {
    $or: [
      { delayedUntil: null },
      { delayedUntil: { $exists: false } },
      { delayedUntil: { $lte: todayEnd } },
    ],
  };
}

export async function createManualOrder({
  manualSource,
  shippingMethod,
  paymentMethod,
  shippingFee,
  customer,
  shippingAddress,
  items,
  totalSellingPrice,
  note,
  actorUserId,
  isCreatorOrder = false,
  isExchangeOrder = false,
  exchangeFromOrderId = null,
  isReturnOrder = false,
  returnFromOrderId = null,
  bostaReturnItems = null,
  delayedUntil: delayedUntilInput = null,
  delayNote: delayNoteInput = null,
  returnReason = null,
  returnReasonNote = null,
  refundAmount = null,
  isPreorder = false,
}) {
  const exchange = Boolean(isExchangeOrder);
  const customerReturn = Boolean(isReturnOrder);
  const preorder = isPreorder === true || isPreorder === 'true';

  if (exchange && customerReturn) {
    const err = new Error('Choose either Exchange or Return — not both');
    err.statusCode = 400;
    throw err;
  }

  if (preorder && (exchange || customerReturn)) {
    const err = new Error('Preorder is only for a new manual order, not exchange or return');
    err.statusCode = 400;
    throw err;
  }

  if (exchange && !exchangeFromOrderId) {
    const err = new Error('Select the previous order this exchange replaces');
    err.statusCode = 400;
    throw err;
  }

  if (customerReturn && !returnFromOrderId) {
    const err = new Error('Select the previous order this return is for');
    err.statusCode = 400;
    throw err;
  }

  if ((exchange || customerReturn) && !String(returnReasonNote || '').trim()) {
    const err = new Error(
      customerReturn
        ? 'Order manager must leave a note explaining why the customer requested this refund'
        : 'Order manager must leave a note explaining why the customer requested this exchange'
    );
    err.statusCode = 400;
    throw err;
  }

  if ((exchange || customerReturn) && String(returnReasonNote || '').trim().length < 5) {
    const err = new Error('Reason note must be at least 5 characters');
    err.statusCode = 400;
    throw err;
  }

  if (exchange && (!Array.isArray(bostaReturnItems) || bostaReturnItems.length < 1)) {
    const err = new Error('Select the items to collect from the customer for this exchange');
    err.statusCode = 400;
    throw err;
  }

  if (
    customerReturn &&
    (!Array.isArray(bostaReturnItems) || bostaReturnItems.length < 1) &&
    (!Array.isArray(items) || items.length < 1)
  ) {
    const err = new Error('Select the items to pick up for this return');
    err.statusCode = 400;
    throw err;
  }

  // Refund: if only collect lines were sent, mirror them into `items` (order schema requires items).
  const outboundItemsInput =
    customerReturn && (!Array.isArray(items) || items.length < 1) && Array.isArray(bostaReturnItems)
      ? bostaReturnItems.map((r) => ({
          variantId: r.variantId,
          quantity: r.quantity || 1,
          unitSellingPrice: 0,
        }))
      : items;

  const manualOrder = await withTransaction(async (session) => {
    const ref = await allocateManualOrderRef(session);
    let populatedLedger = [];
    let priorOrder = null;
    const priorId = exchange ? exchangeFromOrderId : customerReturn ? returnFromOrderId : null;
    if (priorId) {
      priorOrder = await Order.findById(priorId).session(session);
      if (!priorOrder) {
        const err = new Error('Previous order not found');
        err.statusCode = 404;
        throw err;
      }
      if (exchange || customerReturn) {
        assertCollectFromPriorOrder(bostaReturnItems, priorOrder, {
          kind: customerReturn ? 'return' : 'exchange',
        });
      }
    }

    const customerDoc = await findOrCreateManualCustomer(customer, session);

    const orderItems = [];
    let outboundGoodsValue = 0;
    for (const item of outboundItemsInput || []) {
      const variant = await resolveVariantForLine(item, session);
      if (!variant) {
        const err = new Error(
          `Variant not found for ${item.sku || item.variantId || 'line'} — re-sync catalog or pick the size again`
        );
        err.statusCode = 404;
        throw err;
      }
      const catalogUnit = Number(variant.sellingPrice) || 0;
      const inputUnit = Number(item.unitSellingPrice);
      const unitForDiff =
        Number.isFinite(inputUnit) && inputUnit > 0 ? inputUnit : catalogUnit;
      outboundGoodsValue += unitForDiff * (Number(item.quantity) || 0);
      orderItems.push({
        variantId: variant._id,
        sku: variant.sku,
        quantity: item.quantity,
        // Exchange line prices stay 0 on the order; upgrade amount lives in totalSellingPrice.
        unitSellingPrice: exchange || customerReturn ? 0 : (item.unitSellingPrice ?? variant.sellingPrice),
        unitCogs: variant.cogs,
      });
    }

    if (!orderItems.length) {
      const err = new Error(customerReturn ? 'Select the items to pick up for this return' : 'Add at least one item');
      err.statusCode = 400;
      throw err;
    }

    const isOfferOrder = exchange || customerReturn ? false : await annotateOfferItems(orderItems, session);

    // Exchange: signed (new − old). Upgrade → totalSellingPrice; downgrade → exchangeCreditAmount.
    // COD = upgrade + shipping − credit (customer still pays shipping when old is more expensive).
    let returnGoodsValue = 0;
    if (exchange && Array.isArray(bostaReturnItems)) {
      const priorLines = (priorOrder?.items || []).map((pi) => ({
        vid: String(pi.variantId?._id || pi.variantId || ''),
        sku: String(pi.sku || '').toUpperCase(),
        unit: Number(pi.unitSellingPrice) || 0,
        remaining: Number(pi.quantity) || 0,
      }));
      for (const r of bostaReturnItems) {
        const qty = Number(r.quantity) || 0;
        if (qty < 1) continue;
        const variant = await resolveVariantForLine(r, session);
        const vid = variant ? String(variant._id) : String(r.variantId || '');
        if (!vid) continue;
        const payloadUnit = Number(r.unitSellingPrice);
        let unit = Number.isFinite(payloadUnit) && payloadUnit > 0 ? payloadUnit : null;
        if (unit == null) {
          const line =
            priorLines.find((p) => p.vid === vid && p.remaining > 0) ||
            priorLines.find(
              (p) =>
                p.sku
                && p.sku === String(r.sku || variant?.sku || '').toUpperCase()
                && p.remaining > 0
            );
          if (line) {
            unit = line.unit;
            line.remaining = Math.max(0, line.remaining - qty);
          }
        }
        if (unit == null) {
          unit = Number(variant?.sellingPrice) || 0;
        }
        returnGoodsValue += unit * qty;
      }
    }

    const signedDiff = exchange
      ? Math.round((outboundGoodsValue - returnGoodsValue) * 100) / 100
      : 0;
    const exchangePriceDiff = exchange ? Math.max(0, signedDiff) : 0;
    const exchangeCreditAmount = exchange ? Math.max(0, -signedDiff) : 0;

    const total = customerReturn
      ? 0
      : exchange
        ? exchangePriceDiff
        : totalSellingPrice ?? orderItems.reduce(
            (sum, i) => sum + i.unitSellingPrice * i.quantity,
            0
          );

    // Exchange: COD = (new−old) + shipping; if old > new, credit reduces COD but shipping still applies.
    // Bosta shipping = staff-set fee, else Shopify zone rates (free ≥ 2999 on zones 1–4). Local = staff-set fee (default LOCAL_SHIPPING_FEE).
    // Return pickup: no COD / no shipping collect — courier must not give cash to customer.
    const feeRaw = shippingFee != null ? Number(shippingFee) : null;
    const method = shippingMethod || 'bosta';
    const destCity = shippingAddress?.city || priorOrder?.shippingAddress?.city;
    const zoneResolved = resolveShopifyZoneShippingFee(destCity, total);
    const finalShippingFee = customerReturn
      ? 0
      : method === 'local_shipping'
        ? resolveLocalShippingFee(shippingFee)
        : method === 'pickup'
          ? 0
            : exchange
            ? await resolveExchangeShippingFee({
                shippingFee: Number.isFinite(feeRaw) && feeRaw > 0 ? feeRaw : null,
                priorOrder,
                city: destCity,
                // City rate always — original-order free shipping must not zero exchange COD.
                goodsTotal: 0,
              })
            : isCreatorOrder && Number.isFinite(feeRaw) && feeRaw >= 0
              ? feeRaw
              : (() => {
                // Staff-typed fee wins; blank falls back to the Shopify zone for the destination city.
                const typed = parseStaffShippingFee(shippingFee);
                if (typed != null) return typed;
                if (destCity) return zoneResolved.fee;
                return DEFAULT_BOSTA_SHIPPING_FEE;
              })();

    const finalShippingAddress =
      method === 'pickup'
        ? undefined
        : {
            ...(shippingAddress || {}),
            phone: shippingAddress?.phone || customer.phone,
            fullName: shippingAddress?.fullName || customer.fullName,
          };

    const priorLabel = priorOrder
      ? priorOrder.shopifyOrderName || priorOrder.shopifyOrderId || priorOrder._id
      : null;
    const linkNote = exchange
      ? `Exchange for ${priorLabel}`
      : customerReturn
        ? `Return pickup for ${priorLabel}`
        : null;

    if (exchange && method === 'pickup') {
      // Store pickup exchange is allowed — hand new pair at counter, then Back from pickup for collect scan.
    } else if (customerReturn && method === 'pickup') {
      // Store pickup refund — customer brings items; Ready to ship → Back from pickup → scan.
    } else if (
      customerReturn
      && method !== 'bosta'
      && method !== 'local_shipping'
      && method !== 'turuq'
    ) {
      const err = new Error('Return / refund must use Bosta, Local shipping, Pickup, or Turuq');
      err.statusCode = 400;
      throw err;
    }

    let shipDelay = null;
    if (delayedUntilInput && !customerReturn) {
      shipDelay = parseCairoDelayDate(delayedUntilInput);
    }
    const delayNoteText =
      typeof delayNoteInput === 'string' ? delayNoteInput.trim().slice(0, 500) : '';

    const isPickup = method === 'pickup' && !exchange && !customerReturn;
    const localReturnPickup = customerReturn && method === 'local_shipping';
    const turuqReturnPickup = customerReturn && method === 'turuq';
    const pickupReturnOrExchange = (exchange || customerReturn) && method === 'pickup';
    const now = new Date();

    // Manual orders skip call-center verify:
    // - normal / exchange / local / bosta / customer pickup → Ready to ship
    // - Bosta refund / return → Returning to Warehouse (CRP inbound)
    // - Local refund → Back from local shipping (skip Fulfillment) → scan → Pending refund
    // - Pickup / Turuq refund → Ready to ship (then Back from pickup / Back from Turuq)
    // - Local exchange still Ready to ship so warehouse packs the new pair
    // - optional ship-after date → still Ready (stock held) but hidden from pick until that day
    const { initialStatus, localReturnIntent } = resolveManualOrderCreateRouting({
      preorder,
      customerReturn,
      exchange,
      shippingMethod: method,
    });
    // Enrich collect lines with SKU/title/price from variants + prior order so refund payout is accurate.
    let normalizedReturnItems = [];
    if (Array.isArray(bostaReturnItems) && bostaReturnItems.length) {
      const priorLines = (priorOrder?.items || []).map((pi) => ({
        vid: String(pi.variantId?._id || pi.variantId || ''),
        sku: String(pi.sku || '').toUpperCase(),
        unit: Number(pi.unitSellingPrice) || 0,
        remaining: Number(pi.quantity) || 0,
      }));
      for (const r of bostaReturnItems) {
        const variant = await resolveVariantForLine(r, session);
        if (!variant) {
          const err = new Error(
            `Return variant not found for ${r.sku || r.variantId || 'line'} — re-sync catalog or pick the size again`
          );
          err.statusCode = 404;
          throw err;
        }
        const payloadUnit = Number(r.unitSellingPrice);
        let unit = Number.isFinite(payloadUnit) && payloadUnit > 0 ? payloadUnit : null;
        if (unit == null) {
          const vid = String(variant._id);
          const sku = String(r.sku || variant.sku || '').toUpperCase();
          const line =
            priorLines.find((p) => p.vid === vid && p.remaining > 0) ||
            priorLines.find((p) => p.sku && p.sku === sku && p.remaining > 0);
          if (line) {
            unit = line.unit;
            line.remaining = Math.max(0, line.remaining - (Number(r.quantity) || 1));
          }
        }
        if (unit == null) unit = Number(variant.sellingPrice) || 0;
        normalizedReturnItems.push({
          variantId: variant._id,
          sku: r.sku || variant.sku,
          quantity: r.quantity || 1,
          title: r.title || variant.title,
          color: r.color || variant.color,
          size: r.size || variant.size,
          unitSellingPrice: unit,
        });
      }
    } else if (customerReturn) {
      normalizedReturnItems = orderItems.map((i) => ({
        variantId: i.variantId,
        sku: i.sku,
        quantity: i.quantity,
        unitSellingPrice: Number(i.unitSellingPrice) || 0,
      }));
    }

    let calcRefundAmount = 0;
    if (customerReturn || (exchange && exchangeCreditAmount > 0)) {
      calcRefundAmount = computeCustomerRefundAmount(
        {
          refundAmount: refundAmount != null && Number(refundAmount) >= 0 ? Number(refundAmount) : 0,
          isExchangeOrder: exchange,
          isReturnOrder: customerReturn,
          exchangeCreditAmount,
          bostaReturnItems: normalizedReturnItems.length
            ? normalizedReturnItems
            : bostaReturnItems,
          items: orderItems,
        },
        priorOrder
      );
    }

    const [order] = await Order.create(
      [{
        shopifyOrderId: ref,
        shopifyOrderName: ref,
        orderSource: 'manual',
        manualSource,
        shippingMethod: method,
        paymentMethod: customerReturn ? (priorOrder?.paymentMethod || 'cod') : (paymentMethod || 'cod'),
        shippingFee: finalShippingFee,
        onlinePaymentReference: paymentMethod === 'online' && !customerReturn ? ref : undefined,
        customerId: customerDoc._id,
        shippingAddress: finalShippingAddress,
        internalStatus: initialStatus,
        verifiedAt: preorder ? undefined : now,
        deliveredAt: undefined,
        closedAt: undefined,
        isCreatorOrder: exchange || customerReturn ? false : Boolean(isCreatorOrder),
        isOfferOrder,
        isExchangeOrder: exchange,
        exchangeFromOrderId: exchange ? priorOrder._id : undefined,
        exchangeCreditAmount: exchange ? exchangeCreditAmount : 0,
        skipCollectRestock: exchange ? Boolean(priorOrder.skipCollectRestock) : false,
        isReturnOrder: customerReturn,
        isPreorder: preorder,
        ...(localReturnIntent ? { localReturnIntent } : {}),
        returnFromOrderId: customerReturn ? priorOrder._id : undefined,
        returnReason: exchange || customerReturn ? (returnReason || 'other') : undefined,
        returnReasonNote:
          (exchange || customerReturn) && returnReasonNote
            ? String(returnReasonNote).trim().slice(0, 500)
            : undefined,
        refundAmount:
          Number(refundAmount) > 0
            ? Number(refundAmount)
            : calcRefundAmount,
        bostaReturnItems: normalizedReturnItems,
        totalSellingPrice: total,
        totalCogsSnapshot: orderItems.reduce((s, i) => s + (i.unitCogs || 0) * i.quantity, 0),
        items: orderItems,
        placedAt: now,
        assignedOrdersManagerId: actorUserId,
        ...(shipDelay
          ? {
              delayedUntil: shipDelay.until,
              delayNote: delayNoteText || `Ship after ${shipDelay.ymd}`,
            }
          : {}),
        verificationLog: [
          ...(returnReasonNote
            ? [
                {
                  outcome: 'confirmed',
                  note: `${customerReturn ? 'Refund' : 'Exchange'} reason note: ${String(returnReasonNote).trim()}`,
                  actorUserId,
                },
              ]
            : []),
          ...(exchange && normalizedReturnItems?.length
            ? [
                {
                  outcome: 'confirmed',
                  note: `Exchange directions · DELIVER: ${orderItems.map((i) => `${i.sku} (x${i.quantity})`).join(', ')} · COLLECT FROM CUSTOMER: ${normalizedReturnItems.map((c) => `${c.sku} (Size ${c.size || ''})`).join(', ')}`,
                  actorUserId,
                },
              ]
            : []),
          ...(note ? [{ outcome: 'confirmed', note, actorUserId }] : []),
          ...(linkNote
            ? [{ outcome: 'confirmed', note: linkNote, actorUserId }]
            : []),
          {
            outcome: 'confirmed',
            note: customerReturn
              ? localReturnPickup
                ? 'Return / refund auto-verified · Back from local shipping · scan on Returns · then Pending refund · COD 0'
                : turuqReturnPickup
                  ? 'Return / refund auto-verified · Ready to ship · Turuq refund pickup · COD 0'
                  : pickupReturnOrExchange
                    ? 'Return / refund auto-verified · Ready to ship · Store pickup · print Gazelle policy · then Back from pickup'
                    : 'Return / refund auto-verified · Returning to Warehouse · Bosta CRP · COD 0'
              : isPickup
                ? 'Pickup auto-verified · Ready to ship · print Gazelle policy on Fulfillment'
                : exchange
                  ? exchangeCreditAmount > 0
                    ? `Exchange auto-verified · Ready to ship · customer credit EGP ${exchangeCreditAmount} · shipping EGP ${finalShippingFee} · net COD EGP ${Math.max(0, total + finalShippingFee - exchangeCreditAmount)} · ${method === 'local_shipping' ? 'Local courier' : method === 'pickup' ? 'Store pickup' : 'Bosta EXCHANGE'}`
                    : `Exchange auto-verified · Ready to ship · upgrade EGP ${total} + shipping EGP ${finalShippingFee} · ${method === 'local_shipping' ? 'Local courier' : method === 'pickup' ? 'Store pickup · print Gazelle policy' : 'Bosta EXCHANGE'}`
                  : shipDelay
                    ? `Manual order auto-verified · Ready to ship after ${shipDelay.ymd}${delayNoteText ? ` — ${delayNoteText}` : ''}`
                    : preorder
                      ? 'Manual preorder · waiting for SKU stock · will move to Verify when restocked'
                      : 'Manual order auto-verified · Ready to ship',
            actorUserId,
          },
        ],
      }],
      { session }
    );

    if (customerReturn || preorder) {
      // Return: inbound only. Preorder: wait without holding stock until SKUs restock.
    } else {
      // Ready to ship (normal, creator, exchange, local, pickup, Bosta).
      const ledgerDocs = await reserveStockForOrder(order._id, orderItems, session);
      populatedLedger = ledgerDocs;
    }

    await recordStatusChange(
      {
        orderId: order._id,
        fromStatus: null,
        toStatus: initialStatus,
        source: 'user_action',
        actorUserId,
        note: customerReturn
          ? localReturnPickup
            ? `Return pickup from ${manualSource} (for ${priorLabel}) · Local courier · Back from local shipping · scan on Returns · COD 0`
            : turuqReturnPickup
              ? `Return pickup from ${manualSource} (for ${priorLabel}) · Turuq · Ready to ship · COD 0`
              : pickupReturnOrExchange
                ? `Return pickup from ${manualSource} (for ${priorLabel}) · Store pickup · Ready to ship · COD 0`
                : `Return pickup from ${manualSource} (for ${priorLabel}) · Returning to Warehouse · COD 0`
          : isPickup
            ? `Pickup from ${manualSource} · Ready to ship`
            : exchange
              ? exchangeCreditAmount > 0
                ? `Exchange from ${manualSource} (for ${priorLabel}) · Ready to ship · credit EGP ${exchangeCreditAmount} · shipping EGP ${finalShippingFee}${method === 'pickup' ? ' · Store pickup' : ''}`
                : `Exchange from ${manualSource} (for ${priorLabel}) · Ready to ship · upgrade EGP ${total} + shipping EGP ${finalShippingFee}${method === 'pickup' ? ' · Store pickup' : ''}`
              : preorder
                ? `Manual preorder from ${manualSource} · waiting for stock`
                : `Manual order from ${manualSource} · Ready to ship`,
      },
      session
    );

    await Customer.updateOne({ _id: customerDoc._id }, { $inc: { lifetimeOrders: 1 } }, { session });

    const populated = await Order.findById(order._id)
      .session(session)
      .populate('customerId')
      .populate('exchangeFromOrderId', 'shopifyOrderId shopifyOrderName internalStatus shippingFee')
      .populate('returnFromOrderId', 'shopifyOrderId shopifyOrderName internalStatus shippingFee')
      .populate('items.variantId', 'title color size imageUrl sku realStock onHoldStock');

    populated._ledgerDocs = populatedLedger;
    return populated;
  });

  // Always pass line variant ids — _ledgerDocs alone can be empty/missing variantId after populate.
  await afterLedgerApplied(manualOrder?._ledgerDocs, {
    variantIds: collectVariantIds(manualOrder?._ledgerDocs, manualOrder?.items),
  });
  await notifyNewOrder(manualOrder, { source: 'manual' });
  if (!manualOrder.isReturnOrder && manualOrder.internalStatus === 'verified_ready_for_shipping') {
    try {
      await notifyOrderVerified(manualOrder);
    } catch {
      /* non-blocking */
    }
  }
  // Pickup / Turuq return pickups are Ready to ship — notify stock like other ready orders.
  // Local refunds skip Fulfillment and wait on Returns.
  if (
    manualOrder.isReturnOrder
    && (
      manualOrder.shippingMethod === 'pickup'
      || manualOrder.shippingMethod === 'turuq'
    )
    && manualOrder.internalStatus === 'verified_ready_for_shipping'
  ) {
    try {
      await notifyOrderVerified(manualOrder);
    } catch {
      /* non-blocking */
    }
  }

  // Bosta refund pickups only: create CRP (type 25, COD 0) immediately.
  // Local / pickup returns skip Bosta. Local refunds start on Back from local; pickup then Back from pickup → scan.
  if (
    manualOrder.isReturnOrder
    && manualOrder.shippingMethod !== 'local_shipping'
    && manualOrder.shippingMethod !== 'pickup'
    && manualOrder.shippingMethod !== 'flextock'
    && manualOrder.shippingMethod !== 'turuq'
  ) {
    try {
      const { ensureBostaDeliveryForOrder } = await import('./fulfillment.service.js');
      await ensureBostaDeliveryForOrder(manualOrder._id, actorUserId);
    } catch (err) {
      logger.error(
        { err: err?.message || err, orderId: String(manualOrder._id) },
        'Return order created but Bosta CRP failed — print CRP from Returns to retry'
      );
    }
    const refreshed = await Order.findById(manualOrder._id)
      .populate('customerId')
      .populate('returnFromOrderId', 'shopifyOrderId shopifyOrderName internalStatus shippingFee')
      .populate('items.variantId', 'title color size imageUrl sku realStock onHoldStock');
    if (refreshed) return refreshed;
  }

  // If the SKU is already on the shelf, skip the wait and send the preorder to Verify.
  if (manualOrder.isPreorder && manualOrder.internalStatus === 'preorder') {
    await releaseOutOfStockOrdersIfRestocked(
      (manualOrder.items || []).map((i) => i.variantId?._id || i.variantId).filter(Boolean),
      {
        actorUserId,
        note: 'Auto: SKU already in stock — preorder moved to Verify',
      }
    );
    const refreshed = await Order.findById(manualOrder._id)
      .populate('customerId')
      .populate('items.variantId', 'title color size imageUrl sku realStock onHoldStock');
    if (refreshed) return refreshed;
  }

  return manualOrder;
}

/**
 * A return pickup that ends up on Bosta (e.g. created as local courier, then switched)
 * belongs in Returning to Warehouse with a CRP — same as one created as Bosta — not Fulfillment.
 */
export async function routeBostaReturnPickup(orderId, actorUserId) {
  const order = await Order.findById(orderId);
  if (
    !order
    || !order.isReturnOrder
    || order.shippingMethod !== 'bosta'
    || order.internalStatus !== 'verified_ready_for_shipping'
  ) {
    return { order, moved: false };
  }

  await transitionOrderStatus(orderId, 'returning_to_origin', {
    source: 'user_action',
    actorUserId,
    note: 'Return pickup switched to Bosta · Returning to Warehouse · Bosta CRP · COD 0',
  });

  let crpError = null;
  try {
    const { ensureBostaDeliveryForOrder } = await import('./fulfillment.service.js');
    await ensureBostaDeliveryForOrder(orderId, actorUserId);
  } catch (err) {
    crpError = err?.message || String(err);
    logger.error(
      { err: crpError, orderId: String(orderId) },
      'Return moved to Returning to Warehouse but Bosta CRP failed — print CRP from Returns to retry'
    );
  }

  const fresh = await Order.findById(orderId).populate('customerId');
  return { order: fresh, moved: true, crpError };
}

/**
 * Resolve a prior order for exchange / return by Shopify order number.
 * Always searches Shopify for the entered id (any age), then upserts into OMS.
 * Local-only fallback for manual orders (M-1000 / legacy MAN-…) or Mongo ids.
 */
export async function findOrderForExchange(query) {
  const raw = String(query || '').trim();
  if (!raw) {
    const err = new Error('Enter a Shopify order number');
    err.statusCode = 400;
    throw err;
  }

  const withHash = raw.startsWith('#') ? raw : `#${raw.replace(/^#/, '')}`;
  const digits = raw.replace(/\D/g, '');
  const isManualOrMongo = isManualOrderRef(raw) || /^[a-f\d]{24}$/i.test(raw);

  async function populateOrder(docOrId) {
    const id = docOrId?._id || docOrId;
    if (!id) return null;
    const order = await Order.findById(id)
      .populate('customerId', 'fullName phone email')
      .populate('items.variantId', 'title color size imageUrl sku sellingPrice productId')
      .lean();
    return healMissingOrderVariants(order);
  }

  // Shopify path: any numeric / #order entered → search Shopify live.
  if (!isManualOrMongo && digits) {
    try {
      const { importShopifyOrderByName } = await import('../integrations/shopify/setup.service.js');
      const imported = await importShopifyOrderByName(raw);
      const order = await populateOrder(imported);
      if (order) return order;
    } catch (err) {
      if (err.statusCode && err.statusCode !== 404 && err.statusCode !== 400) throw err;
      // Continue to local fallback below.
    }
  }

  // Local fallback (manual orders, Mongo id, or Shopify already in OMS if API failed).
  const or = [
    { shopifyOrderName: withHash },
    { shopifyOrderName: raw },
    { shopifyOrderId: raw },
  ];
  if (digits) {
    or.push({ shopifyOrderId: digits });
    or.push({ shopifyOrderName: `#${digits}` });
  }
  if (/^[a-f\d]{24}$/i.test(raw)) or.push({ _id: raw });

  const local = await Order.findOne({ $or: or })
    .sort({ placedAt: -1 })
    .populate('customerId', 'fullName phone email')
    .populate('items.variantId', 'title color size imageUrl sku sellingPrice productId')
    .lean();

  if (!local) {
    const err = new Error(
      `Order ${withHash} not found on Shopify. Check the order number and try again.`
    );
    err.statusCode = 404;
    throw err;
  }

  return healMissingOrderVariants(local);
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isValidObjectId(value) {
  return mongoose.Types.ObjectId.isValid(value) && String(new mongoose.Types.ObjectId(value)) === String(value);
}

/**
 * Resolve a variant from a line's variantId and/or SKU.
 * Heals stale order lines whose variantId was deleted after a catalog re-sync.
 */
async function resolveVariantForLine(line, session = null) {
  const rawId = line?.variantId?._id || line?.variantId;
  const idStr = rawId != null ? String(rawId) : '';
  const sku = String(line?.sku || line?.variantId?.sku || '').trim();

  let q = Variant.findById(idStr);
  if (session) q = q.session(session);
  if (isValidObjectId(idStr)) {
    const byId = await q;
    if (byId) return byId;
  }

  if (sku) {
    let bySku = Variant.findOne({ sku: new RegExp(`^${escapeRegex(sku)}$`, 'i') });
    if (session) bySku = bySku.session(session);
    const hit = await bySku;
    if (hit) return hit;
  }

  return null;
}

/**
 * After populate, replace null/missing item.variantId with the live Variant for that SKU
 * and persist the repair so future loads stay linked.
 */
async function healMissingOrderVariants(order) {
  if (!order?.items?.length) return order;
  let changed = false;
  const nextItems = [];
  for (const item of order.items) {
    const populated = item.variantId && typeof item.variantId === 'object' && item.variantId._id;
    if (populated) {
      nextItems.push(item);
      continue;
    }
    const resolved = await resolveVariantForLine(item);
    if (!resolved) {
      nextItems.push(item);
      continue;
    }
    changed = true;
    nextItems.push({
      ...item,
      variantId: {
        _id: resolved._id,
        title: resolved.title,
        color: resolved.color,
        size: resolved.size,
        imageUrl: resolved.imageUrl,
        sku: resolved.sku,
        sellingPrice: resolved.sellingPrice,
        productId: resolved.productId,
      },
      sku: item.sku || resolved.sku,
    });
  }
  if (!changed || !order._id) {
    return { ...order, items: nextItems };
  }
  await Order.updateOne(
    { _id: order._id },
    {
      $set: {
        items: nextItems.map((it) => ({
          ...it,
          variantId: it.variantId?._id || it.variantId,
        })),
      },
    }
  );
  return { ...order, items: nextItems };
}

/**
 * Shopify zone shipping for a destination city (Bosta / online).
 * Local courier fee is staff-set (default LOCAL_SHIPPING_FEE) and handled by callers.
 */
export async function suggestShippingFeeByCity(city, goodsTotal = 0) {
  const { fee } = resolveShopifyZoneShippingFee(city, goodsTotal);
  return fee;
}

/**
 * Resolve exchange / Bosta shipping: explicit fee → Shopify zone by city → prior → default.
 */
export async function resolveExchangeShippingFee({
  shippingFee,
  priorOrder,
  city,
  goodsTotal = 0,
} = {}) {
  const feeRaw = shippingFee != null ? Number(shippingFee) : null;
  if (Number.isFinite(feeRaw) && feeRaw > 0) {
    return Math.round(feeRaw * 100) / 100;
  }
  const destCity = city || priorOrder?.shippingAddress?.city;
  const zone = resolveShopifyZoneShippingFee(destCity, goodsTotal);
  if (destCity && (zone.fee === 0 || zone.fee > 0)) {
    return zone.fee;
  }
  const prior = Number(priorOrder?.shippingFee);
  if (Number.isFinite(prior) && prior > 0) {
    return Math.round(prior * 100) / 100;
  }
  return DEFAULT_BOSTA_SHIPPING_FEE;
}

function ordersPlacedFromCutoff() {
  // Cairo midnight for ORDERS_PLACED_FROM_YMD (Egypt is UTC+2 / +3 — use +03:00 bound).
  const ymd = ORDERS_PLACED_FROM_YMD;
  return new Date(`${ymd}T00:00:00+03:00`);
}

export async function getOrderStateCounts() {
  const cutoff = ordersPlacedFromCutoff();
  const pipeline = [
    { $match: { placedAt: { $gte: cutoff } } },
    { $group: { _id: '$internalStatus', count: { $sum: 1 } } },
  ];
  const rows = await Order.aggregate(pipeline);
  const counts = Object.fromEntries(ORDER_STATUSES.map((s) => [s, 0]));
  for (const row of rows) {
    counts[row._id] = row.count;
  }
  counts.total = rows.reduce((sum, r) => sum + r.count, 0);

  // Fulfillment queue excludes customer pickup (handled on the order page)
  // and orders with a future ship-after date.
  const shipReady = shipAfterNotDueFilter();
  const [fulfillmentReady, pickupReady] = await Promise.all([
    Order.countDocuments({
      placedAt: { $gte: cutoff },
      internalStatus: 'verified_ready_for_shipping',
      shippingMethod: { $ne: 'pickup' },
      $nor: [{ isReturnOrder: true, isExchangeOrder: { $ne: true } }],
      ...shipReady,
    }),
    Order.countDocuments({
      placedAt: { $gte: cutoff },
      internalStatus: 'verified_ready_for_shipping',
      shippingMethod: 'pickup',
      $nor: [{ isReturnOrder: true, isExchangeOrder: { $ne: true } }],
      ...shipReady,
    }),
  ]);
  counts.fulfillment_ready = fulfillmentReady + (counts.repaired_shoe || 0);
  counts.pickup_ready = pickupReady;

  // Delayed: verify callbacks + ready-to-ship orders waiting for ship-after date.
  const todayEnd = cairoTodayEnd();
  counts.delayed = await Order.countDocuments({
    placedAt: { $gte: cutoff },
    delayedUntil: { $exists: true, $ne: null },
    $or: [
      { internalStatus: { $in: ['pending_verification', 'no_response'] } },
      {
        internalStatus: 'verified_ready_for_shipping',
        delayedUntil: { $gt: todayEnd },
      },
    ],
  });

  // Legacy alias (Refund orders tab removed — refunds sit in return lanes with a type tag).
  counts.refund_orders = await Order.countDocuments({
    placedAt: { $gte: cutoff },
    isReturnOrder: true,
  });

  return counts;
}

export async function listOrders({
  status,
  search,
  orderSource,
  shippingMethod,
  isExchangeOrder,
  isReturnOrder,
  isOfferOrder,
  returnKind,
  placedFrom,
  placedTo,
  delayed,
  limit = 50,
  skip = 0,
  sort = { placedAt: -1 },
}) {
  const searchTerm = search != null ? String(search).trim() : '';
  // Hide pre-cutover orders from queues / lists; money KPIs still use full ranges.
  // Explicit search (order #, phone, name) must still find older orders like #43694.
  const filter = searchTerm
    ? {}
    : { placedAt: { $gte: ordersPlacedFromCutoff() } };
  if (status) {
    const statuses = typeof status === 'string' && status.includes(',')
      ? status.split(',').map((s) => s.trim())
      : status;
    filter.internalStatus = Array.isArray(statuses) ? { $in: statuses } : statuses;
  }
  if (orderSource) filter.orderSource = orderSource;
  if (shippingMethod) filter.shippingMethod = shippingMethod;
  if (isExchangeOrder === true || isExchangeOrder === 'true') filter.isExchangeOrder = true;
  if (isReturnOrder === true || isReturnOrder === 'true') filter.isReturnOrder = true;
  if (isReturnOrder === false || isReturnOrder === 'false') {
    filter.isReturnOrder = { $ne: true };
  }
  if (isOfferOrder === true || isOfferOrder === 'true') filter.isOfferOrder = true;
  if (isOfferOrder === false || isOfferOrder === 'false') filter.isOfferOrder = { $ne: true };
  // returnKind: exchange | refund | refused — same rules as frontend getReturnKind()
  if (returnKind === 'exchange') {
    filter.isExchangeOrder = true;
  } else if (returnKind === 'refund') {
    filter.$and = [
      ...(filter.$and || []),
      { isExchangeOrder: { $ne: true } },
      {
        $or: [
          { isReturnOrder: true },
          { deliveredAt: { $type: 'date' } },
        ],
      },
    ];
  } else if (returnKind === 'refused') {
    filter.$and = [
      ...(filter.$and || []),
      { isExchangeOrder: { $ne: true } },
      { isReturnOrder: { $ne: true } },
      {
        $or: [
          { deliveredAt: null },
          { deliveredAt: { $exists: false } },
        ],
      },
    ];
  }
  if (placedFrom || placedTo) {
    const range = { ...(filter.placedAt || {}) };
    if (placedFrom) {
      const from = new Date(`${String(placedFrom).slice(0, 10)}T00:00:00.000+03:00`);
      if (!Number.isNaN(from.getTime())) range.$gte = from;
    }
    if (placedTo) {
      const to = new Date(`${String(placedTo).slice(0, 10)}T23:59:59.999+03:00`);
      if (!Number.isNaN(to.getTime())) range.$lte = to;
    }
    if (range.$gte || range.$lte) {
      // Keep cutover floor if present
      if (filter.placedAt?.$gte && range.$gte) {
        range.$gte = new Date(Math.max(filter.placedAt.$gte.getTime(), range.$gte.getTime()));
      } else if (filter.placedAt?.$gte && !range.$gte) {
        range.$gte = filter.placedAt.$gte;
      }
      filter.placedAt = range;
    }
  }
  if (delayed === true || delayed === '1' || delayed === 'true') {
    filter.delayedUntil = { $exists: true, $ne: null };
    if (!status) {
      const todayEnd = cairoTodayEnd();
      filter.$and = [
        ...(filter.$and || []),
        {
          $or: [
            { internalStatus: { $in: ['pending_verification', 'no_response'] } },
            {
              internalStatus: 'verified_ready_for_shipping',
              delayedUntil: { $gt: todayEnd },
            },
          ],
        },
      ];
    }
  }
  // Ready-to-ship queue hides future ship-after dates (manual delay shipping).
  const readyOnly =
    filter.internalStatus === 'verified_ready_for_shipping'
    || (Array.isArray(filter.internalStatus?.$in)
      && filter.internalStatus.$in.length === 1
      && filter.internalStatus.$in[0] === 'verified_ready_for_shipping');
  if (readyOnly) {
    filter.$and = [...(filter.$and || []), shipAfterNotDueFilter()];
  }
  if (searchTerm) {
    const term = searchTerm;
    const regex = { $regex: escapeRegex(term), $options: 'i' };
    // Match customer name/phone/email too — UI shows customerId.fullName,
    // and pickup/manual orders often have no searchable shippingAddress.
    const matchingCustomers = await Customer.find({
      $or: [
        { fullName: regex },
        { phone: regex },
        { email: regex },
        ...phoneMatchRegexes(term).map((re) => ({ phone: { $regex: re } })),
      ],
    })
      .select('_id')
      .lean();
    const customerIds = matchingCustomers.map((c) => c._id);

    const digits = term.replace(/^#/, '').trim();
    const withHash = digits.startsWith('#') ? digits : `#${digits}`;
    const digitsRegex = digits ? { $regex: escapeRegex(digits), $options: 'i' } : null;
    const hashRegex = digits ? { $regex: escapeRegex(withHash), $options: 'i' } : null;
    const phoneRes = phoneMatchRegexes(term);

    filter.$or = [
      { shopifyOrderId: regex },
      { shopifyOrderName: regex },
      { bostaTrackingNumber: regex },
      { bostaDeliveryId: regex },
      { flextockOrderCode: regex },
      { flextockTrackingNumber: regex },
      { turuqOid: regex },
      { turuqTrackingNumber: regex },
      { 'shippingAddress.fullName': regex },
      { 'shippingAddress.phone': regex },
      { 'shippingAddress.city': regex },
      { 'items.sku': regex },
      ...phoneRes.map((re) => ({ 'shippingAddress.phone': { $regex: re } })),
      ...(customerIds.length ? [{ customerId: { $in: customerIds } }] : []),
    ];

    // Order # as shown in UI (#44004) — match with/without hash on name + id.
    if (digits && digitsRegex) {
      filter.$or.push(
        { shopifyOrderId: digitsRegex },
        { shopifyOrderName: digitsRegex },
        { shopifyOrderName: hashRegex },
        { bostaTrackingNumber: digitsRegex },
        { bostaDeliveryId: digitsRegex },
        { flextockOrderCode: digitsRegex },
        { flextockTrackingNumber: digitsRegex },
        { turuqOid: digitsRegex },
        { turuqTrackingNumber: digitsRegex },
        { 'items.sku': digitsRegex }
      );
    }
  }
  const [orders, total] = await Promise.all([
    Order.find(filter)
      .sort(sort)
      .skip(skip)
      .limit(limit)
      .populate('customerId', 'fullName phone riskFlag lifetimeCancelled')
      .populate({
        path: 'items.variantId',
        select: 'title color size sku imageUrl barcode productId',
        populate: { path: 'productId', select: 'title imageUrl' },
      })
      .populate({
        path: 'bostaReturnItems.variantId',
        select: 'title color size sku imageUrl barcode productId',
        populate: { path: 'productId', select: 'title imageUrl' },
      }),
    Order.countDocuments(filter),
  ]);
  return { orders, total };
}

export async function getOrderById(orderId) {
  const order = await Order.findById(orderId)
    .populate('customerId')
    .populate('assignedOrdersManagerId', 'name email')
    .populate('assignedStockManagerId', 'name email')
    .populate({
      path: 'items.variantId',
      select: 'title color size imageUrl sku barcode realStock onHoldStock productId',
      populate: { path: 'productId', select: 'title imageUrl' },
    })
    .populate({
      path: 'bostaReturnItems.variantId',
      select: 'title color size imageUrl sku barcode productId',
      populate: { path: 'productId', select: 'title imageUrl' },
    });

  if (!order) return null;

  // Heal bad exchange/return collect SKUs before warehouse sees the receive sheet.
  const priorIdForCollect = order.exchangeFromOrderId || order.returnFromOrderId;
  if (
    priorIdForCollect &&
    (order.isExchangeOrder || order.isReturnOrder) &&
    Array.isArray(order.bostaReturnItems) &&
    order.bostaReturnItems.length
  ) {
    const prior = await Order.findById(priorIdForCollect).select('items shopifyOrderName shopifyOrderId');
    if (prior) {
      const { items: healed, changed, fixes } = healCollectToPriorOrder(order.bostaReturnItems, prior);
      if (changed) {
        order.bostaReturnItems = healed;
        await Order.updateOne(
          { _id: order._id },
          {
            $set: { bostaReturnItems: healed },
            $push: {
              verificationLog: {
                outcome: 'confirmed',
                note: `Auto-fixed collect to original order sizes: ${fixes
                  .map((f) => `${f.from}→${f.to}`)
                  .join(', ')}`,
                createdAt: new Date(),
              },
            },
          }
        );
        await order.populate({
          path: 'bostaReturnItems.variantId',
          select: 'title color size imageUrl sku barcode productId',
          populate: { path: 'productId', select: 'title imageUrl' },
        });
      }
    }
  }

  // Ensure pending refunds always expose the amount owed to the customer.
  if (
    (order.internalStatus === 'pending_refund' || order.isReturnOrder || order.isExchangeOrder) &&
    !(Number(order.refundAmount) > 0)
  ) {
    let prior = null;
    const priorId = order.returnFromOrderId || order.exchangeFromOrderId;
    if (priorId) {
      prior = await Order.findById(priorId).select('items totalSellingPrice').lean();
    }
    const resolved = computeCustomerRefundAmount(order, prior);
    if (resolved > 0) {
      order.refundAmount = resolved;
      // Persist so list views / admin card stay correct without re-computing.
      if (order.internalStatus === 'pending_refund') {
        await Order.updateOne({ _id: order._id }, { $set: { refundAmount: resolved } });
      }
    }
  }

  return order;
}

export async function getOrderStatusHistory(orderId) {
  return OrderStatusHistory.find({ orderId }).sort({ createdAt: -1 });
}

export async function claimOrder(orderId, actorUserId, role) {
  const field = role === 'stock_manager' ? 'assignedStockManagerId' : 'assignedOrdersManagerId';
  return Order.findOneAndUpdate(
    { _id: orderId, [field]: { $in: [null, undefined] } },
    { [field]: actorUserId },
    { new: true }
  );
}

/**
 * Customer asked to delay — stay in pending_verification until callback day.
 * @param {string} delayedUntil - YYYY-MM-DD (Cairo business day)
 */
export async function delayOrder(orderId, actorUserId, { delayedUntil, note }) {
  const order = await Order.findById(orderId);
  if (!order) {
    const err = new Error('Order not found');
    err.statusCode = 404;
    throw err;
  }
  if (order.internalStatus !== 'pending_verification' && order.internalStatus !== 'no_response') {
    const err = new Error('Only pending verification / no-response orders can be delayed');
    err.statusCode = 400;
    throw err;
  }

  const { ymd, until } = parseCairoDelayDate(delayedUntil);

  order.delayedUntil = until;
  order.delayNote = typeof note === 'string' ? note.trim().slice(0, 500) : '';
  order.delayNotifiedOn = undefined;
  if (!order.assignedOrdersManagerId) order.assignedOrdersManagerId = actorUserId;
  order.verificationLog.push({
    outcome: 'no_response',
    note: `Delayed until ${ymd}${order.delayNote ? ` — ${order.delayNote}` : ''}`,
    actorUserId,
  });
  await order.save();
  return order;
}

/**
 * Daily job: notify OM for delays due today (Cairo).
 */
export async function processDelayCallbacksDue() {
  const { notifyOrderCallbackDue } = await import('./notification.service.js');
  const todayYmd = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());

  const dayStart = new Date(`${todayYmd}T00:00:00+03:00`);
  const dayEnd = new Date(`${todayYmd}T23:59:59.999+03:00`);

  const due = await Order.find({
    internalStatus: { $in: ['pending_verification', 'no_response'] },
    delayedUntil: { $gte: dayStart, $lte: dayEnd },
    $or: [{ delayNotifiedOn: { $exists: false } }, { delayNotifiedOn: null }, { delayNotifiedOn: { $ne: todayYmd } }],
  }).limit(200);

  let notified = 0;
  for (const order of due) {
    await notifyOrderCallbackDue(order);
    order.delayNotifiedOn = todayYmd;
    await order.save();
    notified += 1;
  }
  return { date: todayYmd, notified };
}

const DISCOUNT_PERCENTS = [5, 10, 15, 20, 25, 30];
const DISCOUNTABLE_STATUSES = [
  'preorder',
  'pending_verification',
  'no_response',
  'verified_ready_for_shipping',
  'out_of_stock',
];

/**
 * Apply % discount on merchandise (totalSellingPrice), never on shippingFee.
 * percent 0 clears the discount and restores merchandiseSubtotal.
 */
export async function applyOrderDiscount(orderId, actorUserId, { percent }) {
  const order = await Order.findById(orderId);
  if (!order) {
    const err = new Error('Order not found');
    err.statusCode = 404;
    throw err;
  }

  if (!DISCOUNTABLE_STATUSES.includes(order.internalStatus)) {
    const err = new Error('Discount can only be set before the order is handed to courier');
    err.statusCode = 400;
    throw err;
  }

  if (order.bostaDeliveryId || ['queued', 'creating', 'created'].includes(order.bostaShipmentStatus)) {
    const err = new Error('Cannot change discount after a Bosta shipment was created');
    err.statusCode = 400;
    throw err;
  }

  if (order.isExchangeOrder || order.isCreatorOrder || order.isReturnOrder) {
    const err = new Error('Discount is not available on exchange / creator / return orders');
    err.statusCode = 400;
    throw err;
  }

  const pct = Number(percent);
  if (!Number.isFinite(pct) || pct < 0) {
    const err = new Error('Invalid discount percent');
    err.statusCode = 400;
    throw err;
  }
  if (pct !== 0 && !DISCOUNT_PERCENTS.includes(pct)) {
    const err = new Error(`Discount must be one of: ${DISCOUNT_PERCENTS.join(', ')}% (or 0 to clear)`);
    err.statusCode = 400;
    throw err;
  }

  const base =
    order.merchandiseSubtotal != null && order.merchandiseSubtotal > 0
      ? Number(order.merchandiseSubtotal)
      : Number(order.totalSellingPrice || 0) + Number(order.discountAmount || 0);

  if (!(base > 0) && pct > 0) {
    const err = new Error('Order has no merchandise total to discount');
    err.statusCode = 400;
    throw err;
  }

  const discountAmount = pct === 0 ? 0 : Math.round((base * pct) / 100 * 100) / 100;
  const totalSellingPrice = Math.max(0, Math.round((base - discountAmount) * 100) / 100);

  order.merchandiseSubtotal = base;
  order.discountPercent = pct;
  order.discountAmount = discountAmount;
  order.totalSellingPrice = totalSellingPrice;
  await order.save();

  await OrderStatusHistory.create({
    orderId: order._id,
    fromStatus: order.internalStatus,
    toStatus: order.internalStatus,
    source: 'user_action',
    actorUserId,
    note:
      pct === 0
        ? `Cleared merchandise discount — total ${totalSellingPrice} EGP (shipping unchanged)`
        : `Applied ${pct}% discount on merchandise (−${discountAmount} EGP) — goods ${totalSellingPrice} EGP + shipping ${order.shippingFee || 0} EGP`,
  });

  return order;
}

/**
 * Apply the same verify/cancel outcome to many orders (queue bulk actions).
 * Each order is processed independently; failures are collected, not fatal for the batch.
 */
export async function bulkVerifyOrders(orderIds, actorUserId, { outcome, note, shippingMethod } = {}) {
  if (!Array.isArray(orderIds) || orderIds.length === 0) {
    const err = new Error('Select at least one order');
    err.statusCode = 400;
    throw err;
  }
  if (!['confirmed', 'no_response', 'customer_cancelled'].includes(outcome)) {
    const err = new Error('outcome must be confirmed, no_response, or customer_cancelled');
    err.statusCode = 400;
    throw err;
  }

  const uniqueIds = [...new Set(orderIds.map((id) => String(id)).filter(Boolean))];
  if (uniqueIds.length > 100) {
    const err = new Error('Maximum 100 orders per bulk action');
    err.statusCode = 400;
    throw err;
  }

  const results = { ok: [], failed: [] };
  const resolvedNote =
    (note && String(note).trim()) ||
    (outcome === 'customer_cancelled' ? 'Bulk cancel from verification queue' : undefined);

  for (const id of uniqueIds) {
    try {
      const body = { outcome };
      if (resolvedNote) body.note = resolvedNote;
      if (shippingMethod && outcome === 'confirmed') body.shippingMethod = shippingMethod;
      await verifyOrder(id, actorUserId, body);
      results.ok.push(id);
    } catch (err) {
      results.failed.push({
        id,
        message: err.message || 'Failed',
      });
    }
  }

  return results;
}

export async function confirmRefundPaid(
  orderId,
  actorUserId,
  { paid = true, amount, paymentMethod = 'instapay', reference = '', note = '' } = {}
) {
  const result = await withTransaction(async (session) => {
    const order = await Order.findById(orderId).session(session);
    if (!order) {
      const err = new Error('Order not found');
      err.statusCode = 404;
      throw err;
    }

    if (order.internalStatus !== 'pending_refund') {
      const err = new Error(
        `Order is not in pending_refund status (current status: ${order.internalStatus})`
      );
      err.statusCode = 400;
      throw err;
    }

    const actor = await User.findById(actorUserId).session(session);
    const actorName = actor?.name || 'Admin';

    if (paid) {
      order.refundPaid = true;
      order.refundPaidAt = new Date();
      order.refundPaidBy = actorUserId;
      order.refundPaymentMethod = paymentMethod;
      order.refundPaymentReference = reference ? String(reference).trim() : undefined;
      order.refundAdminNote = note ? String(note).trim() : undefined;
      if (amount != null && Number(amount) >= 0) {
        order.refundAmount = Number(amount);
      }

      const payNote = `Refund of EGP ${order.refundAmount ?? 0} confirmed paid to customer by ${actorName} via ${paymentMethod}${
        reference ? ` (Ref: ${reference})` : ''
      }${note ? ` — ${note}` : ''}`;

      await transitionOrder(
        order,
        'returned_to_stock',
        {
          source: 'user_action',
          actorUserId,
          note: payNote,
        },
        session
      );
    } else {
      order.refundPaid = false;
      order.refundAdminNote = note ? String(note).trim() : 'Admin marked refund as not paid';

      const rejectNote = `Refund marked NOT PAID by ${actorName}${note ? `: ${note}` : ''}`;

      await transitionOrder(
        order,
        'returned_to_stock',
        {
          source: 'user_action',
          actorUserId,
          note: rejectNote,
        },
        session
      );
    }

    await order.save({ session });
    return Order.findById(orderId).session(session);
  });

  return result;
}

/**
 * Pending refund payout queue — Excel for finance / ops (name, phone, note, returned, amount).
 */
export async function exportPendingRefundsExcel() {
  const ExcelJS = (await import('exceljs')).default;
  const { workbookBuffer, styleHeaderRow } = await import('../utils/excelExport.js');
  const { ORDERS_PLACED_FROM_YMD } = await import('../constants/index.js');
  const { computeCustomerRefundAmount } = await import('../utils/computeCustomerRefundAmount.js');
  const Order = (await import('../models/Order.js')).default;

  const cutoff = new Date(`${ORDERS_PLACED_FROM_YMD}T00:00:00+03:00`);
  const orders = await Order.find({
    placedAt: { $gte: cutoff },
    internalStatus: 'pending_refund',
  })
    .select(
      'shopifyOrderName shopifyOrderId manualOrderNumber isExchangeOrder isReturnOrder deliveredAt refundAmount exchangeCreditAmount totalSellingPrice returnReasonNote verificationLog bostaReturnItems items shippingAddress customerId paymentMethod'
    )
    .populate('customerId', 'fullName phone')
    .populate({
      path: 'bostaReturnItems.variantId',
      select: 'sku title color size',
      populate: { path: 'productId', select: 'title' },
    })
    .sort({ placedAt: -1 })
    .lean();

  function resolveNote(order) {
    const direct = typeof order.returnReasonNote === 'string' ? order.returnReasonNote.trim() : '';
    if (direct) return direct;
    const fromLog = (order.verificationLog || [])
      .map((entry) => String(entry?.note || '').trim())
      .filter(Boolean)
      .find((note) => /^(refund|exchange)\s+reason\s+note:/i.test(note));
    if (fromLog) {
      return fromLog.replace(/^(refund|exchange)\s+reason\s+note:\s*/i, '').trim();
    }
    return '';
  }

  function resolveName(order) {
    const customer = order.customerId && typeof order.customerId === 'object' ? order.customerId : null;
    const name =
      order.shippingAddress?.fullName ||
      customer?.fullName ||
      '';
    const trimmed = String(name || '').trim();
    if (!trimmed || /^unknown$/i.test(trimmed)) return '';
    return trimmed;
  }

  function resolvePhone(order) {
    const customer = order.customerId && typeof order.customerId === 'object' ? order.customerId : null;
    const raw =
      order.shippingAddress?.phone ||
      customer?.phone ||
      '';
    const trimmed = String(raw || '').trim();
    if (!trimmed || /^unknown$/i.test(trimmed) || /^shopify-(cust|order)-/i.test(trimmed)) {
      return '';
    }
    return trimmed;
  }

  function returnedLabel(order) {
    const lines =
      Array.isArray(order.bostaReturnItems) && order.bostaReturnItems.length
        ? order.bostaReturnItems
        : order.isReturnOrder
          ? order.items || []
          : [];
    if (!lines.length) return '';
    return lines
      .map((line) => {
        const v = line.variantId && typeof line.variantId === 'object' ? line.variantId : null;
        const title = v?.productId?.title || v?.title || line.title || line.sku || 'Item';
        const parts = [title];
        if (v?.size != null || line.size != null) parts.push(String(v?.size ?? line.size));
        if (v?.color || line.color) parts.push(String(v?.color || line.color));
        const base = parts.join(' · ');
        const qty = Number(line.quantity) || 0;
        return qty > 1 ? `${base} ×${qty}` : base;
      })
      .join('; ');
  }

  function kindLabel(order) {
    if (order.isExchangeOrder) return 'Exchange';
    if (order.isReturnOrder || order.deliveredAt) return 'Refund';
    return 'Customer refused';
  }

  function orderLabel(order) {
    return (
      order.manualOrderNumber ||
      order.shopifyOrderName ||
      (order.shopifyOrderId ? `#${order.shopifyOrderId}` : String(order._id))
    );
  }

  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Pending refunds');
  sheet.columns = [
    { header: 'Order', key: 'order', width: 14 },
    { header: 'Type', key: 'type', width: 12 },
    { header: 'Name', key: 'name', width: 22 },
    { header: 'Phone', key: 'phone', width: 16 },
    { header: 'Note', key: 'note', width: 40 },
    { header: 'Returned', key: 'returned', width: 48 },
    { header: 'Refund amount (EGP)', key: 'amount', width: 18 },
    { header: 'Payment', key: 'payment', width: 12 },
  ];
  styleHeaderRow(sheet);

  for (const order of orders) {
    sheet.addRow({
      order: orderLabel(order),
      type: kindLabel(order),
      name: resolveName(order),
      phone: resolvePhone(order),
      note: resolveNote(order) || 'No note',
      returned: returnedLabel(order),
      amount: computeCustomerRefundAmount(order) || 0,
      payment: order.paymentMethod === 'online' ? 'Online' : 'COD',
    });
  }

  const stamp = new Date().toISOString().slice(0, 10);
  const buffer = await workbookBuffer(workbook);
  return { buffer, filename: `gazelle-pending-refunds-${stamp}.xlsx`, total: orders.length };
}

export default {
  verifyOrder,
  bulkVerifyOrders,
  cancelOrder,
  markDelivered,
  unwindFalseDeliveredSale,
  partialLocalDelivery,
  returnLocalShippingToStock,
  returnFlextockToStock,
  returnTuruqToStock,
  returnPickupToStock,
  confirmReturnedToStock,
  confirmRefundPaid,
  transitionOrderStatus,
  reserveStockForOrder,
  ensureOrderStockHeld,
  manualStockAdjustment,
  stockIntake,
  stockIntakeBatch,
  setRealStockBatch,
  releaseOutOfStockOrdersIfRestocked,
  releasePreorderOrdersIfRestocked,
  scanOutOfStockOrdersForRelease,
  createManualOrder,
  routeBostaReturnPickup,
  findOrderForExchange,
  suggestShippingFeeByCity,
  resolveExchangeShippingFee,
  getOrderStateCounts,
  getOrderById,
  listOrders,
  getOrderStatusHistory,
  claimOrder,
  delayOrder,
  processDelayCallbacksDue,
  applyOrderDiscount,
  syncShopifySellableAfterLedger,
  forceSyncVariantsToShopify,
  applyShopifyAvailableToWarehouse,
  ingestShopifyAvailableIncrease,
  queueShopifyInventoryIngest,
  exportPendingRefundsExcel,
};
