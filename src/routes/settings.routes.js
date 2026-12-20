import { Router } from 'express';
import * as settingsController from '../controllers/settings.controller.js';
import { authenticate } from '../middleware/auth.js';
import { adminOnly } from '../middleware/rbac.js';

const router = Router();

router.use(authenticate, adminOnly);

router.get('/', settingsController.getSettings);
router.patch('/', settingsController.updateSettings);
router.post('/bosta-mappings', settingsController.upsertBostaMapping);
router.post('/shopify/sync', settingsController.forceShopifySync);
router.post('/bosta/sync-states', settingsController.forceBostaStatesSync);
router.post('/flextock/sync-states', settingsController.forceFlextockStatesSync);
router.post('/flextock/test', settingsController.testFlextockAuth);
router.post('/turuq/sync-states', settingsController.forceTuruqStatesSync);
router.post('/turuq/test', settingsController.testTuruqAuth);

export default router;
