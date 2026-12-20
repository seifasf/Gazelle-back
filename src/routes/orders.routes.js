import { Router } from 'express';
import * as ordersController from '../controllers/orders.controller.js';
import { authenticate } from '../middleware/auth.js';
import { requireRoles, sanitizeFinancialResponse } from '../middleware/rbac.js';

const router = Router();

router.use(authenticate, sanitizeFinancialResponse);

router.get('/counts', requireRoles('admin', 'orders_manager', 'stock_manager'), ordersController.getStateCounts);
router.post('/manual', requireRoles('admin', 'orders_manager'), ordersController.createManualOrder);
router.post('/repair', requireRoles('admin', 'orders_manager'), ordersController.createRepairOrder);
router.get(
  '/exchange-lookup',
  requireRoles('admin', 'orders_manager'),
  ordersController.findExchangeOrder
);
router.get(
  '/shipping-fee-suggest',
  requireRoles('admin', 'orders_manager'),
  ordersController.suggestShippingFee
);
router.get('/', requireRoles('admin', 'orders_manager', 'stock_manager'), ordersController.listOrders);
router.get(
  '/export/pending-refunds',
  requireRoles('admin', 'orders_manager'),
  ordersController.exportPendingRefunds
);
router.post(
  '/export',
  requireRoles('admin', 'orders_manager', 'stock_manager'),
  ordersController.exportSelectedOrders
);
router.post('/bulk-verify', requireRoles('admin', 'orders_manager'), ordersController.bulkVerifyOrders);
router.get('/:id', requireRoles('admin', 'orders_manager', 'stock_manager'), ordersController.getOrder);
router.get(
  '/:id/history',
  requireRoles('admin', 'orders_manager', 'stock_manager'),
  ordersController.getStatusHistory
);
router.post('/:id/claim', requireRoles('admin', 'orders_manager', 'stock_manager'), ordersController.claimOrder);
router.post('/:id/verify', requireRoles('admin', 'orders_manager'), ordersController.verifyOrder);
router.post('/:id/delay', requireRoles('admin', 'orders_manager'), ordersController.delayOrder);
router.post('/:id/cancel', requireRoles('admin', 'orders_manager'), ordersController.cancelOrder);
router.post(
  '/:id/partial-local-delivery',
  requireRoles('admin', 'orders_manager'),
  ordersController.partialLocalDelivery
);
router.post(
  '/:id/local-return-to-stock',
  requireRoles('admin', 'orders_manager'),
  ordersController.returnLocalShippingToStock
);
router.post(
  '/:id/flextock-return-to-stock',
  requireRoles('admin', 'orders_manager'),
  ordersController.returnFlextockToStock
);
router.post(
  '/:id/turuq-return-to-stock',
  requireRoles('admin', 'orders_manager'),
  ordersController.returnTuruqToStock
);
router.post(
  '/:id/pickup-return-to-stock',
  requireRoles('admin', 'orders_manager', 'stock_manager'),
  ordersController.returnPickupToStock
);
router.post('/:id/exchange', requireRoles('admin', 'orders_manager'), ordersController.exchangeItem);
router.post('/:id/remove-item', requireRoles('admin', 'orders_manager'), ordersController.removeItem);
router.post('/:id/add-item', requireRoles('admin', 'orders_manager'), ordersController.addItem);
router.patch(
  '/:id/shipping',
  requireRoles('admin', 'orders_manager', 'stock_manager'),
  ordersController.updateShippingAddress
);
router.post('/:id/discount', requireRoles('admin', 'orders_manager'), ordersController.applyDiscount);
router.post('/:id/transition', requireRoles('admin', 'orders_manager', 'stock_manager'), ordersController.transitionStatus);
router.post(
  '/:id/confirm-return',
  requireRoles('admin', 'stock_manager'),
  ordersController.confirmReturn
);
router.post(
  '/:id/confirm-refund-paid',
  requireRoles('admin'),
  ordersController.confirmRefundPaid
);

export default router;
