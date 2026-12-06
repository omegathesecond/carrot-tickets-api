import { Request, Response } from 'express';
import { resolveActorFromRequest } from '@utils/socialActor.util';
import { resolveBuyerFromRequest } from '@/utils/buyerRequest.util';
import { ApiResponseUtil } from '@utils/apiResponse.util';
import { failWithHttpError } from '@utils/controllerHelpers.util';
import { SavedContentService } from '@services/savedContent.service';
import { UpdateService } from '@services/update.service';
import { buildEventCards } from '@services/eventCards.service';
import { GoingService } from '@services/going.service';
import { CalendarService } from '@services/calendar.service';
import { FollowService } from '@services/follow.service';
import { SuggestionsService, suggestedPerson, ONBOARDING_CATEGORIES, OnboardingCategory } from '@services/suggestions.service';
import { NearbyService } from '@services/nearby.service';
import { RecommendationsService } from '@services/recommendations.service';
import { MeetupService } from '@services/meetup.service';
import { DmEligibilityService } from '@services/dmEligibility.service';
import { Event } from '@models/event.model';
import { EventStatus } from '@interfaces/event.interface';
import { notEndedFilter } from '@utils/eventVisibility.util';
import { parseSeed } from '@utils/seededShuffle.util';

export class ConsumerReadsController {
  static async onboardingPeople(req: Request, res: Response): Promise<any> {
    try {
      const actor = await resolveActorFromRequest(req);
      if (!actor) return ApiResponseUtil.unauthorized(res, 'Please sign in first');
      const category = req.query.category;
      if (!ONBOARDING_CATEGORIES.includes(category as OnboardingCategory)) return ApiResponseUtil.error(res, 'Choose users, organizers, providers or venues', 400);
      const options = ConsumerReadsController.parsePageLimit(req);
      if (options.seed === undefined) return ApiResponseUtil.error(res, 'A suggestion seed is required', 400);
      return ApiResponseUtil.success(res, await SuggestionsService.onboardingPeople(actor, { ...options, category: category as OnboardingCategory }));
    } catch (error: any) {
      return failWithHttpError(res, error, 'Failed to load suggestions');
    }
  }

  static async suggestedAccounts(req: Request, res: Response): Promise<any> {
    try {
      const actor = await resolveActorFromRequest(req);
      if (!actor) return ApiResponseUtil.unauthorized(res, 'Please sign in first');
      const category = req.query.category as OnboardingCategory;
      if (!ONBOARDING_CATEGORIES.includes(category)) return ApiResponseUtil.error(res, 'Choose users, organizers, providers or venues', 400);
      const options = ConsumerReadsController.parsePageLimit(req);
      if (options.seed === undefined) return ApiResponseUtil.error(res, 'A suggestion seed is required', 400);
      return ApiResponseUtil.success(res, await SuggestionsService.suggestedAccounts(actor, { ...options, category }));
    } catch (error: any) { return failWithHttpError(res, error, 'Failed to load suggestions'); }
  }

  /** GET /api/social/me/saved */
  static async mySaved(req: Request, res: Response): Promise<any> {
    try {
      const buyer = await resolveBuyerFromRequest(req);
      if (!buyer) return ApiResponseUtil.unauthorized(res, 'Please sign in first');
      const actor = { type: 'buyer' as const, id: String(buyer._id) };
      const [savedUpdateDocs, savedEventIds] = await Promise.all([
        SavedContentService.listSavedUpdates(actor.id),
        SavedContentService.savedEventIds(actor.id),
      ]);
      const [updates, events] = await Promise.all([
        UpdateService.buildUpdateSlides(savedUpdateDocs, actor),
        buildEventCards(savedEventIds, actor),
      ]);
      return ApiResponseUtil.success(res, { updates, events });
    } catch (error: any) {
      return failWithHttpError(res, error, 'Failed to load saved items');
    }
  }

  /** GET /api/social/me/going — events the buyer joined the community of, or holds a live ticket for. */
  static async myGoing(req: Request, res: Response): Promise<any> {
    try {
      const buyer = await resolveBuyerFromRequest(req);
      if (!buyer) return ApiResponseUtil.unauthorized(res, 'Please sign in first');
      const ids = await GoingService.goingEventIds(buyer);
      const events = await buildEventCards(ids, { type: 'buyer', id: String(buyer._id) });
      return ApiResponseUtil.success(res, { events });
    } catch (error: any) {
      return failWithHttpError(res, error, 'Failed to load your events');
    }
  }

  /** GET /api/social/me/calendar?year= — going + saved events in `year`, grouped by month. */
  static async myCalendar(req: Request, res: Response): Promise<any> {
    try {
      const buyer = await resolveBuyerFromRequest(req);
      if (!buyer) return ApiResponseUtil.unauthorized(res, 'Please sign in first');
      const year = Number(req.query['year']) || new Date().getUTCFullYear();
      const { monthCounts, eventIds } = await CalendarService.forYear(buyer, year);
      const events = await buildEventCards(eventIds, { type: 'buyer', id: String(buyer._id) });
      return ApiResponseUtil.success(res, { monthCounts, events });
    } catch (error: any) {
      return failWithHttpError(res, error, 'Failed to load your calendar');
    }
  }

  /** GET /api/social/me/following/events — upcoming published events by organizers the buyer follows. */
  static async myFollowingEvents(req: Request, res: Response): Promise<any> {
    try {
      const buyer = await resolveBuyerFromRequest(req);
      if (!buyer) return ApiResponseUtil.unauthorized(res, 'Please sign in first');
      const vendorIds = await FollowService.followingIds(String(buyer._id), 'organizer');
      let events: any[] = [];
      if (vendorIds.length) {
        const rows = await Event.find({ vendorId: { $in: vendorIds }, status: EventStatus.PUBLISHED, ...notEndedFilter() })
          .sort({ eventDate: 1 })
          .select('_id');
        events = await buildEventCards(rows.map((e) => String(e._id)), { type: 'buyer', id: String(buyer._id) });
      }
      return ApiResponseUtil.success(res, { events });
    } catch (error: any) {
      return failWithHttpError(res, error, 'Failed to load followed events');
    }
  }

  /** Shared page/limit parsing for the two suggestions endpoints below —
   *  same convention as AdminUsersController.listUsers. */
  private static parsePageLimit(req: Request): { page: number; limit: number; seed: number | undefined } {
    const page = Math.max(1, parseInt(String(req.query['page'] ?? '1'), 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(String(req.query['limit'] ?? '20'), 10) || 20));
    return { page, limit, seed: parseSeed(req.query['seed']) };
  }

  /** GET /api/social/suggestions/people?page=&limit= — "people you may know". */
  static async suggestedPeople(req: Request, res: Response): Promise<any> {
    try {
      const buyer = await resolveBuyerFromRequest(req);
      if (!buyer) return ApiResponseUtil.unauthorized(res, 'Please sign in first');
      const { page, limit, seed } = ConsumerReadsController.parsePageLimit(req);
      const rows = await SuggestionsService.peopleYouMayKnow({ type: 'buyer', id: String(buyer._id) }, { page, limit, seed });
      const data = rows.map(({ buyer, mutualCount }) => suggestedPerson(buyer, mutualCount));
      return ApiResponseUtil.success(res, data);
    } catch (error: any) {
      return failWithHttpError(res, error, 'Failed to load suggestions');
    }
  }

  /** GET /api/social/suggestions/organizers?page=&limit= — "organizers to follow". */
  static async suggestedOrganizers(req: Request, res: Response): Promise<any> {
    try {
      const buyer = await resolveBuyerFromRequest(req);
      if (!buyer) return ApiResponseUtil.unauthorized(res, 'Please sign in first');
      const { page, limit, seed } = ConsumerReadsController.parsePageLimit(req);
      const rows = await SuggestionsService.organizersToFollow({ type: 'buyer', id: String(buyer._id) }, { page, limit, seed });
      const data = rows.map(({ vendor: v, eventCount, followerCount, isFollowing }) => ({
        id: String(v._id),
        businessName: v.businessName,
        logoUrl: v.logoUrl ?? null,
        location: v.address?.city ?? null,
        eventCount,
        followerCount,
        isFollowing,
      }));
      return ApiResponseUtil.success(res, data);
    } catch (error: any) {
      return failWithHttpError(res, error, 'Failed to load organizer suggestions');
    }
  }

  /** GET /api/social/nearby/people?lat=&lng=&radiusKm= — buyers who opted into
   *  location sharing, near the viewer's current position. `currentEvent`
   *  stays null in v1 — no "what event are they at right now" signal yet. */
  static async nearbyPeople(req: Request, res: Response): Promise<any> {
    try {
      const buyer = await resolveBuyerFromRequest(req);
      if (!buyer) return ApiResponseUtil.unauthorized(res, 'Please sign in first');

      const lat = Number(req.query['lat']);
      const lng = Number(req.query['lng']);
      if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
        return ApiResponseUtil.error(res, 'lat must be a number between -90 and 90', 400);
      }
      if (!Number.isFinite(lng) || lng < -180 || lng > 180) {
        return ApiResponseUtil.error(res, 'lng must be a number between -180 and 180', 400);
      }
      const radiusKm = NearbyService.resolveRadiusKm(req.query['radiusKm']);

      const rows = await NearbyService.nearbyPeople({ type: 'buyer', id: String(buyer._id) }, lat, lng, radiusKm);
      const statusMap = await MeetupService.outgoingStatusMap(
        String(buyer._id),
        rows.map((r) => r.id)
      );
      const dmable = await DmEligibilityService.canDmMap(String(buyer._id), rows.map((r) => r.id));
      const people = rows.map((r) => {
        const m = statusMap.get(r.id);
        return {
          id: r.id,
          name: r.name,
          username: r.username,
          avatarUrl: r.avatarUrl,
          bio: r.bio,
          city: null,
          distanceKm: Math.round((r.distanceMeters / 1000) * 10) / 10,
          online: r.online,
          mutualCount: r.mutualCount,
          currentEvent: null,
          meetupStatus: m ? m.status : 'none',
          meetupRequestId: m ? m.id : null,
          canDm: dmable.has(r.id),
        };
      });
      return ApiResponseUtil.success(res, { people });
    } catch (error: any) {
      return failWithHttpError(res, error, 'Failed to load nearby people');
    }
  }

  /** GET /api/social/recommendations — "because you saved X" (v1: same-organizer + soonest-upcoming). */
  static async recommendations(req: Request, res: Response): Promise<any> {
    try {
      const buyer = await resolveBuyerFromRequest(req);
      if (!buyer) return ApiResponseUtil.unauthorized(res, 'Please sign in first');
      const seed = parseSeed(req.query['seed']);
      const { basisEvent, eventIds } = await RecommendationsService.forViewer({ type: 'buyer', id: String(buyer._id) }, { seed });
      const events = await buildEventCards(eventIds, { type: 'buyer', id: String(buyer._id) });
      return ApiResponseUtil.success(res, { basisEvent, events });
    } catch (error: any) {
      return failWithHttpError(res, error, 'Failed to load recommendations');
    }
  }
}
