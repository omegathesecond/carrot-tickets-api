import { createHash } from 'crypto';
import type { Request } from 'express';
import Joi from 'joi';
import { OtpService } from '@services/otp.service';
import { SecurityRateLimitService } from '@services/securityRateLimit.service';
import { resolveBuyerFromRequest } from '@utils/buyerRequest.util';
import { HttpError } from '@utils/httpError.util';
import { parse } from '@/entertainers/profile';
import { Staff, Actor } from './models';

export const deny = () => new HttpError(403, 'Permit access denied.');
const hash = (req: Request) => createHash('sha256').update(req.headers.authorization!).digest('hex');
const active = () => ({ active: true, validUntil: { $gt: new Date() } });
// Only internally provisioned exercise accounts may use production training grants.
function trainingAccount(req: Request, until?: Date) {
  return !!until && until > new Date() && (req as any).ticketsUser.permitTraining === true;
}
export async function artist(req: Request): Promise<Actor> {
  const b = await resolveBuyerFromRequest(req);
  if (!b || b.accountRole !== 'entertainer' || !b.performer || !b.name) throw deny();
  const id = String(b._id);
  const trainingArtist = trainingAccount(req, b.permitTrainingUntil) ? id : undefined;
  if (!trainingArtist && (b.permitTrainingUntil || !b.emailVerifiedAt || !b.phoneVerifiedAt)) throw deny();
  return {
    role: 'artist',
    id,
    name: b.name,
    categories: b.performer.categories,
    decide: false,
    trainingArtist,
  };
}
export async function accepting(a: Pick<Actor, 'trainingArtist'>) {
  const group = a.trainingArtist
    ? { trainingArtist: a.trainingArtist }
    : { trainingArtist: { $exists: false } };
  const ready = { ...active(), ...group };
  return !!(
    (await Staff.exists({ ...ready, role: 'verifier' })) &&
    (await Staff.exists({ ...ready, role: 'officer', decide: true }))
  );
}
async function grant(req: Request) {
  const b = await resolveBuyerFromRequest(req);
  if (!b?.email || b.accountRole !== 'user') throw deny();
  const person = await Staff.findOne({ ...active(), buyerId: String(b._id), email: b.email });
  if (!person) throw deny();
  if (person.trainingArtist) {
    if (!trainingAccount(req, b.permitTrainingUntil)) throw deny();
  } else if (
    b.permitTrainingUntil ||
    !b.emailVerifiedAt ||
    !b.phoneVerifiedAt ||
    !b.phone ||
    person.phone !== b.phone
  ) {
    throw deny();
  }
  return { person, b };
}
export async function staff(req: Request): Promise<Actor> {
  const { person, b } = await grant(req);
  if (!person.expires || person.expires <= new Date() || person.sessionHash !== hash(req))
    throw new HttpError(401, 'Your staff session has ended. Sign in again.');
  return {
    role: person.role,
    id: person.buyerId,
    name: b.name || person.email,
    trainingArtist: person.trainingArtist,
    decide: person.role === 'officer' && person.decide,
  };
}
// The normal Carrot JWT is necessary but not sufficient. Live staff must also prove both registered contacts.
export async function signIn(req: Request, verify: boolean) {
  const { person, b } = await grant(req);
  const code = Joi.string()
    .pattern(/^\d{6}$/)
    .required();
  const p = parse(
    Joi.object({
      role: Joi.string().valid('officer', 'verifier').required(),
      ...(verify ? { emailCode: code, smsCode: code } : {}),
    }),
    req.body,
  );
  if (person.role !== p.role) throw deny();
  await SecurityRateLimitService.consume('permit-login', person.buyerId, 20, 600000);
  const open = async (session?: import('mongoose').ClientSession) => {
    const expires = new Date(Math.min(Date.now() + 15 * 60000, person.validUntil.getTime()));
    const row = await Staff.findOneAndUpdate(
      {
        ...active(),
        _id: person._id,
        role: person.role,
        buyerId: person.buyerId,
        email: person.email,
        phone: person.phone ?? null,
        trainingArtist: person.trainingArtist ?? null,
      },
      { $set: { sessionHash: hash(req), expires } },
      { session, new: true },
    );
    if (!row) throw deny();
    return {
      expires,
      name: b.name || person.email,
      role: row.role,
      decide: row.role === 'officer' && row.decide,
      training: !!row.trainingArtist,
    };
  };
  if (person.trainingArtist) return open();
  const email = { channel: 'email' as const, value: person.email },
    sms = { channel: 'sms' as const, value: person.phone! };
  if (!verify) {
    await OtpService.issue('permitStaff', email, 'Unable to send email code.');
    await OtpService.issue('permitStaff', sms, 'Unable to send phone code.');
    return { challenge: true };
  }
  return OtpService.withVerifiedContacts(
    'permitStaff',
    [
      { id: email, code: p.emailCode },
      { id: sms, code: p.smsCode },
    ],
    open,
  );
}
export async function signOut(req: Request) {
  const a = await staff(req);
  await Staff.updateOne(
    { buyerId: a.id, sessionHash: hash(req) },
    { $unset: { expires: 1, sessionHash: 1 } },
  );
  return {};
}
