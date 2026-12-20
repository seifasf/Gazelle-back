import { processShopifyWebhookJob, retryFailedShopifyOrderCreates } from '../webhooks/shopify.handlers.js';
import {
  processBostaStatusUpdate,
  loadLiveBostaUpdate,
  pollStuckOrders,
} from '../integrations/bosta/tracking.service.js';
import { syncBostaReturns } from '../integrations/bosta/returns.service.js';
import { syncOrderStatesFromBosta } from '../integrations/bosta/orderStates.service.js';
import { isBostaConfigured } from '../integrations/bosta/client.js';
import {
  BOSTA_POLL,
  linkedBostaCourierQuery,
} from '../integrations/bosta/pollPolicy.js';
import { syncCatalog } from '../integrations/shopify/sync.service.js';
import { importShopifyOrdersSince } from '../integrations/shopify/setup.service.js';
import InventoryLedger from '../models/InventoryLedger.js';
import Order from '../models/Order.js';
import Settings from '../models/Settings.js';
import WebhookReceipt from '../models/WebhookReceipt.js';
import { enqueueReceiptJob } from '../utils/idempotency.js';
import { JOB_NAMES } from '../constants/index.js';
import { checkRestockNeeded, checkSlowMovers } from '../services/adminJobs.service.js';
import logger from '../utils/logger.js';

export function registerJobs(agenda) {
  agenda.define(JOB_NAMES.PROCESS_SHOPIFY_WEBHOOK, async (job) => {
    const { receiptId, topic } = job.attrs.data;
    await processShopifyWebhookJob({ receiptId, topic });
  });

  agenda.define(JOB_NAMES.PROCESS_BOSTA_WEBHOOK, async (job) => {
    const { receiptId } = job.attrs.data;
    const receipt = await WebhookReceipt.findById(receiptId);
    if (!receipt || receipt.processedAt) return;

    const { normalizeBostaWebhookPayload } = await import('../integrations/bosta/webhookPayload.js');
    const { payload, deliveryId } = normalizeBostaWebhookPayload(receipt.payload);

    try {
      const live = await loadLiveBostaUpdate({ deliveryId, payload });
      const updated = live
        ? await processBostaStatusUpdate({
          deliveryId: live.deliveryId,
          state: live.state,
          payload: live.payload,
          note: 'Bosta webhook (confirmed with Bosta)',
        })
        : null;
      receipt.processedAt = new Date();
      if (!updated) {
        receipt.error = 'no_matching_order';
      } else if (receipt.error) {
        receipt.error = undefined;
      }
      await receipt.save();
    } catch (error) {
      receipt.error = error.message;
      await receipt.save();
      throw error;
    }
  });

  agenda.define(JOB_NAMES.SHOPIFY_OUTBOUND_INVENTORY, async (job) => {
    const { variantId, ledgerId } = job.attrs.data || {};
    const { enableShopifyInventorySync } = await import(
      '../integrations/shopify/writePolicy.js'
    );
    try {
      await enableShopifyInventorySync();
    } catch (err) {
      if (ledgerId) {
        await InventoryLedger.updateOne(
          { _id: ledgerId, shopifySyncStatus: 'pending' },
          { $set: { shopifySyncStatus: 'skipped_policy', shopifySyncError: err.message } }
        );
      }
      return;
    }

    const { syncVariantAvailableToShopify } = await import(
      '../integrations/shopify/pushWarehouseStock.service.js'
    );

    let id = variantId;
    if (!id && ledgerId) {
      const ledger = await InventoryLedger.findById(ledgerId);
      if (!ledger) return;
      id = String(ledger.variantId);
    }
    if (!id) return;

    try {
      await syncVariantAvailableToShopify(id);
      if (ledgerId) {
        await InventoryLedger.updateOne(
          { _id: ledgerId },
          { $set: { shopifySyncStatus: 'synced', shopifySyncError: null } }
        );
      }
    } catch (error) {
      if (ledgerId) {
        await InventoryLedger.updateOne(
          { _id: ledgerId },
          { $set: { shopifySyncStatus: 'failed', shopifySyncError: error.message } }
        );
      }
      throw error;
    }
  });

  agenda.define(JOB_NAMES.SHOPIFY_INBOUND_INVENTORY, async (job) => {
    const { variantId, shopifyAvailable, eventAt, recheck } = job.attrs.data || {};
    if (!variantId || shopifyAvailable == null) return;
    const { applyShopifyAvailableToWarehouse, SHOPIFY_INBOUND_DECREASE_RECHECK_MS } = await import(
      '../services/order.service.js'
    );
    const result = await applyShopifyAvailableToWarehouse(variantId, shopifyAvailable, {
      eventAt,
      allowDefer: !recheck,
    });
    if (result?.deferDecrease) {
      // Reschedule this same job: Agenda saves the running job's attrs when the handler returns.
      job.attrs.data = { ...job.attrs.data, recheck: true };
      job.schedule(new Date(Date.now() + SHOPIFY_INBOUND_DECREASE_RECHECK_MS));
    }
  });

  agenda.define(JOB_NAMES.SHOPIFY_CATALOG_SYNC, async () => {
    await syncCatalog();
  });

  agenda.define(JOB_NAMES.BOSTA_CREATE_SHIPMENT, async (job) => {
    const { orderId, actorUserId } = job.attrs.data;
    const fulfillmentService = await import('../services/fulfillment.service.js');
    return fulfillmentService.createBostaShipmentForOrder(orderId, actorUserId);
  });

  agenda.define(JOB_NAMES.BOSTA_POLLING_FALLBACK, async () => {
    if (!isBostaConfigured()) return { skipped: true, reason: 'not_configured' };
    const openCourier = await Order.countDocuments(linkedBostaCourierQuery());
    if (!openCourier) return { skipped: true, reason: 'no_open_bosta_shipments' };
    const settings = await Settings.findOne({ key: 'global' });
    // Default 2h — webhooks often miss when APP_URL is wrong; poll keeps states live.
    const hours = settings?.bostaPollingThresholdHours || 2;
    return pollStuckOrders(hours, { limit: BOSTA_POLL.fallbackLimit });
  });

  agenda.define(JOB_NAMES.BOSTA_ORDER_STATES_SYNC, async () => {
    if (!isBostaConfigured()) return { skipped: true, reason: 'not_configured' };
    const openCourier = await Order.countDocuments(linkedBostaCourierQuery());
    if (!openCourier) return { skipped: true, reason: 'no_open_bosta_shipments' };
    const result = await syncOrderStatesFromBosta({
      limit: BOSTA_POLL.statesLimit,
      prioritizeCourier: true,
      courierActiveOnly: true,
    });
    logger.info(result, 'Scheduled Bosta order-states sync finished');
    return result;
  });

  agenda.define(JOB_NAMES.BOSTA_RETURNS_SYNC, async () => {
    if (!isBostaConfigured()) return { skipped: true, reason: 'not_configured' };
    const result = await syncBostaReturns({ maxPages: BOSTA_POLL.returnsMaxPages });
    logger.info(result, 'Scheduled Bosta returns sync finished');
    return result;
  });

  agenda.define(JOB_NAMES.FLEXTOCK_ORDER_STATES_SYNC, async () => {
    const { isFlextockConfigured } = await import('../integrations/flextock/client.js');
    if (!(await isFlextockConfigured())) return { skipped: true, reason: 'not_configured' };
    const { syncFlextockOrderStates } = await import('../integrations/flextock/sync.service.js');
    const result = await syncFlextockOrderStates({ limit: 80 });
    logger.info(result, 'Scheduled Flextock order-states sync finished');
    return result;
  });

  agenda.define(JOB_NAMES.TURUQ_ORDER_STATES_SYNC, async () => {
    const { isTuruqConfigured } = await import('../integrations/turuq/client.js');
    if (!(await isTuruqConfigured())) return { skipped: true, reason: 'not_configured' };
    const { syncTuruqOrderStates } = await import('../integrations/turuq/sync.service.js');
    const result = await syncTuruqOrderStates({ limit: 80 });
    logger.info(result, 'Scheduled Turuq order-states sync finished');
    return result;
  });

  agenda.define(JOB_NAMES.CHECK_RESTOCK_NEEDED, async () => checkRestockNeeded());
  agenda.define(JOB_NAMES.CHECK_SLOW_MOVERS, async () => checkSlowMovers());

  agenda.define(JOB_NAMES.SHOPIFY_ORDERS_SYNC, async () => {
    const retry = await retryFailedShopifyOrderCreates().catch((err) => {
      logger.warn({ err: err?.message || err }, 'Failed Shopify order retry skipped');
      return null;
    });
    const since = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
    const result = await importShopifyOrdersSince({ since, dateField: 'updated_at' });
    logger.info({ ...result, retry }, 'Scheduled Shopify orders sync finished');
    return result;
  });

  agenda.define(JOB_NAMES.ORDER_DELAY_CALLBACKS, async () => {
    const orderService = await import('../services/order.service.js');
    const result = await orderService.processDelayCallbacksDue();
    logger.info(result, 'Order delay callbacks processed');
    return result;
  });

  agenda.define(JOB_NAMES.RELEASE_OUT_OF_STOCK, async () => {
    const orderService = await import('../services/order.service.js');
    const result = await orderService.scanOutOfStockOrdersForRelease();
    if (result?.released?.length || result?.preorders?.released?.length) {
      logger.info(result, 'Scheduled OOS / preorder auto-release finished');
    }
    return result;
  });

  agenda.define(JOB_NAMES.STOCK_INTEGRITY, async () => {
    const { repairStockIntegrity } = await import('../services/inventory.service.js');
    const orderService = await import('../services/order.service.js');
    const repair = await repairStockIntegrity();
    if (repair.holdsReconciled || repair.orphanHoldsReleased) {
      logger.info(repair, 'Scheduled stock integrity repair finished');
    }
    if (repair.variantIds?.length) {
      await orderService.forceSyncVariantsToShopify(repair.variantIds, { strict: false });
    }
    const oos = await orderService.scanOutOfStockOrdersForRelease();
    return { repair, oos };
  });

  agenda.define(JOB_NAMES.REPLAY_WEBHOOKS, async () => replayUnprocessedWebhooks());

  logger.info('Agenda jobs registered');
}

const REPLAY_MAX = 5;

/**
 * Receipts stored but never processed (job failed, server restarted mid-job, Paymob
 * processing threw). Shopify order topics are retried by the orders sync instead, and an
 * old inventory level must never be replayed over newer warehouse stock.
 */
export async function replayUnprocessedWebhooks({ limit = 50 } = {}) {
  const now = Date.now();
  const receipts = await WebhookReceipt.find({
    $or: [{ processedAt: { $exists: false } }, { processedAt: null }],
    createdAt: { $lt: new Date(now - 5 * 60 * 1000), $gt: new Date(now - 3 * 24 * 60 * 60 * 1000) },
    replayCount: { $not: { $gte: REPLAY_MAX } },
    $nor: [
      {
        source: 'shopify',
        topic: { $in: ['orders/create', 'orders/updated', 'inventory_levels/update'] },
      },
    ],
  })
    .sort({ createdAt: 1 })
    .limit(limit);

  let replayed = 0;
  for (const receipt of receipts) {
    await WebhookReceipt.updateOne({ _id: receipt._id }, { $inc: { replayCount: 1 } });
    try {
      if (receipt.source === 'paymob') {
        const { processPaymobReceipt } = await import(
          '../integrations/paymob/webhookReceipt.service.js'
        );
        await processPaymobReceipt(receipt);
      } else {
        await enqueueReceiptJob(receipt);
      }
      replayed += 1;
    } catch (err) {
      logger.warn({ err: err?.message || err, receiptId: String(receipt._id) }, 'Webhook replay failed');
    }
  }
  if (replayed) logger.info({ replayed, scanned: receipts.length }, 'Replayed unprocessed webhooks');
  return { replayed, scanned: receipts.length };
}

const RECURRING_JOBS = [
  ['1 hour', JOB_NAMES.SHOPIFY_CATALOG_SYNC],
  ['5 minutes', JOB_NAMES.SHOPIFY_ORDERS_SYNC],
  // Live Bosta courier orders only — webhooks still apply immediately.
  [BOSTA_POLL.statesEvery, JOB_NAMES.BOSTA_ORDER_STATES_SYNC],
  [BOSTA_POLL.fallbackEvery, JOB_NAMES.BOSTA_POLLING_FALLBACK],
  [BOSTA_POLL.returnsEvery, JOB_NAMES.BOSTA_RETURNS_SYNC],
  // Flextock has no webhook in the External APIs guide — poll open flextock orders.
  ['5 minutes', JOB_NAMES.FLEXTOCK_ORDER_STATES_SYNC],
  // Turuq Open API has no webhook yet — poll open Turuq orders.
  ['5 minutes', JOB_NAMES.TURUQ_ORDER_STATES_SYNC],
  ['24 hours', JOB_NAMES.CHECK_RESTOCK_NEEDED],
  ['24 hours', JOB_NAMES.CHECK_SLOW_MOVERS],
  // ~08:00 Cairo daily (cron uses server local; also safe to run every day morning window)
  ['0 5 * * *', JOB_NAMES.ORDER_DELAY_CALLBACKS],
  // Catch OOS orders as soon as warehouse stock covers them (returns / intake / count).
  ['5 minutes', JOB_NAMES.RELEASE_OUT_OF_STOCK],
  // Keep hold field ↔ ledger ↔ terminal orders aligned (stock puzzle).
  ['15 minutes', JOB_NAMES.STOCK_INTEGRITY],
  ['10 minutes', JOB_NAMES.REPLAY_WEBHOOKS],
];

export async function scheduleRecurringJobs(agenda) {
  const names = RECURRING_JOBS.map(([, name]) => name);
  // Drop previous repeating rows so a restart cannot stack extra Bosta pollers,
  // and so the slower Bosta intervals replace the old 3 / 15 / 30 minute jobs.
  await agenda.cancel({
    name: { $in: names },
    repeatInterval: { $exists: true, $nin: [null, ''] },
  });

  for (const [interval, name] of RECURRING_JOBS) {
    const skipImmediate = String(name).startsWith('bosta-');
    await agenda.every(interval, name, {}, skipImmediate ? { skipImmediate: true } : undefined);
  }
  logger.info('Agenda recurring jobs scheduled');
}

export default { registerJobs };
