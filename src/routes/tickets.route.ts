import { partnerController } from '@controllers/partnerSite.controller';
import { admitMultipartImages, finishMultipartImages } from '@middleware/media.middleware';
import { GrowthWalletController } from '@controllers/growthWallet.controller';
import { OrganizerViewerGrantController } from '@controllers/organizerViewerGrant.controller';
import { AttendeeExportController } from '@controllers/attendeeExport.controller';
import { FeedModeratorController } from '@controllers/feedModerator.controller';
import { RegistrationController } from '@controllers/registration.controller';
import { PreparationController } from '@controllers/preparation.controller';
import { EventCouponController } from '@controllers/eventCoupon.controller';
import { requireSuperAdminOrAnyPermission } from '@middleware/ticketsAuth.middleware';
import { MerchantOperator } from '@models/merchantOperator.model';
import { GateOperator } from '@models/gateOperator.model';
import { Waiter } from '@models/waiter.model';
import { Cashier } from '@models/cashier.model';
import { Merchant } from '@models/merchant.model';
import { deleteEventResource, revealEventOperatorPin } from '@controllers/eventResourceDelete.controller';
import { CashCollectionController } from '@controllers/cashCollection.controller';
import { Router } from 'express';
import { ApiResponseUtil } from '@utils/apiResponse.util';
import { TicketsController } from '@controllers/tickets.controller';
import { SalesStatementController } from '@controllers/salesStatement.controller';
import { TicketPdfController } from '@controllers/ticketPdf.controller';
import {
  authenticateTickets,
  requireTicketsOwner,
  requireTicketsPermission,
  requireSuperAdmin,
  requireSuperAdminOrPermission,
} from '@middleware/ticketsAuth.middleware';
import { dualAuth } from '@middleware/serviceAuth.middleware';
import { avatarUpload, handleMulterError, validateFileUpload } from '@middleware/media.middleware';
import { TicketsPermission } from '@interfaces/ticketsPermission.interface';
import { SettingsController } from '@controllers/settings.controller';
import { GateOperatorAdminController } from '@controllers/gateOperatorAdmin.controller';
import { CashierAdminController } from '@controllers/cashierAdmin.controller';
import { WaiterAdminController } from '@controllers/waiterAdmin.controller';
import { MerchantAdminController } from '@controllers/merchantAdmin.controller';
import { MerchantOperatorAdminController } from '@controllers/merchantOperatorAdmin.controller';
import { OrganizerCashlessController } from '@controllers/organizerCashless.controller';
import { CashlessReconciliationController } from '@controllers/cashlessReconciliation.controller';
import { StockAdminController } from '@controllers/stockAdmin.controller';
import { MenuAdminController } from '@controllers/menuAdmin.controller';
import { StockReportController } from '@controllers/stockReport.controller';
import { TableReportController } from '@controllers/tableReport.controller';
import { EventTagController } from '@controllers/eventTag.controller';
import { TagReportController } from '@controllers/tagReport.controller';
import { TagAdminController } from '@controllers/tagAdmin.controller';
import { AdminUsersController } from '@controllers/adminUsers.controller';
import { AdminOrganizersController } from '@controllers/adminOrganizers.controller';
import { AdminServiceCategoriesController } from '@controllers/adminServiceCategories.controller';
import { AdminFeesController } from '@controllers/adminFees.controller';
import { WristbandController } from '@controllers/wristband.controller';
import { OrganizerProfileController } from '@controllers/organizerProfile.controller';
import { ReviewController } from '@controllers/review.controller';
import { AnnouncementController } from '@controllers/announcement.controller';
import { ChannelAdminController } from '@controllers/channelAdmin.controller';
import { ModerationController } from '@controllers/moderation.controller';
import { ReportController } from '@controllers/report.controller';
import { EnquiryController } from '@controllers/enquiry.controller';
import { UpdateController } from '@controllers/update.controller';
import { VoteAdminController } from '@controllers/voteAdmin.controller';
import { ShareEarnOrganizerController } from '@controllers/shareEarnOrganizer.controller';
import { AdminVenuesController } from '@controllers/adminVenues.controller';
import venueRoutes from '@routes/venue.route';
import { eventScope } from '@middleware/tradingScope.middleware';

const router = Router();

/**
 * Authentication Routes
 * Public routes - no authentication required
 */
router.post('/auth/login', TicketsController.login);
// Self-service organizer signup (public): request a code, then verify + create.
router.post('/auth/register/request-otp', TicketsController.requestRegistrationOtp);
router.post('/auth/register', TicketsController.register);
// Self-service SERVICES business signup (public): reuses the same request-otp step.
router.post('/auth/business/register', TicketsController.registerBusiness);
// Self-service organizer password reset (public): request a code, then verify + set.
router.post('/auth/forgot-password', TicketsController.forgotPassword);
router.post('/auth/reset-password', TicketsController.resetPassword);
router.post('/auth/refresh', TicketsController.refresh);
// Social SSO handoff: mint (dashboard, authed) → exchange (social site, public).
router.post('/auth/handoff', authenticateTickets, TicketsController.socialHandoff);
router.post('/auth/handoff/exchange', TicketsController.socialHandoffExchange);

/**
 * Authenticated Routes
 * All routes below require authentication via either:
 * - JWT token (Authorization header) for dashboard access
 * - Service key (x-service-key header) for proxied app requests from main Keshless API
 */
const partnerRoutes = Router();
partnerRoutes.use(authenticateTickets, requireTicketsOwner, requireTicketsPermission(TicketsPermission.EDIT_EVENT));
partnerRoutes.get('/', partnerController.read);
partnerRoutes.get('/availability',partnerController.availability);
partnerRoutes.post('/connect/:kind',partnerController.connect);
partnerRoutes.put('/', partnerController.save);
partnerRoutes.post('/image', avatarUpload.single('image'), handleMulterError, validateFileUpload, partnerController.upload);
for (const action of ['publish', 'pause', 'verify'] as const) {
  partnerRoutes.post('/' + action, partnerController.change(action));
}
router.use('/partner-site', partnerRoutes);

router.use(dualAuth);
router.get('/growth-wallet', GrowthWalletController.handle('dashboard'));
router.get('/growth-wallet/reporting-preferences', GrowthWalletController.handle('preferences-get'));
router.patch('/growth-wallet/reporting-preferences', GrowthWalletController.handle('preferences-save'));
router.get('/growth-wallet/audience', GrowthWalletController.handle('audience'));
router.get('/growth-wallet/activity', GrowthWalletController.handle('activity'));
router.get('/growth-wallet/activity/export', GrowthWalletController.handle('export'));
router.post('/growth-wallet/sync', GrowthWalletController.handle('sync'));
router.post('/growth-wallet/links', GrowthWalletController.handle('link'));
router.patch('/growth-wallet/links/:id', GrowthWalletController.handle('link-status'));
router.post('/growth-wallet/partnerships', GrowthWalletController.handle('partnership'));
router.use('/growth-wallet/admin', requireSuperAdmin, (req, res, next) => {
  const user = (req as typeof req & {ticketsUser?: {userType?: string; authenticatedVia?: string}}).ticketsUser;
  if (user?.userType !== 'vendor' || user.authenticatedVia === 'service') { ApiResponseUtil.forbidden(res, 'A Super Admin owner session is required'); return; }
  next();
});
router.get('/growth-wallet/admin', GrowthWalletController.admin('dashboard'));
router.get('/growth-wallet/admin/audit', GrowthWalletController.adminAudit);
router.get('/growth-wallet/admin/redemptions', GrowthWalletController.adminRedemptions);
router.get('/growth-wallet/admin/audience', GrowthWalletController.adminAudience);
router.get('/growth-wallet/admin/events', GrowthWalletController.searchEvents);
router.get('/growth-wallet/admin/levels', GrowthWalletController.levels);
router.get('/growth-wallet/admin/earnings', GrowthWalletController.adminEarnings);
router.get('/growth-wallet/admin/activity', GrowthWalletController.adminActivity(false));
router.get('/growth-wallet/admin/activity/export', GrowthWalletController.adminActivity(true));
router.get('/growth-wallet/admin/settlements', GrowthWalletController.adminSettlements);
router.post('/growth-wallet/admin/settlements', GrowthWalletController.admin('settle'));
router.post('/growth-wallet/admin/settlements/:id/refund', GrowthWalletController.admin('refund'));
router.post('/growth-wallet/admin/activation', GrowthWalletController.admin('activation'));
router.post('/growth-wallet/admin/rates', GrowthWalletController.admin('rates'));
router.post('/growth-wallet/admin/partnerships/:id/review', GrowthWalletController.admin('review'));
router.post('/growth-wallet/redemptions', GrowthWalletController.handle('reserve'));
router.post('/growth-wallet/redemptions/:id/cancel', GrowthWalletController.handle('cancel'));
router.post('/growth-wallet/owners/:vendorId/redemptions/:id/fulfil', requireSuperAdmin, GrowthWalletController.fulfil);
router.get('/organizers/:ownerId/viewers/search', requireSuperAdminOrPermission(TicketsPermission.MANAGE_ACCESS), OrganizerViewerGrantController.search);
router.get('/organizers/:ownerId/viewer-events', requireSuperAdminOrPermission(TicketsPermission.MANAGE_ACCESS), OrganizerViewerGrantController.events);
router.get('/organizers/:ownerId/viewers', requireSuperAdminOrPermission(TicketsPermission.MANAGE_ACCESS), OrganizerViewerGrantController.list);
router.post('/organizers/:ownerId/viewers', requireSuperAdminOrPermission(TicketsPermission.MANAGE_ACCESS), OrganizerViewerGrantController.invite);
router.delete('/organizers/:ownerId/viewers/:grantId', requireSuperAdminOrPermission(TicketsPermission.MANAGE_ACCESS), OrganizerViewerGrantController.revoke);
router.get('/events/:eventId/registration-form', requireTicketsPermission(TicketsPermission.EDIT_EVENT), RegistrationController.organizer('get'));
router.put('/events/:eventId/registration-form', requireTicketsPermission(TicketsPermission.EDIT_EVENT), RegistrationController.organizer('save'));
router.get('/events/:eventId/registrations', requireTicketsPermission(TicketsPermission.EDIT_EVENT), RegistrationController.organizer('records'));
router.get('/events/:eventId/registrations/export', requireTicketsPermission(TicketsPermission.EDIT_EVENT), RegistrationController.organizer('export'));

router.get('/preparation/events', requireTicketsPermission(TicketsPermission.EDIT_EVENT), PreparationController.handle('organizer:events'));
// Organizer preparation shares provider delivery and offer handling with attendee requests.
router.get('/events/:eventId/preparation', requireTicketsPermission(TicketsPermission.EDIT_EVENT), PreparationController.handle('organizer:mine'));
router.post('/events/:eventId/preparation', requireTicketsPermission(TicketsPermission.EDIT_EVENT), PreparationController.handle('organizer:create'));
router.patch('/events/:eventId/preparation/:id', requireTicketsPermission(TicketsPermission.EDIT_EVENT), PreparationController.handle('organizer:update'));
router.delete('/events/:eventId/preparation/:id', requireTicketsPermission(TicketsPermission.EDIT_EVENT), PreparationController.handle('organizer:remove'));
router.post('/events/:eventId/preparation/:id/accept', requireTicketsPermission(TicketsPermission.EDIT_EVENT), PreparationController.handle('organizer:accept'));

router.get('/events/:eventId/cash-collections', requireSuperAdminOrPermission(TicketsPermission.VIEW_REVENUE), CashCollectionController.report);

/**
 * Admin-only settings routes (super admin only)
 */
router.get('/admin/feed-moderators/candidates', requireSuperAdmin, FeedModeratorController.searchCandidates);
router.patch('/admin/feed-moderators/candidates/:id', requireSuperAdmin, FeedModeratorController.setCandidate);
router.get('/admin/feed-moderators', requireSuperAdmin, FeedModeratorController.list);
router.patch('/admin/feed-moderators/:id', requireSuperAdmin, FeedModeratorController.set);
router.get('/settings/payment-methods', requireSuperAdmin, SettingsController.getPaymentMethods);
router.put('/settings/payment-methods', requireSuperAdmin, SettingsController.updatePaymentMethods);

/**
 * Platform Users admin — registered-buyer directory + signup analytics.
 * Carrot super-admins or team members holding tickets:view_users. Buyers are
 * platform-wide, so this is intentionally NOT vendor-scoped.
 */
router.get(
  '/admin/users',
  requireSuperAdminOrPermission(TicketsPermission.VIEW_USERS),
  AdminUsersController.listUsers,
);
router.get(
  '/admin/users/analytics',
  requireSuperAdminOrPermission(TicketsPermission.VIEW_USERS),
  AdminUsersController.analytics,
);

/**
 * Organizers admin — vendor directory + verification lifecycle behind the
 * dashboard "Organizers" tab. Super-admin only.
 */
router.get('/admin/organizers', requireSuperAdmin, AdminOrganizersController.listOrganizers);
router.post('/admin/organizers', requireSuperAdmin, AdminOrganizersController.createOrganizer);
router.patch('/admin/organizers/:id/verification', requireSuperAdmin, AdminOrganizersController.updateVerification);

/**
 * Venue trading switch — super-admin creates a vendor's Venue (one per
 * vendor; a second is a 409) and suspends / reactivates it.
 */
router.post('/admin/venues', requireSuperAdmin, AdminVenuesController.activate);
router.patch('/admin/venues/:id', requireSuperAdmin, AdminVenuesController.updateStatus);

/**
 * Service-categories admin — the DB-driven category manager behind the
 * dashboard's "Service Categories" panel. Super-admin only, mirroring
 * /admin/organizers. Backs GET /api/public/service-categories and
 * ServiceCategoryService.isValidActive (checked at SERVICES signup).
 */
router.get('/admin/service-categories', requireSuperAdmin, AdminServiceCategoriesController.list);
router.post('/admin/service-categories', requireSuperAdmin, AdminServiceCategoriesController.create);
router.patch('/admin/service-categories/:id', requireSuperAdmin, AdminServiceCategoriesController.update);

// Fees — per-event booking charges Carrot has collected (super-admin only)
router.get('/admin/fees', requireSuperAdmin, AdminFeesController.getFees);

/**
 * Wristband printing — platform staff only (Carrot office printer + Tyvek
 * stock). Super-admins or team members holding tickets:print_wristbands.
 * Intentionally NOT vendor-scoped, mirroring /admin/users.
 */
router.get('/wristband-designs', requireSuperAdminOrPermission(TicketsPermission.PRINT_WRISTBANDS), WristbandController.listDesigns);
router.post('/wristband-designs', requireSuperAdminOrPermission(TicketsPermission.PRINT_WRISTBANDS), WristbandController.createDesign);
router.put('/wristband-designs/:id', requireSuperAdminOrPermission(TicketsPermission.PRINT_WRISTBANDS), WristbandController.updateDesign);
router.delete('/wristband-designs/:id', requireSuperAdminOrPermission(TicketsPermission.PRINT_WRISTBANDS), WristbandController.deleteDesign);

/**
 * Wristband batch issuance — zero-amount, real, scannable tickets minted
 * from the office printer run. Same platform-staff-only gate as above.
 */
router.post('/wristbands/batch-issue', requireSuperAdminOrPermission(TicketsPermission.PRINT_WRISTBANDS), WristbandController.batchIssue);
router.get('/wristbands/batches', requireSuperAdminOrPermission(TicketsPermission.PRINT_WRISTBANDS), WristbandController.listBatches);
router.get('/wristbands/tickets', requireSuperAdminOrPermission(TicketsPermission.PRINT_WRISTBANDS), WristbandController.searchTickets);

/**
 * Social moderation queue — buyer-filed reports against messages/buyers.
 * Super-admins or team members holding tickets:moderate_social. Intentionally
 * NOT vendor-scoped, mirroring /admin/users and the wristband routes above.
 */
router.get('/reports', requireSuperAdminOrPermission(TicketsPermission.MODERATE_SOCIAL), ReportController.list);
router.post(
  '/reports/:reportId/resolve',
  requireSuperAdminOrPermission(TicketsPermission.MODERATE_SOCIAL),
  ReportController.resolve
);

/**
 * Discover moderation — platform staff hide/un-hide a post from the public
 * Discover ('for-you') feed WITHOUT taking it down: it stays on the author's
 * profile and in followers' feeds (the filter is scoped to 'for-you' in
 * feed.service). Same MODERATE_SOCIAL gate as the report queue above.
 */
router.post(
  '/updates/:id/feed-visibility',
  requireSuperAdminOrPermission(TicketsPermission.HIDE_FEED_POSTS),
  UpdateController.hideFromFeeds
);
router.delete(
  '/updates/:id/hide-from-discover',
  requireSuperAdminOrPermission(TicketsPermission.HIDE_FEED_POSTS),
  UpdateController.unhideFromDiscover
);

// Auth management
router.post('/auth/logout', TicketsController.logout);
router.get('/auth/me', TicketsController.getMe);

// Venue trading — the signed-in vendor's own venue: GET /venue plus its
// stalls, till staff, catalogue, stock and reports (routes/venue.route.ts).
router.use('/venue', venueRoutes);

/**
 * End-customer ticket list — the Keshless user-app calls this to show
 * a logged-in user every ticket bought with their phone number.
 * Mounted before the vendor-scoped /events block so the path resolves
 * cleanly. Auth is the existing dualAuth: when the main keshless-api
 * proxy forwards a Keshless user JWT, serviceAuth attaches userPhone
 * to req.ticketsUser; when called directly with a vendor JWT, the
 * lookup will see no phone and 401.
 */
router.get('/my-tickets', TicketsController.getMyTickets);

/**
 * In-app ticket purchase for a logged-in Keshless user (card + PIN payment).
 * Driven by the main keshless-api proxy with the shared service key; the buyer
 * phone comes from the forwarded x-user-phone. Same flow + cost as the web
 * buyer checkout (/api/public/purchase) — both call purchaseForCustomer.
 */
router.post('/purchase', TicketsController.purchaseAsUser);

/**
 * Vendor ticket-PDF bytes download — the dashboard's per-ticket "Download"
 * action, assembled client-side into a ZIP. Bytes (not the shareable R2 URL
 * below) because cross-origin R2 fetches depend on bucket CORS. Vendor-scoped
 * via TicketService.resolveVendorTicket (own ticket or super-admin), same
 * ownership check as PATCH /:ticketId/recipient above. Registered before
 * /:ticketId/pdf for consistency, though the two- and three-segment patterns
 * cannot shadow each other.
 */
router.get(
  '/:ticketId/pdf/download',
  requireTicketsPermission(TicketsPermission.SELL_TICKETS),
  TicketPdfController.downloadVendorTicketPdf
);

/**
 * Vendor multi-ticket PDF bundle — several of the calling vendor's tickets
 * as one multi-page PDF, so an organizer can download a whole sale at once.
 * A literal single-segment path, so registration order relative to the
 * `/:ticketId/...` patterns above doesn't matter. Every ticket is resolved
 * and authorised via TicketService.resolveVendorTicket before any PDF bytes
 * are rendered.
 */
router.post(
  '/pdf-bundle',
  requireTicketsPermission(TicketsPermission.SELL_TICKETS),
  TicketPdfController.downloadVendorTicketsBundle
);

/**
 * Shareable ticket PDF — lazily generated and cached in R2.
 * Accepts the ticket code (TKT-…) or Mongo _id. Authorised either by the
 * requester's phone matching the ticket (user-app via proxy) or by vendor
 * ownership / super-admin (dashboard). The `/pdf` suffix keeps this clear of
 * the vendor-scoped `/events/:eventId` and other routes above.
 */
router.get('/:ticketId/pdf', TicketPdfController.getTicketPdf);

/**
 * User Account Settings Routes
 */
router.put('/users/profile', TicketsController.updateProfile);
router.put('/users/password', TicketsController.changePassword);

/**
 * Organizer own-profile — vendor sets its own public brand card (logo + bio)
 * consumed by the public organizer profile and organizer-branded chat.
 */
router.patch(
  '/organizer/profile',
  requireTicketsPermission(TicketsPermission.EDIT_BRAND),
  OrganizerProfileController.updateOwn
);

/**
 * Organizer brand logo upload — multipart 'logo' -> { logoUrl }. Mirrors
 * BuyerProfileController.uploadAvatar (same avatarUpload multer config + R2
 * key/upload/delete-previous idiom), gated by the same permission as the
 * profile PATCH above.
 */
router.post(
  '/organizer/profile/logo',
  requireTicketsPermission(TicketsPermission.EDIT_BRAND),
  admitMultipartImages,
  avatarUpload.single('logo'),
  handleMulterError,
  validateFileUpload,
  finishMultipartImages(OrganizerProfileController.uploadLogo),
);

/**
 * Event Management Routes
 */
router.get(
  '/events',
  requireTicketsPermission(TicketsPermission.VIEW_EVENTS),
  TicketsController.getEvents
);

router.get(
  '/events/:eventId',
  requireTicketsPermission(TicketsPermission.VIEW_EVENTS),
  TicketsController.getEvent
);

router.get(
  '/events/:eventId/creator',
  requireTicketsPermission(TicketsPermission.VIEW_EVENTS),
  TicketsController.getEventCreator
);

router.post(
  '/events',
  requireTicketsPermission(TicketsPermission.CREATE_EVENT),
  TicketsController.createEvent
);

router.put(
  '/events/:eventId',
  requireTicketsPermission(TicketsPermission.EDIT_EVENT),
  TicketsController.updateEvent
);

// An organizer cannot flip `cashless` themselves (EventService.updateEvent
// gates it to admins) — this is how they ask for it.
router.post(
  '/events/:eventId/cashless-request',
  requireTicketsPermission(TicketsPermission.EDIT_EVENT),
  TicketsController.requestCashless
);

router.delete(
  '/events/:eventId',
  requireTicketsPermission(TicketsPermission.DELETE_EVENT),
  TicketsController.deleteEvent
);

router.put(
  '/events/:eventId/publish',
  requireTicketsPermission(TicketsPermission.PUBLISH_EVENT),
  TicketsController.publishEvent
);

router.put(
  '/events/:eventId/unpublish',
  requireTicketsPermission(TicketsPermission.PUBLISH_EVENT),
  TicketsController.unpublishEvent
);

router.put(
  '/events/:eventId/cancel',
  requireTicketsOwner,
  requireSuperAdminOrPermission(TicketsPermission.PUBLISH_EVENT),
  TicketsController.cancelEvent
);

// Organizer withdraws a submission awaiting approval, back to draft. Distinct
// from /unpublish: scoped to pending_approval only, never overridable by an
// admin, and blocked (with an explanatory message) once tickets have sold.
router.put(
  '/events/:eventId/withdraw',
  requireTicketsPermission(TicketsPermission.PUBLISH_EVENT),
  TicketsController.withdrawEvent
);

/**
 * Organizer announcements — post into the event's #announcements channel.
 * dualAuth (router-level) already authenticated the request; this route only
 * needs the permission gate. Ownership (own events only) is checked in the
 * controller, matching the reviews reply pattern below.
 */
router.post(
  '/events/:eventId/announcements',
  requireTicketsPermission(TicketsPermission.EDIT_EVENT),
  AnnouncementController.post
);

/**
 * Organizer channel management — list/create/patch the text channels inside
 * an event's community. Same auth shape as announcements: dualAuth
 * (router-level) authenticates, the permission gate is here, and ownership
 * (own events only) is checked in the controller.
 */
router.get(
  '/events/:eventId/channels',
  requireTicketsPermission(TicketsPermission.EDIT_EVENT),
  ChannelAdminController.list
);

router.post(
  '/events/:eventId/channels',
  requireTicketsPermission(TicketsPermission.EDIT_EVENT),
  ChannelAdminController.create
);

router.patch(
  '/channels/:channelId',
  requireTicketsPermission(TicketsPermission.EDIT_EVENT),
  ChannelAdminController.update
);

/**
 * Organizer moderation — delete-any-message, mute/ban members, pinned
 * messages, and the admin member roster. Same auth shape as channel
 * management: dualAuth (router-level) authenticates, the permission gate is
 * here, and ownership (own events only, community -> event -> vendorId) is
 * checked in the controller.
 */
router.delete(
  '/messages/:messageId',
  requireTicketsPermission(TicketsPermission.EDIT_EVENT),
  ModerationController.deleteMessage
);

router.post(
  '/messages/:messageId/pin',
  requireTicketsPermission(TicketsPermission.EDIT_EVENT),
  ModerationController.pin
);

router.delete(
  '/messages/:messageId/pin',
  requireTicketsPermission(TicketsPermission.EDIT_EVENT),
  ModerationController.unpin
);

router.get(
  '/communities/:communityId/members',
  requireTicketsPermission(TicketsPermission.EDIT_EVENT),
  ModerationController.listMembers
);

router.post(
  '/communities/:communityId/members/:buyerId/mute',
  requireTicketsPermission(TicketsPermission.EDIT_EVENT),
  ModerationController.mute
);

router.delete(
  '/communities/:communityId/members/:buyerId/mute',
  requireTicketsPermission(TicketsPermission.EDIT_EVENT),
  ModerationController.unmute
);

router.post(
  '/communities/:communityId/members/:buyerId/ban',
  requireTicketsPermission(TicketsPermission.EDIT_EVENT),
  ModerationController.ban
);

router.delete(
  '/communities/:communityId/members/:buyerId/ban',
  requireTicketsPermission(TicketsPermission.EDIT_EVENT),
  ModerationController.unban
);

/**
 * Ticket Type Management Routes
 */
router.post(
  '/events/:eventId/tickets',
  requireTicketsPermission(TicketsPermission.EDIT_EVENT),
  TicketsController.addTicketType
);

router.put(
  '/events/:eventId/tickets/:ticketTypeName',
  requireTicketsPermission(TicketsPermission.EDIT_EVENT),
  TicketsController.updateTicketType
);

router.delete(
  '/events/:eventId/tickets/:ticketTypeName',
  requireTicketsPermission(TicketsPermission.EDIT_EVENT),
  TicketsController.deleteTicketType
);

router.patch(
  '/events/:eventId/tickets/:ticketTypeName/adjust',
  requireTicketsPermission(TicketsPermission.EDIT_EVENT),
  TicketsController.adjustTicketQuantity
);

router.patch(
  '/events/:eventId/tickets/:ticketTypeName/sold-out',
  requireTicketsPermission(TicketsPermission.EDIT_EVENT),
  TicketsController.markTicketSoldOut
);

/**
 * Review Management Routes — vendor reply to a buyer's post-event review.
 * dualAuth (router-level) already authenticated the request; this route only
 * needs the permission gate.
 */
router.post(
  '/reviews/:reviewId/reply',
  requireTicketsPermission(TicketsPermission.EDIT_EVENT),
  ReviewController.reply
);

/**
 * Ticket Sales Routes
 */
router.post(
  '/sales/sell',
  requireTicketsPermission(TicketsPermission.SELL_TICKETS),
  TicketsController.sellTickets
);

router.post(
  '/sales/:saleId/send-sms',
  requireTicketsPermission(TicketsPermission.SELL_TICKETS),
  TicketsController.sendSaleSms
);

router.patch(
  '/:ticketId/recipient',
  requireTicketsPermission(TicketsPermission.SELL_TICKETS),
  TicketsController.updateTicketRecipient
);

router.post(
  '/:ticketId/send',
  requireTicketsPermission(TicketsPermission.SELL_TICKETS),
  TicketsController.sendSingleTicket
);

router.get(
  '/sales',
  requireTicketsPermission(TicketsPermission.VIEW_SALES),
  TicketsController.getSales
);

router.get(
  '/sales/:saleId',
  requireTicketsPermission(TicketsPermission.VIEW_SALES),
  TicketsController.getSale
);

/**
 * Entry Scanning Routes
 */
router.post(
  '/scans/validate',
  requireTicketsPermission(TicketsPermission.SCAN_TICKETS),
  TicketsController.validateTicket
);

router.post(
  '/scans/check-in',
  requireTicketsPermission(TicketsPermission.SCAN_TICKETS),
  TicketsController.checkInTicket
);

router.post(
  '/scans/bind-band',
  requireTicketsPermission(TicketsPermission.ISSUE_TAGS),
  TicketsController.bindBand
);

router.post(
  '/scans/reissue-band',
  requireTicketsPermission(TicketsPermission.ISSUE_TAGS),
  TicketsController.reissueBand
);

/**
 * Gate-side cashless wallet lookup (cashless spec §5.1/§5.3) — tap a band, see
 * its wallet balance + recent history. Same SCAN_TICKETS gate as the rest of
 * the gate flow above.
 */
router.get(
  '/wallets/by-band/:uid',
  requireTicketsPermission(TicketsPermission.SCAN_TICKETS),
  TicketsController.walletByBand
);

router.get(
  '/scans/stats',
  requireTicketsPermission(TicketsPermission.VIEW_SCANS),
  TicketsController.getScanStats
);

router.get(
  '/scans',
  requireTicketsPermission(TicketsPermission.VIEW_SCANS),
  TicketsController.getScans
);

/**
 * Analytics & Statistics Routes
 */
router.get(
  '/stats/dashboard',
  requireTicketsPermission(TicketsPermission.VIEW_STATS),
  TicketsController.getDashboardStats
);

router.get(
  '/stats/sales',
  requireTicketsPermission(TicketsPermission.VIEW_STATS),
  TicketsController.getSalesStats
);

router.get(
  '/stats/revenue',
  requireTicketsPermission(TicketsPermission.VIEW_REVENUE),
  TicketsController.getRevenueStats
);

router.get(
  '/stats/events/:eventId',
  requireTicketsPermission(TicketsPermission.VIEW_STATS),
  TicketsController.getEventAnalytics
);

// Money breakdown for one event — VIEW_REVENUE, not VIEW_STATS: this returns
// proceeds and custody, which VIEW_STATS holders are not entitled to see.
router.get(
  '/stats/events/:eventId/financials',
  requireTicketsPermission(TicketsPermission.VIEW_REVENUE),
  TicketsController.getEventFinancials
);

/**
 * Export Routes
 */
router.get('/events/:eventId/attendees.csv', requireSuperAdminOrPermission(TicketsPermission.EXPORT_ATTENDEES), AttendeeExportController.event);
router.get('/events/:eventId/sales-statement', requireSuperAdminOrPermission(TicketsPermission.EXPORT_REPORTS), SalesStatementController.event);
router.get('/merchants/:id/sales-statement', requireSuperAdminOrPermission(TicketsPermission.EXPORT_REPORTS), SalesStatementController.merchant);

router.get(
  '/export/sales',
  requireTicketsPermission(TicketsPermission.EXPORT_REPORTS),
  TicketsController.exportSales
);

router.get(
  '/export/revenue',
  requireTicketsPermission(TicketsPermission.EXPORT_REPORTS),
  TicketsController.exportRevenue
);

router.get(
  '/export/events/:eventId/summary',
  requireTicketsPermission(TicketsPermission.EXPORT_REPORTS),
  TicketsController.exportEventSummary
);

/**
 * Gate Operator Admin Routes
 */
router.get('/gate-operators', requireSuperAdminOrPermission(TicketsPermission.MANAGE_ACCESS), GateOperatorAdminController.list);
router.post('/gate-operators', requireSuperAdminOrPermission(TicketsPermission.MANAGE_ACCESS), GateOperatorAdminController.create);
router.patch('/gate-operators/:id', requireSuperAdminOrPermission(TicketsPermission.MANAGE_ACCESS), GateOperatorAdminController.update);
router.get('/gate-operators/:id/activity', requireSuperAdminOrPermission(TicketsPermission.MANAGE_ACCESS), GateOperatorAdminController.activity);
router.post('/gate-operators/:id/reset-pin', requireSuperAdminOrPermission(TicketsPermission.MANAGE_ACCESS), GateOperatorAdminController.resetPin);

/**
 * Services business enquiry inbox — leads submitted via
 * POST /api/public/services/:businessId/enquiries.
 */
router.get('/services/preparation', requireTicketsPermission(TicketsPermission.MANAGE_ENQUIRIES), PreparationController.handle('providerList'));
router.post('/services/preparation/:id/read', requireTicketsPermission(TicketsPermission.MANAGE_ENQUIRIES), PreparationController.handle('providerRead'));
router.post('/services/preparation/:id/offers', requireTicketsPermission(TicketsPermission.MANAGE_ENQUIRIES), PreparationController.handle('providerOffer'));
router.get('/services/enquiries', requireTicketsPermission(TicketsPermission.MANAGE_ENQUIRIES), EnquiryController.list);
router.patch('/services/enquiries/:id/status', requireTicketsPermission(TicketsPermission.MANAGE_ENQUIRIES), EnquiryController.setStatus);

/**
 * Cashier Admin Routes — an organizer creates/deactivates the in-venue money
 * desk staff who top up + cash out attendee wallets. Same MANAGE_ACCESS gate +
 * organizer-scoping as gate operators; a cashier is NOT a reseller.
 */
router.get('/cashiers', requireSuperAdminOrPermission(TicketsPermission.MANAGE_ACCESS), CashierAdminController.list);
router.post('/cashiers', requireSuperAdminOrPermission(TicketsPermission.MANAGE_ACCESS), CashierAdminController.create);
router.get('/cashiers/:id/transactions', requireSuperAdminOrPermission(TicketsPermission.MANAGE_ACCESS), CashierAdminController.transactions);
router.patch('/cashiers/:id', requireSuperAdminOrPermission(TicketsPermission.MANAGE_ACCESS), CashierAdminController.update);
router.post('/cashiers/:id/reset-pin', requireSuperAdminOrPermission(TicketsPermission.MANAGE_ACCESS), CashierAdminController.resetPin);

/**
 * Waiter Admin Routes — an organizer hires/disables the floor staff who open
 * tables, add items from several stalls, and settle against an NFC tag.
 * requireSuperAdminOrPermission (not the bare requireTicketsPermission used by
 * the cashier/gate-operator routes above): a super-admin token carries an
 * EMPTY permissions array, and gating staff admin on the bare check is the
 * defect fixed in 5b4820c for the tag registry routes.
 */
router.post('/waiters', requireSuperAdminOrPermission(TicketsPermission.MANAGE_ACCESS), WaiterAdminController.create);
router.get('/waiters', requireSuperAdminOrPermission(TicketsPermission.MANAGE_ACCESS), WaiterAdminController.list);
router.patch('/waiters/:id', requireSuperAdminOrPermission(TicketsPermission.MANAGE_ACCESS), WaiterAdminController.update);
router.post('/waiters/:id/reset-pin', requireSuperAdminOrPermission(TicketsPermission.MANAGE_ACCESS), WaiterAdminController.resetPin);

/**
 * Vendor (in-event merchant) Admin Routes — an organizer sets up the stalls
 * that charge bands at their cashless event, each with a commission cut. A
 * merchant is scoped to ONE event; ownership of that event is enforced in the
 * controller. Same MANAGE_ACCESS gate as gate operators + cashiers.
 */
// GET is also reachable with MANAGE_STOCK alone: the Catalogue tab's "Sold
// at" stall picker needs this list to allocate products to stalls, and a
// MANAGER-role organizer holds MANAGE_STOCK without MANAGE_ACCESS (see
// TICKETS_ROLE_PERMISSIONS) — mirroring the tab's own gate is a read, not
// access management. Create/edit/operators below stay MANAGE_ACCESS-only.
router.get('/merchants', requireSuperAdminOrAnyPermission([TicketsPermission.MANAGE_ACCESS, TicketsPermission.MANAGE_STOCK]), eventScope('query'), MerchantAdminController.list);
router.post('/merchants', requireSuperAdminOrPermission(TicketsPermission.MANAGE_ACCESS), eventScope('body'), MerchantAdminController.create);
router.get('/merchants/:id/transactions', requireSuperAdminOrPermission(TicketsPermission.MANAGE_ACCESS), MerchantAdminController.transactions);
router.get('/merchants/:id/menu', requireSuperAdminOrAnyPermission([TicketsPermission.MANAGE_ACCESS, TicketsPermission.MANAGE_STOCK]), MerchantAdminController.menu);
router.patch('/merchants/:id', requireSuperAdminOrPermission(TicketsPermission.MANAGE_ACCESS), MerchantAdminController.update);

/**
 * The people on a stall's till. Same MANAGE_ACCESS gate as the stall itself.
 */
router.get('/merchants/:merchantId/operators', requireSuperAdminOrPermission(TicketsPermission.MANAGE_ACCESS), MerchantOperatorAdminController.list);
router.post('/merchants/:merchantId/operators', requireSuperAdminOrPermission(TicketsPermission.MANAGE_ACCESS), MerchantOperatorAdminController.create);
router.post('/events/:eventId/stall-users', requireSuperAdminOrPermission(TicketsPermission.MANAGE_ACCESS), MerchantOperatorAdminController.createMissing);
router.patch('/merchant-operators/:id', requireSuperAdminOrPermission(TicketsPermission.MANAGE_ACCESS), MerchantOperatorAdminController.update);
router.post('/merchant-operators/:id/reset-pin', requireSuperAdminOrPermission(TicketsPermission.MANAGE_ACCESS), MerchantOperatorAdminController.resetPin);

/**
 * Organizer Cashless Reporting — the "you're in charge" view of one event:
 * circulated / spent / withdrawn / left-behind, per-vendor takings, per-cashier
 * activity, and the full transaction log. Money data → VIEW_REVENUE; ownership
 * (own event only) is enforced in the controller.
 */
router.get('/events/:eventId/cashless/summary', requireTicketsPermission(TicketsPermission.VIEW_REVENUE), OrganizerCashlessController.summary);
router.get('/events/:eventId/cashless/transactions', requireTicketsPermission(TicketsPermission.VIEW_REVENUE), OrganizerCashlessController.transactions);
// Super-admin only: the three internal ledger checks (accounting identity,
// journal integrity, stored wallet balance vs journal) for one cashless event.
// Read-only — it reports drift, never repairs it. The same checks run on a
// timer over recently-ended cashless events (see tasks/backgroundTasks.ts).
router.get('/events/:eventId/cashless/reconciliation', requireSuperAdmin, CashlessReconciliationController.get);

/**
 * Cashless Stock Reporting (design 2026-08-13, Slice 4) — organiser read-only
 * views over the stock journal: live board, reconciliation, event dashboard,
 * movements audit. Stock figures are revenue-adjacent → VIEW_REVENUE; ownership
 * (own cashless event only) enforced by the shared guard in the controller.
 */
/**
 * Tag management — the wallets behind the NFC tags at a cashless event.
 * ORDER MATTERS: the literal /tags/summary must stay above /tags/:walletId,
 * or Express matches "summary" as a wallet id.
 */
/**
 * Vote (organizer dashboard §9) — preview before activation, genuine
 * participation stats + results + song suggestions once open, and
 * discussion moderation. Ownership (or super-admin) is enforced inside
 * vote.service/voteDiscussion.service, same pattern as
 * ModerationController's community routes below.
 */
router.put('/events/:eventId/vote/questions', requireTicketsPermission(TicketsPermission.EDIT_EVENT), VoteAdminController.saveQuestions);
router.get('/events/:eventId/vote/preview', requireTicketsPermission(TicketsPermission.VIEW_STATS), VoteAdminController.preview);
router.get('/events/:eventId/vote/summary', requireTicketsPermission(TicketsPermission.VIEW_STATS), VoteAdminController.summary);
router.get('/vote-questions/:questionId/comments', requireTicketsPermission(TicketsPermission.VIEW_STATS), VoteAdminController.comments);
router.delete('/vote-comments/:commentId', requireTicketsPermission(TicketsPermission.MANAGE_ACCESS), VoteAdminController.removeComment);

/**
 * Share&Earn (organizer dashboard §1/§10) — configure/preview/activate the
 * reward structure (EDIT_EVENT, same gate as the rest of event setup), view
 * the campaign dashboard (VIEW_STATS), and review/disqualify/confirm reward
 * fulfilment (MANAGE_ACCESS — the same permission that gates other
 * organizer moderation actions, e.g. vote-comment removal above).
 */
// Coupons are organizer-owned pricing decisions; viewing includes redemption data.
router.get('/events/:eventId/coupons', requireTicketsPermission(TicketsPermission.EDIT_EVENT), EventCouponController.list);
router.post('/events/:eventId/coupons', requireTicketsPermission(TicketsPermission.EDIT_EVENT), EventCouponController.create);
router.post('/events/:eventId/coupons/:couponId/disable', requireTicketsPermission(TicketsPermission.EDIT_EVENT), EventCouponController.disable);

router.get('/events/:eventId/share-earn/campaign', requireTicketsPermission(TicketsPermission.VIEW_STATS), ShareEarnOrganizerController.getCampaign);
router.put('/events/:eventId/share-earn/campaign', requireTicketsPermission(TicketsPermission.EDIT_EVENT), ShareEarnOrganizerController.upsertCampaign);
router.post('/events/:eventId/share-earn/campaign/activate', requireTicketsPermission(TicketsPermission.EDIT_EVENT), ShareEarnOrganizerController.activate);
router.post('/events/:eventId/share-earn/campaign/pause', requireTicketsPermission(TicketsPermission.EDIT_EVENT), ShareEarnOrganizerController.pause);
router.post('/events/:eventId/share-earn/campaign/close', requireTicketsPermission(TicketsPermission.EDIT_EVENT), ShareEarnOrganizerController.close);
router.post('/events/:eventId/share-earn/campaign/registrations', requireTicketsPermission(TicketsPermission.EDIT_EVENT), ShareEarnOrganizerController.setRegistrationsPaused);
router.get('/events/:eventId/share-earn/dashboard', requireTicketsPermission(TicketsPermission.VIEW_STATS), ShareEarnOrganizerController.dashboard);
router.get('/events/:eventId/share-earn/promoters', requireTicketsPermission(TicketsPermission.VIEW_STATS), ShareEarnOrganizerController.promoters);
router.get('/events/:eventId/share-earn/referrals/flagged', requireTicketsPermission(TicketsPermission.MANAGE_ACCESS), ShareEarnOrganizerController.flaggedReferrals);
router.post('/events/:eventId/share-earn/referrals/:referralId/review', requireTicketsPermission(TicketsPermission.MANAGE_ACCESS), ShareEarnOrganizerController.reviewReferral);
router.post('/events/:eventId/share-earn/rewards/:rewardId/confirm', requireTicketsPermission(TicketsPermission.MANAGE_ACCESS), ShareEarnOrganizerController.confirmReward);
router.get('/events/:eventId/share-earn/export.csv', requireTicketsPermission(TicketsPermission.EXPORT_REPORTS), ShareEarnOrganizerController.exportCsv);

router.get('/events/:eventId/tags/summary', requireTicketsPermission(TicketsPermission.VIEW_REVENUE), TagReportController.summary);
router.get('/events/:eventId/tags/registrations', requireTicketsPermission(TicketsPermission.VIEW_REVENUE), TagReportController.registrations);

/**
 * The event's TAG REGISTER — which physical tags the organizer has enrolled
 * into this show. Distinct from /tags above: those are the WALLETS behind tags
 * already handed to attendees; this is the pool of plastic that is allowed to
 * become one at all. Gated on ISSUE_TAGS so the Register desk reaches it as
 * well as the organizer — it is the desk's own screen.
 *
 * Carrot staff pass on the isSuperAdmin claim instead of the permission: a
 * super-admin token carries an EMPTY permissions array (platform staff are not
 * given every organizer's grants), so a bare requireTicketsPermission refused
 * the very people who supply the tags. The controller below was already
 * written for them — loadOwnedCashlessEvent lets platform staff onto another
 * vendor's event — so the gate, not the controller, was the odd one out.
 *
 * ORDER MATTERS: /tags/registry must stay above /tags/:walletId, or Express
 * matches "registry" as a wallet id.
 */
router.get('/events/:eventId/tags/registry', requireSuperAdminOrPermission(TicketsPermission.ISSUE_TAGS), EventTagController.list);
router.post('/events/:eventId/tags/registry', requireSuperAdminOrPermission(TicketsPermission.ISSUE_TAGS), EventTagController.register);
router.post('/events/:eventId/tags/registry/retire', requireSuperAdminOrPermission(TicketsPermission.ISSUE_TAGS), EventTagController.retire);
// Hand a registered tag to somebody with no ticket: gives it a wallet of its
// own so the cashier desk can load it (design 2026-09-05). Same gate and same
// ownership guard as the register routes above — issuing is the desk's job.
router.post('/events/:eventId/tags/issue', requireSuperAdminOrPermission(TicketsPermission.ISSUE_TAGS), EventTagController.issue);
router.get('/events/:eventId/tags', requireTicketsPermission(TicketsPermission.VIEW_REVENUE), TagReportController.list);
router.get('/events/:eventId/tags/:walletId', requireTicketsPermission(TicketsPermission.VIEW_REVENUE), TagReportController.detail);
router.post('/events/:eventId/tags/:walletId/deactivate', requireTicketsPermission(TicketsPermission.MANAGE_ACCESS), TagAdminController.deactivate);
router.post('/events/:eventId/tags/:walletId/reissue', requireTicketsPermission(TicketsPermission.MANAGE_ACCESS), TagAdminController.reissue);
router.post('/events/:eventId/tags/:walletId/refund', requireTicketsPermission(TicketsPermission.REFUND_TICKET), TagAdminController.refund);

router.get('/events/:eventId/stock/board', requireTicketsPermission(TicketsPermission.VIEW_REVENUE), eventScope('params', { requireCashless: true }), StockReportController.board);
router.get('/events/:eventId/stock/reconciliation', requireTicketsPermission(TicketsPermission.VIEW_REVENUE), eventScope('params', { requireCashless: true }), StockReportController.reconciliation);
// Registered BEFORE the bare path would ever be reached with a ".pdf" suffix —
// Express matches literally, so the two are distinct routes, not one with an
// extension. Same guard as the JSON view: the PDF exposes nothing extra.
router.get('/events/:eventId/stock/reconciliation.pdf', requireTicketsPermission(TicketsPermission.VIEW_REVENUE), eventScope('params', { requireCashless: true }), StockReportController.reconciliationPdf);
router.get('/events/:eventId/stock/dashboard', requireTicketsPermission(TicketsPermission.VIEW_REVENUE), eventScope('params', { requireCashless: true }), StockReportController.dashboard);
router.get('/events/:eventId/stock/movements', requireTicketsPermission(TicketsPermission.VIEW_REVENUE), eventScope('params', { requireCashless: true }), StockReportController.movements);

/**
 * The organizer's Tables view (task 13) — a waiter opens a table, adds items
 * from several stalls, and settles against an NFC tag; this is the read-only
 * rollup: what is still open, what was settled, and what walked out unpaid.
 * requireSuperAdminOrPermission, NOT the bare requireTicketsPermission above:
 * a super-admin token carries an EMPTY permissions array, and gating a
 * revenue view on the bare check is the defect fixed in 5b4820c. Ownership
 * (own cashless event only, platform staff exempted) is enforced in the
 * controller via the shared loadOwnedCashlessEvent guard.
 */
router.get('/events/:eventId/tables', requireSuperAdminOrPermission(TicketsPermission.VIEW_REVENUE), TableReportController.list);

/**
 * Cashless Stock/Inventory — organiser manages the product catalogue and
 * loads per-bar stock (design 2026-08-12, Slice 1). MANAGE_STOCK gate, then
 * eventScope enforces event ownership; the handlers are shared with
 * /api/tickets/venue/*. PATCH /products/:id has no :eventId — the handler
 * derives the scope from the product's own event (resolveDocScope).
 */
router.post('/events/:eventId/products', requireTicketsPermission(TicketsPermission.MANAGE_STOCK), eventScope('params'), StockAdminController.createProduct);
router.get('/events/:eventId/products', requireTicketsPermission(TicketsPermission.MANAGE_STOCK), eventScope('params'), StockAdminController.listProducts);
router.patch('/products/:id', requireTicketsPermission(TicketsPermission.MANAGE_STOCK), StockAdminController.updateProduct);
router.post('/events/:eventId/stock/receive', requireTicketsPermission(TicketsPermission.MANAGE_STOCK), eventScope('params'), StockAdminController.receiveStock);
router.patch('/events/:eventId/stock/threshold', requireTicketsPermission(TicketsPermission.MANAGE_STOCK), eventScope('params'), StockAdminController.setThreshold);
router.post('/events/:eventId/stock/transfer', requireTicketsPermission(TicketsPermission.MANAGE_STOCK), eventScope('params'), StockAdminController.transferStock);
router.post('/events/:eventId/stock/count', requireTicketsPermission(TicketsPermission.MANAGE_STOCK), eventScope('params'), StockAdminController.recordCount);
router.get('/events/:eventId/stock/allocations', requireTicketsPermission(TicketsPermission.MANAGE_STOCK), eventScope('params'), StockAdminController.listAllocations);
router.put('/events/:eventId/stock/allocations', requireTicketsPermission(TicketsPermission.MANAGE_STOCK), eventScope('params'), StockAdminController.setAllocations);

/**
 * Event Menu — organiser manages the bar/vendor preorder catalogue shown on
 * the public event page's "Menu" tab, and reviews incoming preorders.
 * MANAGE_MENU gate + event-ownership enforced in the controller.
 */
router.post('/events/:eventId/menu-items', requireTicketsPermission(TicketsPermission.MANAGE_MENU), MenuAdminController.createItem);
router.get('/events/:eventId/menu-items', requireTicketsPermission(TicketsPermission.MANAGE_MENU), MenuAdminController.listItems);
router.patch('/menu-items/:id', requireTicketsPermission(TicketsPermission.MANAGE_MENU), MenuAdminController.updateItem);
router.delete('/menu-items/:id', requireTicketsPermission(TicketsPermission.MANAGE_MENU), MenuAdminController.deleteItem);
router.get('/events/:eventId/menu-orders', requireTicketsPermission(TicketsPermission.MANAGE_MENU), MenuAdminController.listOrders);
router.patch('/menu-orders/:id', requireTicketsPermission(TicketsPermission.MANAGE_MENU), MenuAdminController.updateOrderFulfillment);
// QR-based collection scanner: looks up/confirms by the human-readable orderId
// (not the Mongo _id) that the buyer's QR code encodes.
router.post('/menu-orders/scan', requireTicketsPermission(TicketsPermission.MANAGE_MENU), MenuAdminController.lookupOrderByCode);
router.post('/menu-orders/collect', requireTicketsPermission(TicketsPermission.MANAGE_MENU), MenuAdminController.collectOrder);

// Super Admin removal and credential viewing for event staff.
router.delete('/merchants/:id', requireSuperAdmin, deleteEventResource(Merchant, true));
router.delete('/cashiers/:id', requireSuperAdmin, deleteEventResource(Cashier));
router.delete('/waiters/:id', requireSuperAdmin, deleteEventResource(Waiter));
router.delete('/gate-operators/:id', requireSuperAdmin, deleteEventResource(GateOperator));
router.delete('/merchant-operators/:id', requireSuperAdmin, deleteEventResource(MerchantOperator));
router.post('/cashiers/:id/reveal-pin', requireSuperAdmin, revealEventOperatorPin(Cashier));
router.post('/waiters/:id/reveal-pin', requireSuperAdmin, revealEventOperatorPin(Waiter));
router.post('/gate-operators/:id/reveal-pin', requireSuperAdmin, revealEventOperatorPin(GateOperator));
router.post('/merchant-operators/:id/reveal-pin', requireSuperAdmin, revealEventOperatorPin(MerchantOperator));

export default router;
