import { Request, Response } from 'express';
import { Buyer } from '@models/buyer.model';
import mongoose from 'mongoose';
import { TicketsUserAccess } from '@models/ticketsUserAccess.model';
import { TicketsPermission } from '@interfaces/ticketsPermission.interface';
import { ApiResponseUtil } from '@utils/apiResponse.util';

export class FeedModeratorController {
  static async list(_req: Request, res: Response): Promise<any> {
    const rows = await TicketsUserAccess.find({ isActive: true }).populate('userId', 'fullName email phoneNumber isActive').sort({ _id: 1 }).lean();
    const buyers = await Buyer.find({ sourceVendorId: { $exists: false }, canHideFeedPosts: true }).select('name username email phone').sort({ name: 1, _id: 1 }).lean();
    return ApiResponseUtil.success(res, [...rows.filter((row: any) => row.userId?.isActive).map((row: any) => ({
      kind: 'staff', id: String(row._id), name: row.userId.fullName, email: row.userId.email, phone: row.userId.phoneNumber,
      enabled: row.permissions.includes(TicketsPermission.HIDE_FEED_POSTS),
    })), ...buyers.map(buyer => ({ kind: 'buyer', id: String(buyer._id), name: buyer.name, username: buyer.username, email: buyer.email, phone: buyer.phone, enabled: true }))]);
  }
  static async searchCandidates(req: Request, res: Response): Promise<any> {
    if (typeof req.query['q'] !== 'string') return ApiResponseUtil.badRequest(res, 'A search query is required');
    const query = req.query['q'].trim();
    if (query.length < 2 || query.length > 100) return ApiResponseUtil.badRequest(res, 'Search must be between 2 and 100 characters');
    const rx = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const users = await Buyer.find({ sourceVendorId: { $exists: false }, $or: [{ name: rx }, { username: rx }, { email: rx }, { phone: rx }] })
      .select('name username email phone canHideFeedPosts').sort({ name: 1, _id: 1 }).limit(25).lean();
    return ApiResponseUtil.success(res, users.map(user => ({ id: String(user._id), name: user.name, username: user.username, email: user.email, phone: user.phone, enabled: !!user.canHideFeedPosts })));
  }
  static async setCandidate(req: Request, res: Response): Promise<any> {
    if (!mongoose.isValidObjectId(req.params['id']) || typeof req.body?.enabled !== 'boolean') return ApiResponseUtil.badRequest(res, 'Invalid user or permission');
    const user = await Buyer.findOneAndUpdate({ _id: req.params['id'], sourceVendorId: { $exists: false } }, { $set: { canHideFeedPosts: req.body.enabled } }, { new: true });
    if (!user) return ApiResponseUtil.notFound(res, 'User not found');
    return ApiResponseUtil.success(res, { enabled: !!user.canHideFeedPosts });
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
