/**
 * After warehouse scan, refunds and exchanges with customer credit wait on
 * Pending refund for admin payout. COD and online payment both queue here.
 */
export function shouldQueuePendingRefund(order) {
  if (!order || order.refundPaid) return false;
  if (order.isReturnOrder) return true;
  if (
    order.isExchangeOrder
    && (Number(order.exchangeCreditAmount) > 0 || Number(order.refundAmount) > 0)
  ) {
    return true;
  }
  return false;
}
