import { Request, Response, NextFunction } from 'express';
import multer from 'multer';
import { ApiResponseUtil } from '@utils/apiResponse.util';
import { MAX_IMAGE_BYTES } from '@services/imageRenditions.service';

/**
 * File size limits for different media types (in bytes)
 */
const FILE_SIZE_LIMITS = {
  poster: MAX_IMAGE_BYTES,      // 5MB for posters
  thumbnail: MAX_IMAGE_BYTES,   // 2MB for thumbnails
  gallery: MAX_IMAGE_BYTES,    // 10MB for gallery images
  qrcode: 2 * 1024 * 1024,      // 2MB for QR codes
  wristband: 10 * 1024 * 1024,  // 10MB for wristband artwork (photo-quality backgrounds)
  avatar: MAX_IMAGE_BYTES,      // 5MB for buyer profile pictures (client already downscales)
  itemImage: MAX_IMAGE_BYTES,   // 5MB for menu item and product photos
};

/**
 * Allowed MIME types for event media
 */
const ALLOWED_IMAGE_TYPES = [
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
];

const ALLOWED_QRCODE_TYPES = [
  ...ALLOWED_IMAGE_TYPES,
  'image/svg+xml',  // Allow SVG for QR codes
];

/**
 * Multer memory storage configuration
 * Files are stored in memory as buffers for direct R2 upload
 */
// Only one multipart request may hold image buffers at a time on the 512 MiB service.
let multipartBusy = false;
export const admitMultipartImages = (req: Request, res: Response, next: NextFunction): void => {
  if (multipartBusy) { res.status(503).json({ success: false, message: 'Image upload is busy. Please retry.' }); return; }
  multipartBusy = true;
  let released = false;
  const release = () => { if (!released) { released = true; multipartBusy = false; } };
  (req as any).releaseImageAdmission = release;
  res.once('finish', release);
  res.once('close', () => { if (!(req as any).imageHandlerStarted) release(); });
  next();
};
export const finishMultipartImages = (handler: (req: Request, res: Response) => Promise<any>) =>
  async (req: Request, res: Response): Promise<void> => {
    if (res.destroyed) { (req as any).releaseImageAdmission?.(); return; }
    (req as any).imageHandlerStarted = true;
    try { await handler(req, res); } finally { (req as any).releaseImageAdmission?.(); }
  };
const storage: multer.StorageEngine = {
  _handleFile(req, file, cb) {
    const chunks: Buffer[] = [];
    let completed = false;
    const done = (error?: Error | null, info?: Partial<Express.Multer.File>) => {
      if (completed) return;
      completed = true;
      cb(error ?? null, info);
    };
    file.stream.on('data', (chunk: Buffer) => {
      const state = req as Request & { imageBytes?: number };
      state.imageBytes = (state.imageBytes || 0) + chunk.length;
      if (state.imageBytes > MAX_IMAGE_BYTES) {
        file.stream.destroy(new multer.MulterError('LIMIT_FILE_SIZE', file.fieldname));
      } else chunks.push(chunk);
    });
    file.stream.on('error', done);
    file.stream.on('end', () => done(null, { buffer: Buffer.concat(chunks), size: chunks.reduce((n, c) => n + c.length, 0) }));
  },
  _removeFile(_req, file, cb) { delete (file as any).buffer; cb(null); },
};

/**
 * File filter for image validation
 */
const createFileFilter = (allowedTypes: string[], mediaType: string) => {
  return (req: Request, file: Express.Multer.File, callback: multer.FileFilterCallback) => {
    if (!allowedTypes.includes(file.mimetype)) {
      const error = new Error(`Invalid file type for ${mediaType}. Allowed: ${allowedTypes.join(', ')}`);
      return callback(error);
    }
    callback(null, true);
  };
};

/**
 * Multer configurations for different media types
 */
export const posterUpload = multer({
  storage,
  limits: {
    fileSize: FILE_SIZE_LIMITS.poster,
    files: 1,
  },
  fileFilter: createFileFilter(ALLOWED_IMAGE_TYPES, 'poster'),
});

export const thumbnailUpload = multer({
  storage,
  limits: {
    fileSize: FILE_SIZE_LIMITS.thumbnail,
    files: 1,
  },
  fileFilter: createFileFilter(ALLOWED_IMAGE_TYPES, 'thumbnail'),
});

export const galleryUpload = multer({
  storage,
  limits: {
    fileSize: FILE_SIZE_LIMITS.gallery,
    files: 10,  // Allow up to 10 images in gallery
  },
  fileFilter: createFileFilter(ALLOWED_IMAGE_TYPES, 'gallery'),
});

export const qrcodeUpload = multer({
  storage,
  limits: {
    fileSize: FILE_SIZE_LIMITS.qrcode,
    files: 1,
  },
  fileFilter: createFileFilter(ALLOWED_QRCODE_TYPES, 'qrcode'),
});

// Community self-listing: one poster + up to 8 gallery images in a single
// multipart submit (buyer creates a PENDING_APPROVAL event from the app).
export const communityEventUpload = multer({
  storage,
  limits: {
    fileSize: FILE_SIZE_LIMITS.gallery,
    files: 9,
  },
  fileFilter: createFileFilter(ALLOWED_IMAGE_TYPES, 'community event media'),
}).fields([
  { name: 'poster', maxCount: 1 },
  { name: 'media', maxCount: 8 },
]);

// Wristband artwork: photo-quality backgrounds can be large — 10MB, images only.
export const wristbandUpload = multer({
  storage,
  limits: {
    fileSize: FILE_SIZE_LIMITS.wristband,
    files: 1,
  },
  fileFilter: createFileFilter(ALLOWED_IMAGE_TYPES, 'wristband'),
});

// Buyer profile picture: the public site crops + downscales to a square before
// upload, so 5MB is plenty. Images only.
export const avatarUpload = multer({
  storage,
  limits: {
    fileSize: FILE_SIZE_LIMITS.avatar,
    files: 1,
  },
  fileFilter: createFileFilter(ALLOWED_IMAGE_TYPES, 'avatar'),
});

// Menu item / catalogue product photo: same constraints for both, since
// neither writes to a document — they just store the file and return the url.
export const itemImageUpload = multer({
  storage,
  limits: {
    fileSize: FILE_SIZE_LIMITS.itemImage,
    files: 1,
  },
  fileFilter: createFileFilter(ALLOWED_IMAGE_TYPES, 'image'),
});

/**
 * Middleware to validate that a file was uploaded
 */
export const validateFileUpload = (req: Request, res: Response, next: NextFunction): void => {
  if (!req.file && !req.files) {
    ApiResponseUtil.validationError(res, 'No file uploaded');
    return;
  }
  next();
};

/**
 * Middleware to validate that multiple files were uploaded
 */
export const validateMultipleFileUpload = (req: Request, res: Response, next: NextFunction): void => {
  if (!req.files || (Array.isArray(req.files) && req.files.length === 0)) {
    ApiResponseUtil.validationError(res, 'No files uploaded');
    return;
  }
  next();
};

/**
 * Middleware to validate event exists and user has access
 * This should be called after authentication middleware
 */
export const validateEventAccess = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { eventId } = req.params;
    const ticketsUser = (req as any).ticketsUser;

    if (!eventId) {
      ApiResponseUtil.validationError(res, 'Event ID is required');
      return;
    }

    if (!ticketsUser || !ticketsUser.vendorId) {
      ApiResponseUtil.unauthorized(res, 'Unauthorized access');
      return;
    }

    // Event existence and ownership validation will be done in the controller
    // as it requires database access
    next();
  } catch (error: any) {
    ApiResponseUtil.error(res, error.message || 'Failed to validate event access');
  }
};

/**
 * Error handler for Multer errors
 */
export const handleMulterError = (err: any, req: Request, res: Response, next: NextFunction): void => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      ApiResponseUtil.validationError(res, 'File size exceeds the limit');
      return;
    }
    if (err.code === 'LIMIT_FILE_COUNT') {
      ApiResponseUtil.validationError(res, 'Too many files uploaded');
      return;
    }
    if (err.code === 'LIMIT_UNEXPECTED_FILE') {
      ApiResponseUtil.validationError(res, 'Unexpected file field');
      return;
    }
    ApiResponseUtil.validationError(res, `Upload error: ${err.message}`);
    return;
  }

  if (err) {
    // Reaching here (not a MulterError) means the fileFilter rejected the
    // file — e.g. wrong MIME type. That's bad input, not a server failure.
    ApiResponseUtil.validationError(res, err.message || 'File upload failed');
    return;
  }

  next();
};
