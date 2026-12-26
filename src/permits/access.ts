import { createHash, randomBytes } from 'crypto';
import type { Request } from 'express';
import { OtpService } from '@services/otp.service';
import { SecurityRateLimitService } from '@services/securityRateLimit.service';
import { resolveBuyerFromRequest } from '@utils/buyerRequest.util';
import { HttpError } from '@utils/httpError.util';
import { parse, text } from '@/entertainers/profile';
import Joi from 'joi';
import { Buyer } from '@models/buyer.model';
import { Staff, Actor } from './models';

export const deny = () => new HttpError(403, 'Permit access denied.');
const hash = (token: string) => createHash('sha256').update(token).digest('hex');
export async function artist(req: Request): Promise<Actor> {
  const b = await resolveBuyerFromRequest(req);
  if (
    !b ||
    b.accountRole !== 'entertainer' ||
    !b.performer ||
    !b.phoneVerifiedAt ||
    !b.emailVerifiedAt ||
    !b.name
  )
    throw deny();
  return {
    role: 'artist',
    id: String(b._id),
    name: b.name,
    categories: b.performer.categories,
    decide: false,
  };
}
export async function staff(req: Request): Promise<Actor> {
  const token = req.headers.authorization?.match(/^Bearer ([0-9a-f]{64})$/)?.[1];
  const person =
    token && (await Staff.findOne({ active: true, sessionHash: hash(token), expires: { $gt: new Date() } }));
  if (!person) throw new HttpError(401, 'Your staff session has ended. Sign in again.');
  return {
    role: person.role,
    excludedArtists: (
      await Buyer.find({ $or: [{ email: person.email }, { phone: person.phone }] }).select('_id')
    ).map((b) => String(b._id)),
    id: String(person._id),
    name: person.name,
    decide: person.role === 'officer' && !!person.decide,
  };
}
export async function signIn(req: Request, verify: boolean) {
  const code = Joi.string()
    .pattern(/^\d{6}$/)
    .required();
  const p = parse(
    Joi.object({
      email: text(254)
        .lowercase()
        .email({ tlds: { allow: false } })
        .required(),
      ...(verify ? { emailCode: code, smsCode: code } : {}),
    }),
    req.body,
  );
  await SecurityRateLimitService.consume('permit-login', req.ip || 'unknown', 20, 600000);
  const user = await Staff.findOne({ email: p.email, active: true });
  if (!user) throw deny();
  const email = { channel: 'email' as const, value: user.email },
    sms = { channel: 'sms' as const, value: user.phone };
  if (!verify) {
    await OtpService.issue('permitStaff', email, 'Unable to send email code.');
    await OtpService.issue('permitStaff', sms, 'Unable to send phone code.');
    return {};
  }
  return OtpService.withVerifiedContacts(
    'permitStaff',
    [
      { id: email, code: p.emailCode },
      { id: sms, code: p.smsCode },
    ],
    async (session) => {
      const token = randomBytes(32).toString('hex'),
        expires = new Date(Date.now() + 15 * 60000);
      const row = await Staff.findOneAndUpdate(
        { _id: user._id, active: true, email: user.email, phone: user.phone },
        { $set: { sessionHash: hash(token), expires } },
        { session, new: true },
      );
      if (!row) throw deny();
      return { token, expires, name: row.name, role: row.role, decide: row.role === 'officer' && row.decide };
    },
  );
}
