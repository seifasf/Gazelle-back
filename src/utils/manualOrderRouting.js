/**
 * Starting queue for a manual order.
 * Local refunds skip Fulfillment and wait on Back from local for warehouse scan
 * (then Pending refund after the collect is in stock).
 * Exchanges stay Ready to ship so warehouse still packs the new pair.
 */
export function resolveManualOrderCreateRouting({
  preorder = false,
  customerReturn = false,
  exchange = false,
  shippingMethod = 'bosta',
} = {}) {
  const method = shippingMethod || 'bosta';

  if (preorder) {
    return { initialStatus: 'preorder', localReturnIntent: undefined };
  }

  if (customerReturn && method === 'local_shipping') {
    return {
      initialStatus: 'back_from_local_shipping',
      localReturnIntent: 'failed',
    };
  }

  const turuqReturnPickup = customerReturn && method === 'turuq';
  const pickupReturnOrExchange = (exchange || customerReturn) && method === 'pickup';
  if (customerReturn && !turuqReturnPickup && !pickupReturnOrExchange) {
    return { initialStatus: 'returning_to_origin', localReturnIntent: undefined };
  }

  return { initialStatus: 'verified_ready_for_shipping', localReturnIntent: undefined };
}
