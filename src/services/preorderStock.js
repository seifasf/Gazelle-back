/**
 * Parked queues (preorder / out of stock) do not compete with each other for shelf stock.
 * Available units = warehouse real − competing pipeline holds.
 */
export const SOFT_QUEUE_STATUSES = new Set([
  'preorder',
  'out_of_stock',
  'cancelled',
  'returned_to_stock',
]);

export function availableForParkedOrder(realStock, competingHold) {
  return (Number(realStock) || 0) - Math.max(0, Number(competingHold) || 0);
}

export function parkedLinesCoveredByStock(lines, stockById, competingHoldByVariant) {
  for (const item of lines || []) {
    const need = Number(item.quantity) || 0;
    const key = String(item.variantId?._id || item.variantId || '');
    const stock = stockById.get(key);
    if (!stock || need < 1) return false;
    const competing = competingHoldByVariant.get(key) || 0;
    if (availableForParkedOrder(stock.real, competing) < need) return false;
  }
  return Boolean(lines?.length);
}
