import Settings from '../models/Settings.js';
import WebhookReceipt from '../models/WebhookReceipt.js';
import Order from '../models/Order.js';
import { getShopifyStatus } from '../integrations/shopify/setup.service.js';
import { isBostaConfigured } from '../integrations/bosta/client.js';
import { isFlextockConfigured } from '../integrations/flextock/client.js';
import { isTuruqConfigured } from '../integrations/turuq/client.js';
import { bostaWebhookUrl } from '../integrations/bosta/webhookPayload.js';
import { config } from '../config/index.js';
import { ORDERS_PLACED_FROM_YMD } from '../constants/index.js';
import { maskSecret } from '../integrations/shopify/credentials.js';

function ordersCutoff() {
  return new Date(`${ORDERS_PLACED_FROM_YMD}T00:00:00+03:00`);
}

export async function getIntegrationHealth() {
  const settings = await Settings.findOne({ key: 'global' });
  const shopify = await getShopifyStatus();
  const since = ordersCutoff();

  const [
    shopifyWebhookLast,
    bostaWebhookLast,
    bostaWebhookFailed,
    paymobWebhookLast,
    failedShipments,
    failedFlextockShipments,
    failedTuruqShipments,
    pendingVerify,
    noResponse,
    readyToShip,
    inTransit,
  ] = await Promise.all([
    WebhookReceipt.findOne({ source: 'shopify' }).sort({ createdAt: -1 }).select('createdAt topic'),
    WebhookReceipt.findOne({ source: 'bosta' }).sort({ createdAt: -1 }).select('createdAt processedAt error'),
    WebhookReceipt.countDocuments({ source: 'bosta', error: { $exists: true, $ne: null } }),
    WebhookReceipt.findOne({ source: 'paymob' }).sort({ createdAt: -1 }).select('createdAt'),
    Order.countDocuments({ bostaShipmentStatus: 'failed', placedAt: { $gte: since } }),
    Order.countDocuments({ flextockShipmentStatus: 'failed', placedAt: { $gte: since } }),
    Order.countDocuments({ turuqShipmentStatus: 'failed', placedAt: { $gte: since } }),
    Order.countDocuments({ internalStatus: 'pending_verification', placedAt: { $gte: since } }),
    Order.countDocuments({ internalStatus: 'no_response', placedAt: { $gte: since } }),
    Order.countDocuments({ internalStatus: 'verified_ready_for_shipping', placedAt: { $gte: since } }),
    Order.countDocuments({
      internalStatus: { $in: ['picked_up_by_bosta', 'in_transit'] },
      placedAt: { $gte: since },
    }),
  ]);

  return {
    shopify: {
      ...shopify,
      writePolicy: settings?.shopifyWritePolicy || 'oms_only',
      lastWebhookAt: shopifyWebhookLast?.createdAt || settings?.shopifyLastWebhookAt,
      lastWebhookTopic: shopifyWebhookLast?.topic,
    },
    bosta: {
      configured: isBostaConfigured(),
      healthy: settings?.bostaConnectionHealthy ?? false,
      citiesCount: settings?.bostaCities?.length ?? 0,
      lastSyncAt: settings?.bostaLastSyncAt,
      lastWebhookAt: bostaWebhookLast?.createdAt || settings?.bostaLastWebhookAt,
      lastWebhookProcessedAt: bostaWebhookLast?.processedAt || null,
      lastWebhookError: bostaWebhookLast?.error || null,
      webhookFailures: bostaWebhookFailed,
      webhookUrl: bostaWebhookUrl(config.APP_URL),
      pollingThresholdHours: settings?.bostaPollingThresholdHours ?? 2,
    },
    flextock: {
      configured: await isFlextockConfigured(),
      healthy: settings?.flextockConnectionHealthy ?? false,
      lastSyncAt: settings?.flextockLastSyncAt || null,
      lastError: settings?.flextockLastError || null,
      failedShipments: failedFlextockShipments,
      usernameMasked: settings?.flextockUsername
        ? `${String(settings.flextockUsername).slice(0, 2)}••••`
        : null,
    },
    turuq: {
      configured: await isTuruqConfigured(),
      healthy: settings?.turuqConnectionHealthy ?? false,
      lastSyncAt: settings?.turuqLastSyncAt || null,
      lastError: settings?.turuqLastError || null,
      failedShipments: failedTuruqShipments,
      keyMasked: settings?.turuqApiKey ? maskSecret(settings.turuqApiKey) : null,
    },
    paymob: {
      configured: Boolean(config.PAYMOB_HMAC_SECRET || config.PAYMOB_API_KEY),
      apiConfigured: Boolean(config.PAYMOB_API_KEY),
      hmacConfigured: Boolean(config.PAYMOB_HMAC_SECRET),
      healthy: Boolean(paymobWebhookLast?.createdAt),
      lastWebhookAt: paymobWebhookLast?.createdAt || null,
      webhookUrl: `${String(config.APP_URL || '').replace(/\/$/, '')}/webhooks/paymob`,
    },
    queues: {
      pendingVerification: pendingVerify,
      noResponse,
      readyToShip,
      inTransit,
      failedShipments,
      failedFlextockShipments,
      failedTuruqShipments,
    },
  };
}

export default { getIntegrationHealth };
