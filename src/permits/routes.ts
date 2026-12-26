import { Request, Router } from 'express';
import multer from 'multer';
import Joi from 'joi';
import { asyncHandler, hexId } from '@utils/controllerHelpers.util';
import { ApiResponseUtil } from '@utils/apiResponse.util';
import { HttpError } from '@utils/httpError.util';
import { authenticateBuyer } from '@middleware/ticketsAuth.middleware';
import { SecurityRateLimitService } from '@services/securityRateLimit.service';
import { parse } from '@/entertainers/profile';
import { Actor, Staff } from './models';
import { signIn, staff, artist } from './access';
import { start, queue, actionRule, change, detail, key, normalize, kindRule, view } from './service';

const router = Router();
// Local pilot only. A public deployment requires a separate authority integration.
router.use((_req, res, next) => {
  res.set({
    'Cache-Control': 'private, no-store, max-age=0',
    Pragma: 'no-cache',
    'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, noarchive',
  });
  if (!['development', 'test'].includes(process.env.NODE_ENV ?? '') || process.env['PERMIT_PILOT'] !== '1') {
    ApiResponseUtil.error(res, 'Permit applications are unavailable.', 404);
    return;
  }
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
router.post(
  '/staff/code',
  route((r) => signIn(r, false)),
);
router.post(
  '/staff/session',
  route((r) => signIn(r, true)),
);
router.delete(
  '/staff/session',
  route(async (r) => {
    const a = await staff(r);
    await Staff.updateOne({ _id: a.id }, { $unset: { expires: 1, sessionHash: 1 } });
    return {};
  }),
);
router.use('/mine', authenticateBuyer);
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
    const kind = parse(kindRule, r.params['kind']);
    await SecurityRateLimitService.consume('permit-upload', a.id, 30, 600000);
    await new Promise<void>((resolve, reject) =>
      upload(r, r.res!, (err) =>
        err ? reject(new HttpError(400, 'Upload one image up to 6 MB.')) : resolve(),
      ),
    );
    if (!r.file) throw new HttpError(400, 'Choose a document.');
    const revision = parse(Joi.number().integer().min(0), r.body.revision);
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
