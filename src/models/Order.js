import mongoose from 'mongoose';
import {
  ORDER_STATUSES,
  VERIFICATION_OUTCOMES,
  ORDER_SOURCES,
  MANUAL_ORDER_SOURCES,
  SHIPPING_METHODS,
} from '../constants/index.js';

const orderItemSchema = new mongoose.Schema(
  {
    variantId: { type: mongoose.Schema.Types.ObjectId, ref: 'Variant', required: true },
    sku: { type: String, required: true },
    quantity: { type: Number, required: true, min: 1 },
    unitSellingPrice: { type: Number, required: true, min: 0 },
    unitCogs: { type: Number, min: 0 },
    /** Snapshot at order time: B1G1-tagged product or sold below compare-at price. */
    isOnOffer: { type: Boolean, default: false },
    offerType: { type: String, enum: ['b1g1', 'sale'] },
    unitCompareAtPrice: { type: Number, min: 0 },
  },
  { _id: true }
);

const shippingAddressSchema = new mongoose.Schema(
  {
    label: String,
    line1: { type: String, required: true },
    line2: String,
    city: { type: String, required: true },
    zone: String,
    phone: String,
    fullName: String,
  },
  { _id: false }
);

const verificationLogSchema = new mongoose.Schema(
  {
    outcome: { type: String, enum: VERIFICATION_OUTCOMES, required: true },
    note: String,
    actorUserId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    createdAt: { type: Date, default: Date.now },
  },
  { _id: true }
);

const orderSchema = new mongoose.Schema(
  {
    shopifyOrderId: { type: String, required: true, unique: true, index: true },
    /** Human Shopify name e.g. "#43899" — preferred for UI; shopifyOrderId stays the Admin API id. */
    shopifyOrderName: { type: String, trim: true, index: true },
    orderSource: { type: String, enum: ORDER_SOURCES, default: 'shopify', index: true },
    manualSource: { type: String, enum: MANUAL_ORDER_SOURCES },
    customerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Customer', required: true },
    shippingAddress: {
      type: shippingAddressSchema,
      // Pickup orders do not require shipping details.
      required() {
        return this.shippingMethod !== 'pickup';
      },
    },
    /** Set when staff edit the ship-to; Shopify sync must not overwrite it after this. */
    shippingAddressLockedAt: Date,
    shippingAddressLockedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    shippingMethod: { type: String, enum: SHIPPING_METHODS, default: 'bosta', index: true },
    // "cod" means the customer pays Cash on Delivery (typically Bosta COD).
    // "online" means the customer already paid via an online provider (Paymob, etc.).
    paymentMethod: { type: String, enum: ['cod', 'online'], default: 'cod', index: true },
    // Stored for accounting + analytics; for now manual orders can leave it empty/0.
    shippingFee: { type: Number, default: 0, min: 0 },
    // Online-payment tracking (optional until Paymob webhook is connected).
    onlinePaymentStatus: { type: String, enum: ['none', 'pending', 'paid', 'failed'], default: 'none' },
    onlinePaymentProvider: String,
    onlinePaymentReference: String,
    onlinePaymentAmount: { type: Number, min: 0, default: 0 },
    onlinePaidAt: Date,
    // Bosta COD collection (best-effort; persisted when Bosta sends status webhooks).
    bostaCollectedAmount: { type: Number, min: 0, default: 0 },
    bostaCollectedAt: Date,
    internalStatus: {
      type: String,
      enum: ORDER_STATUSES,
      default: 'pending_verification',
      index: true,
    },
    bostaDeliveryId: { type: String, index: true },
    bostaTrackingNumber: String,
    bostaShipmentStatus: {
      type: String,
      enum: ['none', 'queued', 'creating', 'created', 'failed'],
      default: 'none',
    },
    bostaShipmentError: String,
    /** Flextock merchant order_code (usually Shopify name without #). */
    flextockOrderCode: { type: String, index: true },
    flextockOutboundOrderCode: String,
    flextockOrderType: { type: String, enum: ['outbound', 'return', 'exchange'] },
    flextockOrderStatus: String,
    flextockTrackingNumber: String,
    flextockTrackingUrl: String,
    flextockCourierName: String,
    flextockShipmentStatus: {
      type: String,
      enum: ['none', 'queued', 'creating', 'created', 'failed'],
      default: 'none',
    },
    flextockShipmentError: String,
    flextockSyncedAt: Date,
    /** Turuq OID returned by POST /orders/integration (and refund/exchange). */
    turuqOid: { type: String, index: true },
    turuqIntegratorId: { type: Number, index: true },
    turuqOrderType: { type: String, enum: ['outbound', 'return', 'exchange', 'refund'] },
    turuqOrderStatus: String,
    turuqTrackingNumber: String,
    turuqPaymentStatus: String,
    turuqShipmentStatus: {
      type: String,
      enum: ['none', 'queued', 'creating', 'created', 'failed'],
      default: 'none',
    },
    turuqShipmentError: String,
    turuqSyncedAt: Date,
    /** Live Bosta invoice breakdown (from calculator or delivery API). */
    bostaFeeBreakdown: {
      shippingFee: { type: Number, min: 0 },
      openPackageFee: { type: Number, min: 0 },
      nextDayTransferFee: { type: Number, min: 0 },
      vat: { type: Number, min: 0 },
      insuranceFee: { type: Number, min: 0 },
      total: { type: Number, min: 0 },
      fetchedAt: Date,
      source: { type: String, enum: ['calculator', 'delivery'] },
    },
    localShippingNote: String,
    localShippingMarkedAt: Date,
    /** Why a local-shipping bag came back: failed delivery, cancel, or exchange. */
    localReturnIntent: {
      type: String,
      enum: ['failed', 'cancel', 'exchange'],
    },
    /** Set when an order returns from out_of_stock → Ready to ship (Fulfillment “From OOS” tab). */
    returnedFromOutOfStockAt: { type: Date, index: true },
    assignedOrdersManagerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    assignedStockManagerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    totalSellingPrice: { type: Number, required: true, min: 0 },
    /** Merchandise total before % discount (shipping excluded). */
    merchandiseSubtotal: { type: Number, min: 0 },
    /** Percent off merchandise only (not shipping). */
    discountPercent: { type: Number, min: 0, max: 100, default: 0 },
    discountAmount: { type: Number, min: 0, default: 0 },
    totalCogsSnapshot: { type: Number, min: 0 },
    cancellationReason: String,
    /**
     * Structured reason captured when a customer return/refund is confirmed into warehouse.
     * Used by OMS analytics (return reason distribution). Historic data may be undefined.
     */
    returnReason: {
      type: String,
      enum: [
        'sizing_fit',
        'product_issue',
        'wrong_item',
        'changed_mind',
        'delivery_issue',
        'refused_at_door',
        'other',
      ],
      default: null,
      index: true,
    },
    returnReasonNote: { type: String, maxlength: 500 },
    /**
     * Refund tracking for COD and online returns, plus exchanges with customer credit.
     * When the package is received in warehouse, those orders move to pending_refund.
     * Admin confirms payout before the order moves to returned_to_stock.
     */
    refundAmount: { type: Number, min: 0, default: 0 },
    refundPaid: { type: Boolean, default: false, index: true },
    refundPaidAt: Date,
    refundPaidBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    refundPaymentMethod: {
      type: String,
      enum: ['instapay', 'vodafone_cash', 'bank_transfer', 'cash', 'other'],
    },
    refundPaymentReference: String,
    refundAdminNote: { type: String, maxlength: 500 },
    isCreatorOrder: { type: Boolean, default: false },
    /** At least one line was on offer when the order was placed (see items.isOnOffer). */
    isOfferOrder: { type: Boolean, default: false, index: true },
    /** Manual exchange shipment against a previous order — Bosta type EXCHANGE. */
    isExchangeOrder: { type: Boolean, default: false, index: true },
    exchangeFromOrderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', index: true },
    /**
     * When exchanging to a cheaper item: cash credit to the customer (old − new).
     * Net Bosta COD = totalSellingPrice + shippingFee − exchangeCreditAmount (floored at 0).
     */
    exchangeCreditAmount: { type: Number, min: 0, default: 0 },
    /**
     * Manual customer-return pickup (refund/return) — Bosta CRP or local courier, COD always 0.
     * Courier picks items up; no cash to the customer.
     */
    isReturnOrder: { type: Boolean, default: false, index: true },
    /**
     * Brand repair service: customer's shoe repaired in-house, then picked up or shipped.
     * No catalog items / stock moves; totalSellingPrice is the all-in amount to collect.
     * Excluded from sales reports (see ReportOrder).
     */
    isRepairOrder: { type: Boolean, default: false, index: true },
    /** Manual preorder — waits in Preorder until every SKU is restocked, then Verify. */
    isPreorder: { type: Boolean, default: false, index: true },
    repairItemName: { type: String, trim: true, maxlength: 200 },
    repairNote: { type: String, trim: true, maxlength: 500 },
    returnFromOrderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', index: true },
    /**
     * Exception: warehouse must not +real stock on collect (factory-broken / unsellable).
     * Copied onto a later exchange created from this order.
     */
    skipCollectRestock: { type: Boolean, default: false },
    /**
     * Items Bosta must collect from the customer (exchange pickup side or full return).
     * Outbound `items` stay what we ship (exchange) or mirror pickup lines (return).
     */
    bostaReturnItems: [
      {
        variantId: { type: mongoose.Schema.Types.ObjectId, ref: 'Variant' },
        sku: String,
        quantity: { type: Number, min: 1 },
        title: String,
        color: String,
        size: String,
        /** Original selling price of the piece being returned (used for refund payout). */
        unitSellingPrice: { type: Number, min: 0 },
      },
    ],
    items: {
      type: [orderItemSchema],
      required() {
        return !this.isRepairOrder;
      },
      validate: [
        function hasItems(v) {
          return this.isRepairOrder || v.length > 0;
        },
        'Order must have items',
      ],
    },
    verificationLog: [verificationLogSchema],
    placedAt: { type: Date, required: true },
    verifiedAt: Date,
    deliveredAt: Date,
    closedAt: Date,
    lastStatusUpdateAt: { type: Date, default: Date.now },
    /** Last time a Bosta poll read this order (rotates polling so no order is starved). */
    bostaLastPolledAt: Date,
    /** Customer asked to delay — call again on this Cairo calendar day. */
    delayedUntil: { type: Date, index: true },
    delayNote: { type: String, maxlength: 500 },
    /** Idempotency: YYYY-MM-DD already notified for delayedUntil. */
    delayNotifiedOn: String,
  },
  { timestamps: true }
);

orderSchema.index({ internalStatus: 1, placedAt: 1 });
orderSchema.index({ internalStatus: 1, bostaLastPolledAt: 1 });
orderSchema.index({ shippingMethod: 1, flextockOrderCode: 1, flextockSyncedAt: 1 });
orderSchema.index({ shippingMethod: 1, turuqOid: 1, turuqSyncedAt: 1 });
orderSchema.index({ 'items.variantId': 1, internalStatus: 1 });
orderSchema.index({ placedAt: 1 });
orderSchema.index({ deliveredAt: 1, internalStatus: 1 });
orderSchema.index({ bostaCollectedAt: 1 });
orderSchema.index({ paymentMethod: 1, onlinePaidAt: 1 });
orderSchema.index({ onlinePaymentStatus: 1, onlinePaidAt: 1 });

export { orderSchema };
export default mongoose.model('Order', orderSchema);
