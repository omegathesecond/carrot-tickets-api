import { Request } from 'express';
import crypto from 'crypto';
import jwt, { JwtPayload } from 'jsonwebtoken';
import mongoose from 'mongoose';
import { JWT_SECRET } from '@config/jwt.config';
import { TicketsAuthService } from '@services/ticketsAuth.service';
import { OrganizerViewerGrant } from '@models/organizerViewerGrant.model';
import { HandoffToken } from '@models/handoffToken.model';
import { Event } from '@models/event.model';
import { Vendor } from '@models/vendor.model';
import { resolvePlanParticipant } from '@utils/planParticipant.util';
import { HttpError } from '@utils/httpError.util';
import { liveViewerGrant } from './organizerViewerPolicy';

const audience = 'carrot-organizer-viewer';
type Actor = { app: 'tickets'; userType: 'buyer' | 'vendor'; buyerId?: string; vendorId?: string; authVersion: number };

/** Only identity is copied. Owner credentials and capabilities are never minted. */
function identity(user: any): Actor {
  if (!user || !['buyer', 'vendor'].includes(user.userType) || !Number.isInteger(user.authVersion)) throw new HttpError(401, 'Sign in to view this dashboard');
  return { app: 'tickets', userType: user.userType, authVersion: user.authVersion,
    ...(user.userType === 'buyer' ? { buyerId: String(user.buyerId) } : { vendorId: String(user.vendorId) }) };
}

export async function acceptedViewerGrant(req: Request, grantId: unknown) {
  if (typeof grantId !== 'string' || !mongoose.isValidObjectId(grantId)) throw new HttpError(400, 'Invalid dashboard invitation');
  const participant = await resolvePlanParticipant(req);
  if (!participant) throw new HttpError(403, 'This account cannot view the dashboard');
  const grant = await OrganizerViewerGrant.findOne({ _id: grantId, buyerId: participant._id, status: 'accepted', ...liveViewerGrant() });
  if (!grant) throw new HttpError(403, 'Dashboard access was removed or has expired');
  const owner = await Vendor.findOne({ _id: grant.ownerId, isActive: true, 'apps.tickets.enabled': true }).select('businessName logoUrl').lean();
  if (!owner) throw new HttpError(403, 'This organizer dashboard is unavailable');
  return { grant, participant, owner };
}

export async function viewerDescription(req: Request, grantId: string) {
  const { grant, owner } = await acceptedViewerGrant(req, grantId);
  const filter: Record<string, unknown> = { vendorId: grant.ownerId };
  if (!grant.allEvents) filter._id = { $in: grant.eventIds };
  const events = await Event.find(filter).select('_id name posterUrl').sort({ name: 1, _id: 1 }).lean();
  return { grantId: String(grant._id), owner: { id: String(grant.ownerId), name: owner.businessName, logoUrl: owner.logoUrl }, sections: grant.sections, events, expiresAt: grant.expiresAt };
}

export class OrganizerViewerSessionService {
  static async mint(req: Request, grantId: string) {
    await acceptedViewerGrant(req, grantId);
    return jwt.sign({ purpose: 'viewer-handoff', actor: identity((req as any).ticketsUser), grantId }, JWT_SECRET,
      { algorithm: 'HS256', audience, jwtid: crypto.randomUUID(), expiresIn: '90s' });
  }

  static async verify(token: string, purpose: 'viewer-handoff' | 'viewer-session') {
    let claims: JwtPayload;
    try {
      const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'], audience });
      if (typeof decoded === 'string' || decoded.purpose !== purpose || !decoded.jti || typeof decoded.grantId !== 'string') throw new Error();
      claims = decoded;
      identity(claims.actor);
    } catch { throw new HttpError(401, 'This dashboard session has expired. Open it again from Carrot.'); }
    const actor = await TicketsAuthService.validateSession(claims.actor);
    return { claims, actor };
  }

  static async exchange(handoff: string) {
    const { claims, actor } = await this.verify(handoff, 'viewer-handoff');
    const req = { ticketsUser: actor } as unknown as Request;
    const dashboard = await viewerDescription(req, claims.grantId);
    // Reuse the existing one-time handoff store and its unique jti index.
    try { await HandoffToken.create({ jti: claims.jti }); }
    catch (error: any) { if (error?.code === 11000) throw new HttpError(401, 'This dashboard link was already used. Open it again from Carrot.'); throw error; }
    const token = jwt.sign({ purpose: 'viewer-session', actor: identity(actor), grantId: claims.grantId }, JWT_SECRET,
      { algorithm: 'HS256', audience, jwtid: crypto.randomUUID(), expiresIn: '15m' });
    return { token, dashboard };
  }
}
