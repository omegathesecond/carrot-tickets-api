import { Router, Request } from 'express';
import { authenticateBuyerOrOrganizer, optionalTicketsAuth } from '@middleware/ticketsAuth.middleware';
import { requireProfilePhoto } from '@middleware/requirePhoto.middleware';
import { resolveActorFromRequest, SocialActor } from '@utils/socialActor.util';
import { resolveBuyerFromRequest } from '@utils/buyerRequest.util';
import { assertNotSuspended } from '@utils/socialSuspension.util';
import { ApiResponseUtil } from '@utils/apiResponse.util';
import { HttpError } from '@utils/httpError.util';
import { asyncHandler, hexId } from '@utils/controllerHelpers.util';
import { BuyerAuthService } from '@services/buyerAuth.service';
import { categories } from './profile';
import {
  Booking,
  clientScope,
  requestBooking,
  respond,
  reviewBooking,
  replyToReview,
  today,
} from './bookings';
import { availability, directory, findArtist, library, link, profile, saveDetails } from './service';

const router = Router();
function id(value: unknown) {
  const result = hexId(value);
  if (!result) throw new HttpError(400, 'Invalid identifier');
  return result;
}
const cursor = (req: Request) => (req.query['before'] === undefined ? undefined : id(req.query['before']));
const action = (fn: (req: Request) => Promise<unknown>) =>
  asyncHandler(async (req, res) => {
    try {
      return ApiResponseUtil.success(res, (await fn(req)) ?? {});
    } catch (error: any) {
      if (error instanceof HttpError) return ApiResponseUtil.error(res, error.message, error.statusCode);
      if (error.code === 11000)
        return ApiResponseUtil.error(res, 'This account, request or date is already taken.', 409);
      throw error;
    }
  });
const member = (fn: (req: Request, actor: SocialActor) => Promise<unknown>) =>
  action(async (req) => {
    const actor = await resolveActorFromRequest(req);
    if (!actor) throw new HttpError(403, 'Member account required');
    if (actor.type === 'vendor' && (req as any).ticketsUser.userType !== 'vendor')
      throw new HttpError(403, 'Business owner required');
    if (req.method !== 'GET') {
      if (actor.type === 'buyer') {
        const buyer = await resolveBuyerFromRequest(req);
        if (!buyer) throw new HttpError(403, 'Account unavailable');
        assertNotSuspended(buyer);
      }
    }
    return fn(req, actor);
  });
const owner = (fn: (req: Request, artist: string) => Promise<unknown>) =>
  member(async (req, actor) => {
    if (actor.type !== 'buyer' || (req as any).ticketsUser.role !== 'entertainer')
      throw new HttpError(403, 'Entertainer account required');
    return fn(req, actor.id);
  });
router.get(
  '/categories',
  action(async () => categories),
);
router.post(
  '/register',
  action((req) => BuyerAuthService.registerEntertainer(req.body)),
);
router.get(
  '/',
  action((req) => {
    const category = req.query['category'];
    if (category !== undefined && (typeof category !== 'string' || !categories.includes(category as typeof categories[number])))
      throw new HttpError(400, 'Invalid category');
    return directory(cursor(req), category as string | undefined);
  }),
);
router.get(
  '/profile/:id',
  optionalTicketsAuth,
  action(async (req) => {
    const actor = await resolveActorFromRequest(req);
    return profile(await findArtist(id(req.params['id']), actor), actor);
  }),
);
router.use(authenticateBuyerOrOrganizer);
router.get(
  '/me',
  owner(async (_req, artist) => {
    const actor = { type: 'buyer' as const, id: artist };
    return profile(await findArtist(artist, actor, true), actor, true);
  }),
);
router.get(
  '/me/library',
  owner((req, artist) => library(artist, req.query['before'])),
);
router.get(
  '/requests',
  member(async (_req, actor) => ({
    today: today(),
    sent: await Booking.find(clientScope(actor)).populate('artist', 'name').sort({ date: -1 }).lean(),
    received: actor.type === 'buyer' ? await Booking.find({ artist: actor.id }).sort({ date: -1 }).lean() : [],
  })),
);
router.patch(
  '/me',
  owner((req, artist) => saveDetails(artist, req.body)),
);
router.patch(
  '/me/availability',
  owner((req, artist) => availability(artist, req.body)),
);
const change = owner((req, artist) =>
  link(artist, String(req.params['kind']), id(req.params['id']), req.method === 'DELETE'),
);
router.put('/me/:kind/:id', change);
router.delete('/me/:kind/:id', change);
router.use(requireProfilePhoto);
router.post(
  '/profile/:id/requests',
  member(async (req, actor) => {
    const artist = id(req.params['id']);
    await findArtist(artist, actor);
    return requestBooking(artist, actor, req.body);
  }),
);
router.patch(
  '/requests/:id',
  owner((req, artist) => respond(artist, id(req.params['id']), req.body)),
);
router.post(
  '/requests/:id/review',
  member((req, actor) => reviewBooking(actor, id(req.params['id']), req.body)),
);
router.patch(
  '/requests/:id/reply',
  owner((req, artist) => replyToReview(artist, id(req.params['id']), req.body)),
);
export default router;
