import { Router } from 'express';
import { ResellerController } from '@controllers/reseller.controller';
import { ResellerOperatorAdminController } from '@controllers/resellerOperatorAdmin.controller';
import { ResellerHubAdminController } from '@controllers/resellerHubAdmin.controller';
import { ResellerReportController } from '@controllers/resellerReport.controller';
import { ResellerPayoutController } from '@controllers/resellerPayout.controller';
import { authenticateReseller, requireResellerPermission } from '@middleware/resellerAuth.middleware';
import { ResellerPermission } from '@interfaces/resellerPermission.interface';

const router = Router();

/**
 * Authentication — public (no auth required)
 */
router.post('/auth/login', ResellerController.login);
// Owner email+password login (allocation-portal partners like DeltaPay).
router.post('/auth/owner-login', ResellerController.ownerLogin);

/**
 * All routes below require a valid reseller JWT.
 */
router.use(authenticateReseller);

/**
 * Allocation — this reseller's pre-bought blocks (sold / remaining / collected).
 * Any authenticated reseller may read their own; strictly scoped by resellerId.
 */
router.get('/allocation/me', ResellerController.getMyAllocation);

/**
 * Events
 */
router.get(
  '/events',
  requireResellerPermission(ResellerPermission.VIEW_EVENTS),
  ResellerController.getEvents
);

router.get(
  '/events/:id/tickets',
  requireResellerPermission(ResellerPermission.VIEW_EVENTS),
  ResellerController.getEventTickets
);

/**
 * Payment Methods
 */
router.get('/payment-methods', ResellerController.getPaymentMethods);

/**
 * Sales
 */
router.post('/sales/quote',
  requireResellerPermission(ResellerPermission.SELL_TICKETS),
  ResellerController.quoteSale);

router.post(
  '/sales',
  requireResellerPermission(ResellerPermission.SELL_TICKETS),
  ResellerController.createSale
);

router.get('/sales/coupon/pending',
  requireResellerPermission(ResellerPermission.SELL_TICKETS), ResellerController.getPendingCouponSale);
router.get('/sales/:saleId/coupon',
  requireResellerPermission(ResellerPermission.SELL_TICKETS), ResellerController.getPendingCouponSale);
router.post('/sales/:saleId/coupon/acknowledge',
  requireResellerPermission(ResellerPermission.SELL_TICKETS), ResellerController.settleCouponSale);
router.post('/sales/:saleId/coupon/confirm',
  requireResellerPermission(ResellerPermission.SELL_TICKETS), ResellerController.settleCouponSale);
router.post('/sales/:saleId/coupon/cancel',
  requireResellerPermission(ResellerPermission.SELL_TICKETS), ResellerController.settleCouponSale);

router.post(
  '/sales/:referenceId/finalize',
  requireResellerPermission(ResellerPermission.SELL_TICKETS),
  ResellerController.finalizeSale
);

router.post(
  '/sales/:saleId/send-sms',
  requireResellerPermission(ResellerPermission.SELL_TICKETS),
  ResellerController.sendSaleSms
);

router.get(
  '/sales',
  requireResellerPermission(ResellerPermission.VIEW_OWN_SALES),
  ResellerController.getSales
);

/**
 * Manager/admin reporting
 */
router.get(
  '/manager/sales',
  requireResellerPermission(ResellerPermission.VIEW_HUB_SALES),
  ResellerReportController.listSales
);
router.get(
  '/reports/summary',
  requireResellerPermission(ResellerPermission.VIEW_REPORTS),
  ResellerReportController.summary
);

/**
 * Hubs (VIEW_HUB_SALES)
 */
router.get('/hubs',
  requireResellerPermission(ResellerPermission.VIEW_HUB_SALES),
  ResellerHubAdminController.list);
router.get('/hubs/:hubId',
  requireResellerPermission(ResellerPermission.VIEW_HUB_SALES),
  ResellerHubAdminController.get);
router.get('/hubs/:hubId/analytics',
  requireResellerPermission(ResellerPermission.VIEW_HUB_SALES),
  ResellerHubAdminController.analytics);

/**
 * Operator management (MANAGE_OPERATORS)
 */
router.get('/operators',
  requireResellerPermission(ResellerPermission.MANAGE_OPERATORS),
  ResellerOperatorAdminController.list);
router.post('/operators',
  requireResellerPermission(ResellerPermission.MANAGE_OPERATORS),
  ResellerOperatorAdminController.create);
router.post('/operators/:id/reset-pin',
  requireResellerPermission(ResellerPermission.MANAGE_OPERATORS),
  ResellerOperatorAdminController.resetPin);
router.patch('/operators/:id',
  requireResellerPermission(ResellerPermission.MANAGE_OPERATORS),
  ResellerOperatorAdminController.update);

/**
 * Payouts (REQUEST_PAYOUT)
 */
router.get('/payouts',
  requireResellerPermission(ResellerPermission.REQUEST_PAYOUT),
  ResellerPayoutController.overview);
router.post('/payouts',
  requireResellerPermission(ResellerPermission.REQUEST_PAYOUT),
  ResellerPayoutController.request);

/**
 * Wallets (cashless) — cash top-up at a desk (CASH_TOPUP)
 */
router.post('/wallets/topup',
  requireResellerPermission(ResellerPermission.CASH_TOPUP),
  ResellerController.topup);

export default router;
