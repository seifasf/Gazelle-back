/**
 * Turuq order statuses from the Open API list-orders docs.
 */

export const TURUQ_INTERNAL = {
  awaiting: 'awaiting_bosta_pickup',
  picked: 'picked_up_by_bosta',
  transit: 'in_transit',
  delivered: 'delivered',
  failed: 'failed_delivery',
  returning: 'returning_to_origin',
  /** Physically back / cancelled at Turuq — warehouse scans on Returns. */
  returned: 'back_from_turuq',
};

const MAP = {
  pending: TURUQ_INTERNAL.awaiting,
  processing: TURUQ_INTERNAL.awaiting,
  packed: TURUQ_INTERNAL.awaiting,
  outofstock: TURUQ_INTERNAL.awaiting,
  invalidaddress: TURUQ_INTERNAL.failed,
  pickedup: TURUQ_INTERNAL.picked,
  outfordelivery: TURUQ_INTERNAL.transit,
  postponed: TURUQ_INTERNAL.transit,
  unreachable: TURUQ_INTERNAL.failed,
  delivered: TURUQ_INTERNAL.delivered,
  collected: TURUQ_INTERNAL.delivered,
  returned: TURUQ_INTERNAL.returned,
  cancelled: TURUQ_INTERNAL.returned,
  canceled: TURUQ_INTERNAL.returned,
  rtw: TURUQ_INTERNAL.returning,
  qc: TURUQ_INTERNAL.returning,
};

export function normalizeTuruqStatus(raw) {
  return String(raw || '')
    .trim()
    .replace(/[\s_-]+/g, '')
    .toLowerCase();
}

export function mapTuruqStatusToInternal(raw) {
  const key = normalizeTuruqStatus(raw);
  return MAP[key] || null;
}

export default { TURUQ_INTERNAL, normalizeTuruqStatus, mapTuruqStatusToInternal };
