import { Router } from 'express';
import { MomoController } from '@controllers/momo.controller';

const router = Router();

/**
 * MTN MoMo callback routes (unauthenticated — MTN pushes here).
 * Always returns 200 to prevent MTN retry storms.
 * @route PUT /api/momo/callback
 * @route POST /api/momo/callback
 */
router.put('/callback', MomoController.callback);
router.post('/callback', MomoController.callback);

// Retain Carrot's existing MTN API-user callback host. YeboPay treats this
// unsigned body as a hint and asks MTN for the authoritative status itself.
router.post('/disbursements/callback', MomoController.disbursementCallback);
router.put('/disbursements/callback', MomoController.disbursementCallback);

export default router;
