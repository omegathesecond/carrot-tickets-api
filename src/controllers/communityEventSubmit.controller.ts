import { failWithHttpError } from '@utils/controllerHelpers.util';
import { multipartCrops, uploadMultipartImage } from '@services/multipartImage.service';
import { Request, Response } from 'express';
import { EventService } from '@services/event.service';
import { CommunityService } from '@services/community.service';
import { R2Service } from '@utils/r2.service';
import { ApiResponseUtil } from '@utils/apiResponse.util';
import { resolveBuyerFromRequest } from '@utils/buyerRequest.util';
import { createEventSchema } from '@validators/tickets.validator';
import { EventStatus } from '@interfaces/event.interface';

type UploadedFiles = { poster?: Express.Multer.File[]; media?: Express.Multer.File[] };

/**
 * Consumer self-listing: a signed-in buyer submits an event from the app. It
 * REUSES the organizer dashboard's creation path — same `createEventSchema`
 * validation, same `EventService.createEvent`, same `R2Service.uploadEventMedia`
 * — stamped with `submittedByBuyerId` (no vendor).
 *
 * Published IMMEDIATELY, no admin review. Approval exists to gate SELLING —
 * money, payouts and scanning — and a community listing sells nothing (ticket
 * tiers are refused below). Gating a calendar entry behind a human review queue
 * only means events go live after they've happened. Dashboard-created events,
 * which do sell, keep the DRAFT → PENDING_APPROVAL → PUBLISHED flow untouched
 * (see EventService.publishEvent).
 */
export class CommunityEventSubmitController {
  static async submit(req: Request, res: Response): Promise<any> {
    try {
      const buyer = await resolveBuyerFromRequest(req);
      if (!buyer) return ApiResponseUtil.unauthorized(res, 'Please sign in to list an event');

      const body: Record<string, unknown> = { ...req.body };

      if (typeof body['eventLocation'] === 'string') {
        try { body['eventLocation'] = JSON.parse(body['eventLocation']); }
        catch { return ApiResponseUtil.error(res, 'Invalid event coordinates', 400); }
      }

      // Community self-listings are LISTINGS, not hosted events: they put the
      // event on the feed/calendar and nothing more. Selling through Carrot
      // requires a real organizer account (payouts, scanning, settlement), so
      // ticket tiers are refused here outright rather than quietly dropped —
      // a caller that asked to sell must be told it did not happen, and where
      // to go instead. The current app never sends this field.
      if (body['ticketTypes'] != null && body['ticketTypes'] !== '' && body['ticketTypes'] !== '[]') {
        return ApiResponseUtil.error(
          res,
          'Community listings cannot sell tickets. Create your event on the organizer dashboard to sell tickets on Carrot.',
          400,
        );
      }
      delete body['ticketTypes'];
      // URLs are set from the uploaded files below, never trusted from the body.
      delete body['posterUrl'];
      delete body['galleryImages'];
      delete body['thumbnailUrl'];
      delete body['posterCrops'];
      delete body['mediaCrops'];

      const { error, value } = createEventSchema.validate(body);
      if (error) {
        return ApiResponseUtil.error(res, error.details[0]?.message || 'Validation error', 400);
      }

      const files = (req.files as UploadedFiles) || {};
      const posterFile = files.poster?.[0];
      if (!posterFile) {
        return ApiResponseUtil.error(res, 'An event poster image is required', 400);
      }

      // Same creation logic the dashboard uses — just buyer-submitted. Created
      // as a DRAFT and flipped to PUBLISHED only after the media lands: an
      // upload failure below must not leave a posterless event sitting live on
      // the feed (it stays an invisible draft, and the caller gets the error).
      const event = await EventService.createEvent({
        ...value,
        submittedByBuyerId: String(buyer._id),
        status: EventStatus.DRAFT,
      });

      const poster = await uploadMultipartImage(posterFile, R2Service.getEventMediaFolder(String(event._id), 'poster'), multipartCrops(req.body, 'poster', 1)[0]);
      event.posterUrl = poster.high.url;
      const mediaFiles = files.media ?? [];
      const crops = multipartCrops(req.body, 'media', mediaFiles.length);
      const urls: string[] = [];
      for (const [index, file] of mediaFiles.entries()) {
        const asset = await uploadMultipartImage(file, R2Service.getEventMediaFolder(String(event._id), 'gallery'), crops[index]);
        urls.push(asset.high.url);
      }
      event.galleryImages = urls;
      // The Community tab is the event page's default tab, so the community
      // must exist the moment the event goes live — same rule as the admin
      // publish path in EventService, and the reason it runs BEFORE the status
      // commit. A listing has no organizer, hence the null vendor.
      await CommunityService.ensureForEvent(String(event._id), null);

      // Live now — no admin review for a listing that sells nothing.
      event.status = EventStatus.PUBLISHED;
      await event.save();

      return ApiResponseUtil.created(res, event, 'Your event is live.');
    } catch (error: any) {
      console.error('Community event submit error:', error);
      return failWithHttpError(res, error, 'Failed to submit event');
    }
  }
}
