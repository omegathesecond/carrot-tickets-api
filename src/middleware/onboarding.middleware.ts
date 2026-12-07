import { Request, Response, NextFunction } from 'express';
import { authenticateTickets } from '@middleware/ticketsAuth.middleware';
import { resolveActorFromRequest, isActorAuthorOf } from '@utils/socialActor.util';
import { OnboardingService } from '@services/onboarding.service';
import { ApiResponseUtil } from '@utils/apiResponse.util';
import { Update } from '@models/update.model';
import { Vendor } from '@models/vendor.model';
import { OperatorType } from '@interfaces/vendor.interface';
import { HEX24 } from '@utils/controllerHelpers.util';

/** Applied before API routers so public/optional-auth reads cannot bypass the
 * signed-in account's requirements. Writes, account recovery, checkout and
 * onboarding reads remain available. Profile permission is independent of browse. */
export async function enforceOnboarding(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (!['GET', 'HEAD'].includes(req.method) || !req.headers.authorization) return next();
  // Express routes are case-insensitive and decode path parameters. Match
  // that behavior so casing or percent encoding cannot bypass the guard.
  let path: string;
  try { path = decodeURIComponent(req.path).toLowerCase().replace(/\/+$/, ''); }
  catch (error) { next(error); return; }
  const profile = path.match(/^\/api\/(?:tickets\/social\/users|social\/users|public\/organizers|public\/services)\/([^/]+)(?:\/reviews)?$/);
  const author = path.match(/^\/api\/public\/updates\/by\/(buyer|vendor)\/([^/]+)$/);
  const organizerProfile = /^\/api\/public\/organizers\/[^/]+(?:\/reviews)?$/.test(path);
  const userProfile = profile && !organizerProfile && !['search'].includes(profile[1]!);
  const browse = /^\/api\/public\/(events|calendar|activity|activity-feed|trending|topics|question-events|questions|feed|updates|weekend-recaps|whats-hot|whats-hot-rankings|services)(\/|$)/.test(path)
    || /^\/api\/(?:tickets\/)?social\/(recommendations|nearby|stories|users\/search|me\/following\/events|plans|weekend)(\/|$)/.test(path)
    || /^\/api\/(marketplace|community)(\/|$)/.test(path);
  if (!userProfile && !author && !browse) return next();
  // Buyers must be able to find an event, read its ticket/menu details and
  // complete checkout without qualifying for the separate social features.
  const ticketingRead = /^\/api\/public\/(events(?:\/[^/]+(?:\/(menu|reviews|share-earn))?)?|calendar|activity)$/.test(path)
    || /^\/api\/(?:tickets\/)?social\/me\/following\/events$/.test(path);
  if (ticketingRead) return next();
  // Event community views and their channels are scoped to an event. The
  // community handlers still enforce their own authentication and membership.
  const eventCommunityRead = /^\/api\/community\/[a-f0-9]{24}(?:\/(?:members|questions))?$/.test(path)
    || /^\/api\/community\/channels\/[a-f0-9]{24}\/(?:messages|pins)$/.test(path);
  if (eventCommunityRead) return next();
  // Ticket preparation is a recovery flow, not a platform browse surface.
  if (/^\/api\/public\/events\/[^/]+\/(preparation|companions)(\/|$)/.test(path)) return next();
  await authenticateTickets(req, res, async (authError?: unknown) => {
    if (authError) return next(authError);
    try {
      const actor = await resolveActorFromRequest(req);
      if (!actor) { ApiResponseUtil.unauthorized(res, 'Please sign in first'); return; }
      // Organizer posts are part of the public organizer profile.
      if (author?.[1] === 'vendor' && HEX24.test(author[2]!)) {
        const vendor = await Vendor.findById(author[2]).select('operatorType').lean();
        if (vendor && [OperatorType.EVENTS, OperatorType.BOTH].includes(vendor.operatorType ?? OperatorType.EVENTS)) return next();
      }
      const status = await OnboardingService.status(actor);
      if (userProfile || author) {
        const target = decodeURIComponent((profile?.[1] ?? author?.[2])!);
        const own = author
          ? author[1] === actor.type && target === actor.id
          : path.includes('/social/users/')
            ? actor.type === 'buyer' && (target === actor.id || target.toLowerCase() === status.username?.toLowerCase())
            : actor.type === 'vendor' && target === actor.id;
        if (own) return next();
        if (!status.canViewProfiles) {
          ApiResponseUtil.error(res, 'Upload at least 3 images or videos to view other users’ profiles', 403, 'MEDIA_REQUIRED');
          return;
        }
      } else if (!status.canBrowse) {
        // The composer polls this read while uploaded videos are processing.
        // Keep owner recovery independent of follows; never exempt other posts
        // or nested browse surfaces (comments, etc.).
        const singleUpdate = path.match(/^\/api\/public\/updates\/([^/]+)$/);
        if (singleUpdate && HEX24.test(singleUpdate[1]!)) {
          const update = await Update.findById(singleUpdate[1]).select('authorType authorId').lean();
          if (update && isActorAuthorOf(update.authorType, update.authorId, actor)) return next();
        }
        ApiResponseUtil.error(res, 'Follow at least 10 Carrot users to browse the platform', 403, 'FOLLOWING_REQUIRED');
        return;
      }
      next();
    } catch (error) { next(error); }
  });
}
