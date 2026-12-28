import { Request, Router } from 'express';
import multer from 'multer';
import Joi from 'joi';
import { asyncHandler, hexId } from '@utils/controllerHelpers.util';
import { ApiResponseUtil } from '@utils/apiResponse.util';
import { HttpError } from '@utils/httpError.util';
import { invite, outgoing, declineRequest } from './invitations';
import { authenticateBuyer, authenticateBuyerOrOrganizer } from '@middleware/ticketsAuth.middleware';
import { SecurityRateLimitService } from '@services/securityRateLimit.service';
import { parse } from '@/entertainers/profile';
import sharp from 'sharp';
import { Actor, kinds, Kind } from './models';
import { signIn, staff, artist, signOut } from './access';
import { start, queue, actionRule, change, detail, key, normalize, kindRule, view } from './service';

const router = Router();

router.use((_req, res, next) => {
  res.set({
    'Cache-Control': 'private, no-store, max-age=0',
    Pragma: 'no-cache',
    'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, noarchive',
  });
  try {
    key();
    next();
  } catch {
    ApiResponseUtil.error(res, 'Private storage is unavailable.', 503);
  }
});
const route = (f: (r: Request) => Promise<unknown>) =>
  asyncHandler(async (req, res) => {
    try {
      const data = await f(req);
      if (Buffer.isBuffer(data)) return res.type('image/jpeg').send(data);
      return ApiResponseUtil.success(res, data);
    } catch (error: any) {
      if (error instanceof HttpError) return ApiResponseUtil.error(res, error.message, error.statusCode);
      if (error?.code === 11000 && error?.keyPattern?.organizer)
        return ApiResponseUtil.error(res, 'You have already requested documents for this event.', 409);
      if (error?.code === 11000 || error?.name === 'VersionError')
        return ApiResponseUtil.error(
          res,
          'Duplicate reference or case changed. Refresh before retrying.',
          409,
        );
      console.error('Permit operation failed', error?.name, error?.code);
      return ApiResponseUtil.error(res, 'Unable to complete this permit operation.', 500);
    }
  });
const id = (r: Request) => {
  const value = hexId(r.params['id']);
  if (!value) throw new HttpError(400, 'Invalid application.');
  return value;
};
router.get('/organizer/:artist', authenticateBuyerOrOrganizer, route(outgoing));
router.post('/organizer/:artist', authenticateBuyerOrOrganizer, route(invite));
router.use(authenticateBuyer);
router.post(
  '/requests/:id/decline',
  route(async (r) => declineRequest(await artist(r), id(r))),
);
router.post(
  '/staff/code',
  route((r) => signIn(r, false)),
);
router.post(
  '/staff/session',
  route((r) => signIn(r, true)),
);
router.delete('/staff/session', route(signOut));
router.post(
  '/mine',
  route(async (r) => {
    const a = await artist(r);
    await SecurityRateLimitService.consume('permit-create', a.id, 10, 3600000);
    return start(a, r.body);
  }),
);
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 6 * 1024 * 1024, files: 1, fields: 1, parts: 3 },
}).single('document');
router.post(
  '/mine/:id/files/:kind',
  route(async (r) => {
    const a = await artist(r);
    const kind: Kind = parse(kindRule, r.params['kind']);
    await SecurityRateLimitService.consume('permit-upload', a.id, 30, 600000);
    if (a.trainingArtist) {
      if (!r.is('application/json')) throw new HttpError(400, 'Training accepts generated samples only.');
      const { revision } = parse(Joi.object({ revision: Joi.number().integer().min(0).required() }), r.body);
      const svg =
        '<svg width="820" height="480" xmlns="http://www.w3.org/2000/svg"><rect width="100%" height="100%" fill="#fff5ea"/><text x="52" y="100" font-size="26" fill="#a34000">CARROT TICKETS / TRAINING</text><text x="52" y="235" font-size="48">' +
        kinds[kind] +
        '</text><text x="52" y="336" font-size="24">SAMPLE ONLY · No legal validity · Revision ' +
        revision +
        '</text></svg>';
      return change(a, id(r), {
        action: 'upload',
        kind,
        revision,
        bytes: await sharp(Buffer.from(svg)).jpeg().toBuffer(),
      });
    }
    await new Promise<void>((resolve, reject) =>
      upload(r, r.res!, (err) =>
        err ? reject(new HttpError(400, 'Upload one image up to 6 MB.')) : resolve(),
      ),
    );
    if (!r.file) throw new HttpError(400, 'Choose a document.');
    const revision = parse(Joi.number().integer().min(0).required(), r.body.revision);
    return change(a, id(r), { action: 'upload', kind, revision, bytes: await normalize(r.file.buffer) });
  }),
);
function register(prefix: string, resolve: (r: Request) => Promise<Actor>) {
  router.get(
    prefix,
    route(async (r) => queue(await resolve(r))),
  );
  router.get(
    prefix + '/:id',
    route(async (r) => detail(await resolve(r), id(r))),
  );
  router.get(
    prefix + '/:id/files/:kind',
    route(async (r) => view(await resolve(r), id(r), parse(kindRule, r.params['kind']))),
  );
  router.post(
    prefix + '/:id',
    route(async (r) => change(await resolve(r), id(r), parse(actionRule, r.body))),
  );
}
register('/mine', artist);
register('/staff/cases', staff);
export default router;
