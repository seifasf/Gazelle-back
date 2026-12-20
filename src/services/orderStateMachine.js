import { ORDER_STATUSES, TERMINAL_ORDER_STATUSES } from '../constants/index.js';

/**
 * Allowed order status transitions.
 * Keys are current status; values are arrays of valid next statuses.
 */
export const ORDER_TRANSITIONS = {
  // Manual preorder — wait for SKU restock, then Verify. Staff can cancel while waiting.
  preorder: ['pending_verification', 'cancelled'],
  pending_verification: ['verified_ready_for_shipping', 'no_response', 'cancelled'],
  // Customer did not answer — can retry call, confirm later, or cancel.
  no_response: ['pending_verification', 'verified_ready_for_shipping', 'cancelled'],
  // Pickup orders can be marked as delivered directly (no courier step).
  // Warehouse can park an order as out_of_stock until inventory is fixed.
  // Bosta: print AWB → awaiting_bosta_pickup; local courier → local_shipping.
  // Pickup handoff can go delivered, or collect/refund can go straight to Back from pickup.
  // Return pickup switched to Bosta → Returning to Warehouse (CRP), never Fulfillment.
  verified_ready_for_shipping: [
    'awaiting_bosta_pickup',
    'local_shipping',
    'picked_up_by_bosta',
    'delivered',
    'back_from_pickup',
    'returning_to_origin',
    'out_of_stock',
    'cancelled',
  ],
  // Repair order waiting in Fulfillment: Bosta AWB, local courier, or customer pickup.
  repaired_shoe: [
    'awaiting_bosta_pickup',
    'picked_up_by_bosta',
    'local_shipping',
    'delivered',
    'cancelled',
  ],
  // Hold for missing SKUs — edit items, cancel, or send back to Ready to ship.
  out_of_stock: ['verified_ready_for_shipping', 'cancelled'],
  // AWB created on Bosta — courier has not collected yet.
  // Warehouse can pull back to Ready / OOS / Pending if something is wrong.
  awaiting_bosta_pickup: [
    'picked_up_by_bosta',
    'in_transit',
    'delivered',
    'failed_delivery',
    'returning_to_origin',
    'back_from_flextock',
    'back_from_turuq',
    'verified_ready_for_shipping',
    'repaired_shoe',
    'out_of_stock',
    'pending_verification',
    'cancelled',
  ],
  // Local courier has the package — confirm delivery, cancel, fail→stock, or pull back to Ready / Pending.
  local_shipping: [
    'delivered',
    'cancelled',
    'pending_verification',
    'verified_ready_for_shipping',
    'repaired_shoe',
    'in_transit',
    'failed_delivery',
    'returning_to_origin',
    'back_from_local_shipping',
    'returned_to_stock',
  ],
  // Bosta webhooks / Flextock poll can skip steps (e.g. exception → RTO without a separate in_transit event).
  picked_up_by_bosta: [
    'in_transit',
    'delivered',
    'failed_delivery',
    'returning_to_origin',
    'back_from_flextock',
    'back_from_turuq',
  ],
  in_transit: [
    'delivered',
    'failed_delivery',
    'returning_to_origin',
    'back_from_flextock',
    'back_from_turuq',
  ],
  // Local / Flextock failed delivery can go straight back when the bag is physically here.
  failed_delivery: [
    'in_transit',
    'returning_to_origin',
    'delivered',
    'back_from_local_shipping',
    'back_from_flextock',
    'back_from_turuq',
    'returned_to_stock',
  ],
  // Admin confirmed the local courier brought the bag back — warehouse scans on Returns.
  back_from_local_shipping: ['returned_to_stock', 'pending_verification', 'cancelled', 'pending_refund'],
  // Customer left collect / refund items at the store — warehouse scans on Returns.
  back_from_pickup: ['returned_to_stock', 'pending_verification', 'cancelled', 'pending_refund'],
  // Admin confirmed the Flextock package is back — warehouse scans on Returns.
  back_from_flextock: ['returned_to_stock', 'pending_verification', 'cancelled', 'pending_refund'],
  // Admin confirmed the Turuq package is back — warehouse scans on Returns.
  back_from_turuq: ['returned_to_stock', 'pending_verification', 'cancelled', 'pending_refund'],
  // Warehouse can confirm receipt even if Bosta never flipped to "Back at Bosta".
  returning_to_origin: ['returned_awaiting_receipt', 'returned_to_stock', 'pending_refund'],
  returned_awaiting_receipt: ['returned_to_stock', 'pending_refund'],
  // Warehouse scanned return — awaiting admin cash refund payout to customer
  pending_refund: ['returned_to_stock', 'cancelled'],
  // Customer return / RTO after a successful delivery.
  // Also allow Bosta to correct false "delivered" (Shopify fulfill ≠ delivery).
  // Local exchange/refund: after delivery, collect bag can still enter Back from local for scan.
  // Pickup exchange/refund: after handoff, collect can enter Back from pickup for scan.
  delivered: [
    'returning_to_origin',
    'returned_awaiting_receipt',
    'back_from_local_shipping',
    'back_from_pickup',
    'back_from_flextock',
    'back_from_turuq',
    'failed_delivery',
    'in_transit',
  ],
  returned_to_stock: [],
  cancelled: [],
};

export function canTransition(fromStatus, toStatus) {
  if (!ORDER_STATUSES.includes(toStatus)) return false;
  if (TERMINAL_ORDER_STATUSES.includes(fromStatus)) return false;
  const allowed = ORDER_TRANSITIONS[fromStatus] || [];
  return allowed.includes(toStatus);
}

export function isTerminalStatus(status) {
  return TERMINAL_ORDER_STATUSES.includes(status);
}

export function assertTransition(fromStatus, toStatus) {
  if (!canTransition(fromStatus, toStatus)) {
    const err = new Error(`Invalid transition: ${fromStatus} → ${toStatus}`);
    err.statusCode = 400;
    throw err;
  }
}
