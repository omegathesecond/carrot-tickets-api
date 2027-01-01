import { Request, RequestHandler } from 'express';
import { ApiResponseUtil } from '@utils/apiResponse.util';
import { hexId, requireRouteParam } from '@utils/controllerHelpers.util';
import { HttpError } from '@utils/httpError.util';
import { R2Service } from '@utils/r2.service';
import {
  change,
  Operation,
  save,
  storefront,
  workspace,
  connect,
  availability,
} from '@services/partners/site.service';
import { parse, revisionRule, saveRule } from '@services/partners/validation';

function endpoint(work: (req: Request) => Promise<unknown>): RequestHandler {
  return async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      ApiResponseUtil.success(res, await work(req));
    } catch (e) {
      if (e instanceof HttpError)
        ApiResponseUtil.error(res, e.message, e.statusCode);
      else if ((e as { code?: number })?.code === 11000)
        ApiResponseUtil.error(
          res,
          'That address or account already has a site. Refresh or choose another address.',
          409,
        );
      else {
        console.error('Partner site failed', e);
        ApiResponseUtil.error(
          res,
          'Could not process this site. Please retry.',
          500,
        );
      }
    }
  };
}
function owner(req: Request) {
  const id = hexId(
    (req as Request & { ticketsUser?: { vendorId: string } }).ticketsUser
      ?.vendorId,
  );
  if (!id) throw new HttpError(403, 'Sign in as the organiser.');
  return id;
}
export const partnerController = {
  availability: endpoint((req) => availability(req.query.slug)),
  connect: endpoint((req) =>
    connect(
      owner(req),
      parse<{ revision: number }>(revisionRule, req.body).revision,
      req.params.kind,
    ),
  ),
  read: endpoint((req) => workspace(owner(req))),
  save: endpoint((req) => save(owner(req), parse(saveRule, req.body))),
  change: (action: Operation) =>
    endpoint((req) =>
      change(
        owner(req),
        parse<{ revision: number }>(revisionRule, req.body).revision,
        action,
      ),
    ),
  upload: endpoint(async (req) => {
    const file = req.file;
    if (
      !file ||
      !['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)
    )
      throw new HttpError(400, 'Choose a PNG, JPG or WebP image.');
    const key = R2Service.generateMediaKey(
      'partners/' + owner(req),
      'image.' + file.mimetype.split('/')[1],
    );
    await R2Service.uploadBufferToR2(key, file.buffer, file.mimetype);
    return { url: R2Service.getPublicUrl(key) };
  }),
  public: endpoint((req) => storefront(req.query)),
  click: endpoint((req) =>
    storefront(req.query, requireRouteParam(req, 'eventId')),
  ),
};
