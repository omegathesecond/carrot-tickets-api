import { randomUUID } from 'crypto';
import sharp from 'sharp';
import { failWithHttpError } from '@utils/controllerHelpers.util';
import { multipartCrops, uploadMultipartImage } from '@services/multipartImage.service';
import { requireRouteParam } from '@utils/controllerHelpers.util';
import { Request, Response } from 'express';
import { ApiResponseUtil } from '@utils/apiResponse.util';
import { R2Service } from '@utils/r2.service';
import { Event } from '@models/event.model';
import { TicketsPermission } from '@interfaces/ticketsPermission.interface';
import { getScope } from '@middleware/tradingScope.middleware';

/**
 * MediaController - Handles event media uploads to Cloudflare R2
 *
 * Endpoints:
 * - POST /api/media/events/:eventId/poster - Upload event poster
 * - POST /api/media/events/:eventId/thumbnail - Upload event thumbnail
 * - POST /api/media/events/:eventId/gallery - Upload gallery images (multiple)
 * - POST /api/media/events/:eventId/qrcode - Upload QR code
 * - DELETE /api/media/events/:eventId - Delete media by URL
 * - GET /api/media/events/:eventId/list - List all media for an event
 */
export class MediaController {
  /**
   * Upload event poster
   * POST /api/media/events/:eventId/poster
   */
  static async uploadPoster(req: Request, res: Response): Promise<any> {
    try {
      const eventId = requireRouteParam(req, 'eventId');
      const ticketsUser = (req as any).ticketsUser;
      const file = req.file;

      if (!eventId) {
        return ApiResponseUtil.validationError(res, 'Event ID is required');
      }

      if (!file) {
        return ApiResponseUtil.validationError(res, 'No file uploaded');
      }

      // Verify event exists and belongs to vendor (or superadmin)
      const query: any = { _id: eventId };
      if (!ticketsUser.isSuperAdmin) {
        query.vendorId = ticketsUser.vendorId;
      }
      const event = await Event.findOne(query);
      if (!event) {
        return ApiResponseUtil.notFound(res, 'Event not found');
      }

      const asset = await uploadMultipartImage(file, R2Service.getEventMediaFolder(eventId, 'poster'), multipartCrops(req.body, 'poster', 1)[0]);
      const { key, url } = asset.high;

      // Update event with new poster URL
      event.posterUrl = url;
      await event.save();

      ApiResponseUtil.success(res, {
        event,
        media: { key, url, type: 'poster' }
      }, 'Poster uploaded successfully');
    } catch (error: any) {
      console.error('Upload poster error:', error);
      failWithHttpError(res, error, 'Failed to upload poster');
    }
  }

  /**
   * Upload event thumbnail
   * POST /api/media/events/:eventId/thumbnail
   */
  static async uploadThumbnail(req: Request, res: Response): Promise<any> {
    try {
      const eventId = requireRouteParam(req, 'eventId');
      const ticketsUser = (req as any).ticketsUser;
      const file = req.file;

      if (!eventId) {
        return ApiResponseUtil.validationError(res, 'Event ID is required');
      }

      if (!file) {
        return ApiResponseUtil.validationError(res, 'No file uploaded');
      }

      // Verify event exists and belongs to vendor (or superadmin)
      const query: any = { _id: eventId };
      if (!ticketsUser.isSuperAdmin) {
        query.vendorId = ticketsUser.vendorId;
      }
      const event = await Event.findOne(query);
      if (!event) {
        return ApiResponseUtil.notFound(res, 'Event not found');
      }

      const asset = await uploadMultipartImage(file, R2Service.getEventMediaFolder(eventId, 'thumbnail'), multipartCrops(req.body, 'thumbnail', 1)[0]);
      const { key, url } = asset.high;

      // Update event with new thumbnail URL
      event.thumbnailUrl = url;
      await event.save();

      ApiResponseUtil.success(res, {
        event,
        media: { key, url, type: 'thumbnail' }
      }, 'Thumbnail uploaded successfully');
    } catch (error: any) {
      console.error('Upload thumbnail error:', error);
      failWithHttpError(res, error, 'Failed to upload thumbnail');
    }
  }

  /**
   * Upload gallery images
   * POST /api/media/events/:eventId/gallery
   * Supports multiple files
   */
  static async uploadGalleryImages(req: Request, res: Response): Promise<any> {
    try {
      const eventId = requireRouteParam(req, 'eventId');
      const ticketsUser = (req as any).ticketsUser;
      const files = req.files as Express.Multer.File[];

      if (!eventId) {
        return ApiResponseUtil.validationError(res, 'Event ID is required');
      }

      if (!files || files.length === 0) {
        return ApiResponseUtil.validationError(res, 'No files uploaded');
      }

      // Verify event exists and belongs to vendor (or superadmin)
      const query: any = { _id: eventId };
      if (!ticketsUser.isSuperAdmin) {
        query.vendorId = ticketsUser.vendorId;
      }
      const event = await Event.findOne(query);
      if (!event) {
        return ApiResponseUtil.notFound(res, 'Event not found');
      }

      // Upload all images
      const uploadedUrls: string[] = [];
      const uploadResults: Array<{ key: string; url: string }> = [];

      const crops = multipartCrops(req.body, 'gallery', files.length);
      for (const [index, file] of files.entries()) {
        const asset = await uploadMultipartImage(file, R2Service.getEventMediaFolder(eventId, 'gallery'), crops[index]);
        uploadedUrls.push(asset.high.url);
        uploadResults.push({ key: asset.high.key, url: asset.high.url });
      }

      // Add URLs to gallery images array
      event.galleryImages = [...(event.galleryImages || []), ...uploadedUrls];
      await event.save();

      ApiResponseUtil.success(res, {
        event,
        media: { uploaded: uploadResults, type: 'gallery' }
      }, `${files.length} image(s) uploaded successfully`);
    } catch (error: any) {
      console.error('Upload gallery images error:', error);
      failWithHttpError(res, error, 'Failed to upload gallery images');
    }
  }

  /**
   * Upload QR code
   * POST /api/media/events/:eventId/qrcode
   */
  static async uploadQRCode(req: Request, res: Response): Promise<any> {
    try {
      const eventId = requireRouteParam(req, 'eventId');
      const ticketsUser = (req as any).ticketsUser;
      const file = req.file;

      if (!eventId) {
        return ApiResponseUtil.validationError(res, 'Event ID is required');
      }

      if (!file) {
        return ApiResponseUtil.validationError(res, 'No file uploaded');
      }

      // Verify event exists and belongs to vendor (or superadmin)
      const query: any = { _id: eventId };
      if (!ticketsUser.isSuperAdmin) {
        query.vendorId = ticketsUser.vendorId;
      }
      const event = await Event.findOne(query);
      if (!event) {
        return ApiResponseUtil.notFound(res, 'Event not found');
      }

      // Validate SVG without rasterizing the uploaded vector.
      if (file.mimetype === 'image/svg+xml') {
        const meta = await sharp(file.buffer, { limitInputPixels: 40_000_000, failOn: 'warning' }).metadata();
        if (meta.format !== 'svg' || !meta.width || !meta.height) throw new Error('Invalid QR artwork');
      }
      // Preserve the previous asset; references may still exist elsewhere.
      let stored: { key: string; url: string };
      if (file.mimetype === 'image/svg+xml') {
        const key = `${R2Service.getEventMediaFolder(eventId, 'qrcode')}/${randomUUID()}.svg`;
        await R2Service.putImmutableBuffer(key, file.buffer, file.mimetype);
        stored = { key, url: R2Service.getPublicUrl(key) };
      } else {
        stored = (await uploadMultipartImage(file, R2Service.getEventMediaFolder(eventId, 'qrcode'), multipartCrops(req.body, 'qrcode', 1)[0])).high;
      }
      const { key, url } = stored;

      // Update event with new QR code URL
      event.qrCodeUrl = url;
      await event.save();

      ApiResponseUtil.success(res, {
        event,
        media: { key, url, type: 'qrcode' }
      }, 'QR code uploaded successfully');
    } catch (error: any) {
      console.error('Upload QR code error:', error);
      failWithHttpError(res, error, 'Failed to upload QR code');
    }
  }

  /**
   * Delete media by URL
   * DELETE /api/media/events/:eventId
   * Body: { url: string, mediaType: 'poster' | 'thumbnail' | 'gallery' | 'qrcode' }
   */
  static async deleteMedia(req: Request, res: Response): Promise<any> {
    try {
      const eventId = requireRouteParam(req, 'eventId');
      const { url, mediaType } = req.body;
      const ticketsUser = (req as any).ticketsUser;

      if (!url || !mediaType) {
        return ApiResponseUtil.validationError(res, 'URL and media type are required');
      }
      if (!['poster', 'thumbnail', 'gallery', 'qrcode'].includes(mediaType) || typeof url !== 'string') {
        return ApiResponseUtil.validationError(res, 'Invalid media type or URL');
      }

      // Verify event exists and belongs to vendor (or superadmin)
      const query: any = { _id: eventId };
      if (!ticketsUser.isSuperAdmin) {
        query.vendorId = ticketsUser.vendorId;
      }
      const event = await Event.findOne(query);
      if (!event) {
        return ApiResponseUtil.notFound(res, 'Event not found');
      }

      // Authorize the OBJECT, not only the event used to reach this endpoint.
      const urls = mediaType === 'gallery' ? event.galleryImages || [] :
        [mediaType === 'poster' ? event.posterUrl : mediaType === 'thumbnail' ? event.thumbnailUrl : event.qrCodeUrl];
      if (!urls.includes(url)) return ApiResponseUtil.notFound(res, 'Media not found on this event');
      const expectedFolder = R2Service.getEventMediaFolder(String(event._id), mediaType);
      const publicPrefix = process.env['R2_PUBLIC_URL'];
      const expectedPrefix = publicPrefix ? `${publicPrefix}/${expectedFolder}/` : `${expectedFolder}/`;
      if (!url.startsWith(expectedPrefix)) return ApiResponseUtil.forbidden(res, 'Media is outside this event');

      // Delete only after ownership, type and storage scope are proven.
      await R2Service.deleteEventMediaByUrl(url);

      // Remove from event document
      switch (mediaType) {
        case 'poster':
          if (event.posterUrl === url) {
            event.posterUrl = undefined;
          }
          break;
        case 'thumbnail':
          if (event.thumbnailUrl === url) {
            event.thumbnailUrl = undefined;
          }
          break;
        case 'gallery':
          event.galleryImages = (event.galleryImages || []).filter(imgUrl => imgUrl !== url);
          break;
        case 'qrcode':
          if (event.qrCodeUrl === url) {
            event.qrCodeUrl = undefined;
          }
          break;
        default:
          return ApiResponseUtil.validationError(res, 'Invalid media type');
      }

      await event.save();

      ApiResponseUtil.success(res, { event }, 'Media deleted successfully');
    } catch (error: any) {
      console.error('Delete media error:', error);
      ApiResponseUtil.error(res, error.message || 'Failed to delete media');
    }
  }

  /**
   * List all media for an event
   * GET /api/media/events/:eventId/list
   */
  static async listEventMedia(req: Request, res: Response): Promise<any> {
    try {
      const eventId = requireRouteParam(req, 'eventId');
      const ticketsUser = (req as any).ticketsUser;

      // Verify event exists and belongs to vendor (or superadmin)
      const query: any = { _id: eventId };
      if (!ticketsUser.isSuperAdmin) {
        query.vendorId = ticketsUser.vendorId;
      }
      const event = await Event.findOne(query);
      if (!event) {
        return ApiResponseUtil.notFound(res, 'Event not found');
      }

      const media = {
        poster: event.posterUrl || null,
        thumbnail: event.thumbnailUrl || null,
        gallery: event.galleryImages || [],
        qrcode: event.qrCodeUrl || null,
      };

      ApiResponseUtil.success(res, { eventId, media }, 'Media retrieved successfully');
    } catch (error: any) {
      console.error('List media error:', error);
      ApiResponseUtil.error(res, error.message || 'Failed to list media');
    }
  }

  /**
   * Upload wristband artwork
   * POST /api/media/events/:eventId/wristband
   *
   * Platform-staff only — super-admin or tickets:print_wristbands. Not
   * vendor-gated: admins print wristbands for any organizer's event on the
   * office printer, so (unlike the routes above) this is not wired through
   * validateEventAccess/vendorId scoping.
   */
  static async uploadWristbandAsset(req: Request, res: Response): Promise<any> {
    try {
      const eventId = requireRouteParam(req, 'eventId');
      const ticketsUser = (req as any).ticketsUser;
      const file = req.file;

      const allowed = ticketsUser?.isSuperAdmin ||
        (ticketsUser?.permissions || []).includes(TicketsPermission.PRINT_WRISTBANDS);
      if (!allowed) {
        return ApiResponseUtil.forbidden(res, 'Permission required: tickets:print_wristbands');
      }

      if (!eventId) {
        return ApiResponseUtil.validationError(res, 'Event ID is required');
      }

      if (!file) {
        return ApiResponseUtil.validationError(res, 'No file uploaded');
      }

      const event = await Event.findById(eventId);
      if (!event) {
        return ApiResponseUtil.notFound(res, 'Event not found');
      }

      const key = R2Service.generateMediaKey(`events/${eventId}/wristbands`, file.originalname);
      await R2Service.uploadBufferToR2(key, file.buffer, file.mimetype);
      const url = R2Service.getPublicUrl(key);

      ApiResponseUtil.created(res, { url });
    } catch (error: any) {
      console.error('Upload wristband asset error:', error);
      ApiResponseUtil.serverError(res, error.message || 'Failed to upload wristband artwork');
    }
  }

  /**
   * Store an image belonging to something sold at this event, and return its
   * URL. Unlike the poster/thumbnail routes, this writes to NO document: the
   * dashboard saves the returned url through the normal menu-item or product
   * update, which already accepts `imageUrl`. Keeping the two apart means an
   * upload can never half-succeed against a record.
   */
  private static async uploadItemImage(
    req: Request,
    res: Response,
    mediaType: 'menu-item' | 'product',
  ): Promise<any> {
    const eventId = requireRouteParam(req, 'eventId');
    if (!eventId) return ApiResponseUtil.validationError(res, 'Event ID is required');
    return MediaController.storeItemImage(req, res, mediaType, mediaType, async (file) => {
      const ticketsUser = (req as any).ticketsUser;
      const query: any = { _id: eventId };
      if (!ticketsUser.isSuperAdmin) query.vendorId = ticketsUser.vendorId;
      const event = await Event.findOne(query);
      if (!event) { ApiResponseUtil.notFound(res, 'Event not found'); return null; }
      const asset = await uploadMultipartImage(file, R2Service.getEventMediaFolder(eventId, mediaType), multipartCrops(req.body, 'image', 1)[0]);
      return asset.high;
    });
  }

  /**
   * The skeleton every item-image upload shares (event menu/product, venue
   * product): refuse a missing file, let `store` check the owner and write
   * the file — it answers a refusal itself and returns null — then answer
   * `{ media }`. Like uploadItemImage, it writes to NO document.
   */
  private static async storeItemImage(
    req: Request,
    res: Response,
    mediaType: 'menu-item' | 'product',
    logLabel: string,
    store: (file: Express.Multer.File) => Promise<{ key: string; url: string } | null>,
  ): Promise<any> {
    try {
      const file = req.file;
      if (!file) return ApiResponseUtil.validationError(res, 'No file uploaded');
      const stored = await store(file);
      if (!stored) return; // refused — already answered
      const { key, url } = stored;
      ApiResponseUtil.success(res, { media: { key, url, type: mediaType } }, 'Image uploaded successfully');
    } catch (error: any) {
      console.error(`Upload ${logLabel} image error:`, error);
      failWithHttpError(res, error, 'Failed to upload image');
    }
  }

  /** POST /api/media/events/:eventId/menu-item */
  static async uploadMenuItemImage(req: Request, res: Response): Promise<any> {
    return MediaController.uploadItemImage(req, res, 'menu-item');
  }

  /** POST /api/media/events/:eventId/product */
  static async uploadProductImage(req: Request, res: Response): Promise<any> {
    return MediaController.uploadItemImage(req, res, 'product');
  }

  /**
   * POST /api/media/venue/product — a venue catalogue image. venueScope has
   * already resolved the caller's own venue; stored under venues/<id>/product.
   */
  static async uploadVenueProductImage(req: Request, res: Response): Promise<any> {
    return MediaController.storeItemImage(req, res, 'product', 'venue product', async (file) => {
      const scope = getScope(req);
      if (scope.kind !== 'venue') throw new Error('uploadVenueProductImage needs a venue scope');
      const asset = await uploadMultipartImage(file, `venues/${scope.venueId}/product`, multipartCrops(req.body, 'image', 1)[0]);
      return asset.high;
    });
  }
}
