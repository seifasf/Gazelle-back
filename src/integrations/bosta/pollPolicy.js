/**
 * Low-volume Bosta polling. Gazelle still sends shipments and accepts webhooks;
 * background jobs only refresh live courier orders, and much less often.
 */

export const BOSTA_COURIER_ACTIVE_STATUSES = [
  'awaiting_bosta_pickup',
  'picked_up_by_bosta',
  'in_transit',
  'failed_delivery',
  'returning_to_origin',
  'returned_awaiting_receipt',
];

export const BOSTA_POLL = {
  statesEvery: '30 minutes',
  fallbackEvery: '2 hours',
  returnsEvery: '6 hours',
  statesLimit: 40,
  fallbackLimit: 30,
  returnsMaxPages: 8,
};

export function linkedBostaShipmentQuery() {
  return {
    $or: [
      { bostaDeliveryId: { $exists: true, $nin: [null, ''] } },
      { bostaTrackingNumber: { $exists: true, $nin: [null, ''] } },
    ],
  };
}

export function linkedBostaCourierQuery() {
  return {
    ...linkedBostaShipmentQuery(),
    internalStatus: { $in: BOSTA_COURIER_ACTIVE_STATUSES },
  };
}

export default {
  BOSTA_COURIER_ACTIVE_STATUSES,
  BOSTA_POLL,
  linkedBostaShipmentQuery,
  linkedBostaCourierQuery,
};
