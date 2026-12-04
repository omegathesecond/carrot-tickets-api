import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { TicketsUserAccess } from '@models/ticketsUserAccess.model';
import { TicketsPermission } from '@interfaces/ticketsPermission.interface';
import { ApiResponseUtil } from '@utils/apiResponse.util';

export class FeedModeratorController {
  static async list(_req: Request, res: Response): Promise<any> {
    const rows = await TicketsUserAccess.find({ isActive: true }).populate('userId', 'fullName email phoneNumber isActive').sort({ _id: 1 }).lean();
    return ApiResponseUtil.success(res, rows.filter((row: any) => row.userId?.isActive).map((row: any) => ({
      id: String(row._id), name: row.userId.fullName, email: row.userId.email, phone: row.userId.phoneNumber,
      enabled: row.permissions.includes(TicketsPermission.HIDE_FEED_POSTS),
    })));
  }
  static async set(req: Request, res: Response): Promise<any> {
    if (!mongoose.isValidObjectId(req.params['id']) || typeof req.body?.enabled !== 'boolean') return ApiResponseUtil.badRequest(res, 'Invalid staff member or permission');
    const change = req.body.enabled
      ? { $addToSet: { permissions: TicketsPermission.HIDE_FEED_POSTS } }
      : { $pull: { permissions: TicketsPermission.HIDE_FEED_POSTS } };
    const row = await TicketsUserAccess.findOneAndUpdate({ _id: req.params['id'], isActive: true }, change, { new: true, runValidators: true });
    if (!row) return ApiResponseUtil.notFound(res, 'Staff member not found');
    return ApiResponseUtil.success(res, { enabled: row.permissions.includes(TicketsPermission.HIDE_FEED_POSTS) });
  }
}
