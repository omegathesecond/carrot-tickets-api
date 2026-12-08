import { NextFunction, Request, Response } from 'express';
import { ApiResponseUtil } from '@utils/apiResponse.util';
import { HttpError } from '@utils/httpError.util';
import { OrganizerViewerSessionService, acceptedViewerGrant, viewerDescription } from '@services/organizerViewerSession.service';

export class OrganizerViewerSessionController {
  static async mint(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const handoff = await OrganizerViewerSessionService.mint(req, String(req.params.grantId));
      ApiResponseUtil.success(res, { handoff });
    } catch (error) { next(error); }
  }
  static async exchange(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      res.setHeader('Cache-Control', 'no-store');
      if (typeof req.body.handoff !== 'string' || req.body.handoff.length > 4096) throw new HttpError(400, 'Dashboard link is required');
      ApiResponseUtil.success(res, await OrganizerViewerSessionService.exchange(req.body.handoff));
    } catch (error) { next(error); }
  }
  static async authenticate(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      res.setHeader('Cache-Control', 'private, no-store');
      if (req.method !== 'GET') throw new HttpError(403, 'Viewer access is read-only');
      const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
      if (!token) throw new HttpError(401, 'Open this dashboard from Carrot');
      const { claims, actor } = await OrganizerViewerSessionService.verify(token, 'viewer-session');
      (req as any).ticketsUser = actor;
      req.params.grantId = claims.grantId;
      (req as any).viewerGrantId = claims.grantId;
      await acceptedViewerGrant(req, claims.grantId);
      next();
    } catch (error) { next(error); }
  }
  static async current(req: Request, res: Response, next: NextFunction): Promise<void> {
    try { ApiResponseUtil.success(res, await viewerDescription(req, (req as any).viewerGrantId)); }
    catch (error) { next(error); }
  }
}
