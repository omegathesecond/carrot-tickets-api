import { resolveBuyerFromRequest } from '@utils/buyerRequest.util';
import { toBuyerSummary } from '@utils/buyerSummary.util';
import { Request, Response } from 'express';
import { ApiResponseUtil } from '@utils/apiResponse.util';
import { resolveWeekendParticipant } from '@utils/planParticipant.util';
import { failWithHttpError } from '@utils/controllerHelpers.util';
import { WeekendService } from '@services/weekend.service';

const FEED_LIMIT_DEFAULT = 10;
const FEED_LIMIT_MAX = 24;
const SEE_ALL_LIMIT_DEFAULT = 20;
const SEE_ALL_LIMIT_MAX = 30;

function parseLimit(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return FEED_LIMIT_DEFAULT;
  return Math.min(FEED_LIMIT_MAX, Math.floor(n));
}

function parseSeeAllLimit(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return SEE_ALL_LIMIT_DEFAULT;
  return Math.min(SEE_ALL_LIMIT_MAX, Math.floor(n));
}

function parseExcludeIds(raw: unknown): string[] {
  if (!raw) return [];
  return String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export class WeekendController {
  static async participant(req: Request, res: Response): Promise<any> {
    try {
      const participant = await resolveWeekendParticipant(req);
      if (!participant) return ApiResponseUtil.unauthorized(res, 'Please sign in first');
      return ApiResponseUtil.success(res, toBuyerSummary(participant));
    } catch (error) {
      return failWithHttpError(res, error, 'Failed to load your weekend identity');
    }
  }

  static async profilePlans(req: Request, res: Response): Promise<any> {
    try {
      const viewer = await resolveWeekendParticipant(req);
      const cards = await WeekendService.getProfilePlans(viewer, String(req.params['username'] || ''));
      return ApiResponseUtil.success(res, { cards });
    } catch (error: any) {
      return failWithHttpError(res, error, 'Failed to load weekend posts');
    }
  }

  /** GET /api/social/weekend/me */
  static async getMine(req: Request, res: Response): Promise<any> {
    try {
      const buyer = await resolveBuyerFromRequest(req);
      if (!buyer) return ApiResponseUtil.unauthorized(res, 'Please sign in first');
      const status = await WeekendService.getOwnStatus(buyer);
      return ApiResponseUtil.success(res, { status });
    } catch (error: any) {
      return failWithHttpError(res, error, 'Failed to load your weekend status');
    }
  }

  /** PUT /api/social/weekend/me */
  static async upsertMine(req: Request, res: Response): Promise<any> {
    try {
      const buyer = await resolveBuyerFromRequest(req);
      if (!buyer) return ApiResponseUtil.unauthorized(res, 'Please sign in first');
      const status = await WeekendService.upsertStatus(buyer, req.body || {});
      return ApiResponseUtil.success(res, { status }, 'Weekend status updated');
    } catch (error: any) {
      return failWithHttpError(res, error, 'Failed to update your weekend status');
    }
  }

  /** POST /api/social/weekend/media — presign an R2 upload for the "Add
   *  photo or video" field on the My Weekend form (image only for now). */
  static async requestMediaUpload(req: Request, res: Response): Promise<any> {
    try {
      const buyer = await resolveBuyerFromRequest(req);
      if (!buyer) return ApiResponseUtil.unauthorized(res, 'Please sign in first');
      const contentType = String(req.body?.contentType || '');
      const result = await WeekendService.presignMediaUpload(contentType, buyer, req.body?.crop);
      return ApiResponseUtil.success(res, result);
    } catch (error: any) {
      return failWithHttpError(res, error, 'Failed to prepare photo upload');
    }
  }

  /** DELETE /api/social/weekend/me */
  static async removeMine(req: Request, res: Response): Promise<any> {
    try {
      const buyer = await resolveBuyerFromRequest(req);
      if (!buyer) return ApiResponseUtil.unauthorized(res, 'Please sign in first');
      await WeekendService.removeStatus(buyer);
      return ApiResponseUtil.success(res, { ok: true }, 'Weekend status removed');
    } catch (error: any) {
      return failWithHttpError(res, error, 'Failed to remove your weekend status');
    }
  }

  /** POST /api/social/weekend/plans/media — presign an R2 upload for one item
   *  of the "+Add" plan composer's media set (image or video). */
  static async presignPlanMedia(req: Request, res: Response): Promise<any> {
    try {
      const buyer = await resolveWeekendParticipant(req);
      if (!buyer) return ApiResponseUtil.unauthorized(res, 'Please sign in first');
      const contentType = String(req.body?.contentType || '');
      const result = await WeekendService.presignPlanMediaUpload(contentType, buyer, req.body?.crop);
      return ApiResponseUtil.success(res, result);
    } catch (error: any) {
      return failWithHttpError(res, error, 'Failed to prepare media upload');
    }
  }

  /** POST /api/social/weekend/plans — the "+Add" composer's Post action. */
  static async createPlan(req: Request, res: Response): Promise<any> {
    try {
      const buyer = await resolveWeekendParticipant(req);
      if (!buyer) return ApiResponseUtil.unauthorized(res, 'Please sign in first');
      const plan = await WeekendService.createPlan(buyer, req.body || {});
      return ApiResponseUtil.success(res, { plan }, 'Posted', 201);
    } catch (error: any) {
      return failWithHttpError(res, error, 'Failed to post your weekend plan');
    }
  }

  /** GET /api/social/weekend/plans/:id — edit-mode prefill for one plan. */
  static async getPlan(req: Request, res: Response): Promise<any> {
    try {
      const buyer = await resolveWeekendParticipant(req);
      if (!buyer) return ApiResponseUtil.unauthorized(res, 'Please sign in first');
      const plan = await WeekendService.getPlan(buyer, String(req.params['id'] || ''));
      return ApiResponseUtil.success(res, { plan });
    } catch (error: any) {
      return failWithHttpError(res, error, 'Failed to load that plan');
    }
  }

  /** PUT /api/social/weekend/plans/:id — the card's own "Edit" action. */
  static async updatePlan(req: Request, res: Response): Promise<any> {
    try {
      const buyer = await resolveWeekendParticipant(req);
      if (!buyer) return ApiResponseUtil.unauthorized(res, 'Please sign in first');
      const plan = await WeekendService.updatePlan(buyer, String(req.params['id'] || ''), req.body || {});
      return ApiResponseUtil.success(res, { plan }, 'Plan updated');
    } catch (error: any) {
      return failWithHttpError(res, error, 'Failed to update that plan');
    }
  }

  /** DELETE /api/social/weekend/plans/:id */
  static async removePlan(req: Request, res: Response): Promise<any> {
    try {
      const buyer = await resolveWeekendParticipant(req);
      if (!buyer) return ApiResponseUtil.unauthorized(res, 'Please sign in first');
      await WeekendService.removePlan(buyer, String(req.params['id'] || ''));
      return ApiResponseUtil.success(res, { ok: true }, 'Plan removed');
    } catch (error: any) {
      return failWithHttpError(res, error, 'Failed to remove that plan');
    }
  }

  /** GET /api/social/weekend/users/:username */
  static async getForUser(req: Request, res: Response): Promise<any> {
    try {
      const viewer = await resolveWeekendParticipant(req);
      const result = await WeekendService.getForViewer(viewer, String(req.params['username'] || ''));
      return ApiResponseUtil.success(res, result);
    } catch (error: any) {
      return failWithHttpError(res, error, 'Failed to load weekend status');
    }
  }

  static async plansNeedingMedia(req: Request, res: Response): Promise<any> {
    try {
      const viewer = await resolveWeekendParticipant(req);
      if (!viewer) return ApiResponseUtil.unauthorized(res, 'Please sign in first');
      const cards = await WeekendService.getOwnPlansNeedingMedia(viewer);
      return ApiResponseUtil.success(res, { cards });
    } catch (error) {
      return failWithHttpError(res, error, 'Failed to load plans needing media');
    }
  }

  /** GET /api/social/weekend/feed — "Who Has Plans This Weekend" */
  static async feed(req: Request, res: Response): Promise<any> {
    try {
      const viewer = await resolveWeekendParticipant(req);
      const cards = await WeekendService.getWhoHasPlansCards(viewer, parseLimit(req.query['limit']), parseExcludeIds(req.query['exclude']));
      return ApiResponseUtil.success(res, { cards });
    } catch (error: any) {
      return failWithHttpError(res, error, 'Failed to load weekend plans');
    }
  }

  /** GET /api/social/weekend/feed/all — the "Who Has Plans" See All page (cursor-paginated). */
  static async feedAll(req: Request, res: Response): Promise<any> {
    try {
      const viewer = await resolveWeekendParticipant(req);
      const cursor = req.query['cursor'] ? String(req.query['cursor']) : null;
      const { cards, nextCursor } = await WeekendService.getWhoHasPlansPage(viewer, cursor, parseSeeAllLimit(req.query['limit']));
      return ApiResponseUtil.success(res, { cards, nextCursor });
    } catch (error: any) {
      return failWithHttpError(res, error, 'Failed to load weekend plans');
    }
  }

  /** GET /api/social/weekend/feed/looking-for-plans */
  static async lookingForPlansFeed(req: Request, res: Response): Promise<any> {
    try {
      const viewer = await resolveWeekendParticipant(req);
      const cards = await WeekendService.getLookingForPlansCards(viewer, parseLimit(req.query['limit']), parseExcludeIds(req.query['exclude']));
      return ApiResponseUtil.success(res, { cards });
    } catch (error: any) {
      return failWithHttpError(res, error, 'Failed to load "looking for plans"');
    }
  }

  /** POST /api/social/weekend/requests */
  static async createRequest(req: Request, res: Response): Promise<any> {
    try {
      const buyer = await resolveBuyerFromRequest(req);
      if (!buyer) return ApiResponseUtil.unauthorized(res, 'Please sign in first');
      const result = await WeekendService.createRequest(buyer, req.body || {});
      return ApiResponseUtil.success(res, result, 'Request sent');
    } catch (error: any) {
      return failWithHttpError(res, error, 'Failed to send request');
    }
  }

  /** GET /api/social/weekend/requests?status= */
  static async listRequests(req: Request, res: Response): Promise<any> {
    try {
      const buyer = await resolveBuyerFromRequest(req);
      if (!buyer) return ApiResponseUtil.unauthorized(res, 'Please sign in first');
      const status = req.query['status'] ? String(req.query['status']) : undefined;
      const requests = await WeekendService.listRequests(buyer, status);
      return ApiResponseUtil.success(res, { requests });
    } catch (error: any) {
      return failWithHttpError(res, error, 'Failed to load requests');
    }
  }

  /** POST /api/social/weekend/requests/:id/accept */
  static async acceptRequest(req: Request, res: Response): Promise<any> {
    try {
      const buyer = await resolveBuyerFromRequest(req);
      if (!buyer) return ApiResponseUtil.unauthorized(res, 'Please sign in first');
      await WeekendService.respondToRequest(buyer, String(req.params['id'] || ''), true);
      return ApiResponseUtil.success(res, { status: 'accepted' }, 'Accepted');
    } catch (error: any) {
      return failWithHttpError(res, error, 'Failed to accept request');
    }
  }

  /** POST /api/social/weekend/requests/:id/decline */
  static async declineRequest(req: Request, res: Response): Promise<any> {
    try {
      const buyer = await resolveBuyerFromRequest(req);
      if (!buyer) return ApiResponseUtil.unauthorized(res, 'Please sign in first');
      await WeekendService.respondToRequest(buyer, String(req.params['id'] || ''), false);
      return ApiResponseUtil.success(res, { status: 'declined' }, 'Declined');
    } catch (error: any) {
      return failWithHttpError(res, error, 'Failed to decline request');
    }
  }

  /** DELETE /api/social/weekend/requests/:id */
  static async cancelRequest(req: Request, res: Response): Promise<any> {
    try {
      const buyer = await resolveBuyerFromRequest(req);
      if (!buyer) return ApiResponseUtil.unauthorized(res, 'Please sign in first');
      await WeekendService.cancelRequest(buyer, String(req.params['id'] || ''));
      return ApiResponseUtil.success(res, { ok: true }, 'Request cancelled');
    } catch (error: any) {
      return failWithHttpError(res, error, 'Failed to cancel request');
    }
  }
}
