import { answer, attachRequest, incoming, localDay } from './invitations';
import { ClientSession } from 'mongoose';
import Joi from 'joi';
import sharp from 'sharp';
import { Event } from '@models/event.model';
import { EventStatus } from '@interfaces/event.interface';
import { NotificationService } from '@services/notification.service';
import { day, parse, text } from '@/entertainers/profile';
import { today } from '@/entertainers/bookings';
import { HttpError } from '@utils/httpError.util';
import { seal, openValue, secretKey } from '@utils/privateValue.util';
import { Actor, Application, Case, Kind, kinds, Log, Slot, Vault, transact } from './models';
import { deny, accepting } from './access';

export const key = () => secretKey('PERMIT_DOCUMENT_KEY');
const encrypt = (s: string, context: string) => seal(Buffer.from(s), context, key()).toString('base64');
const decrypt = (s: string, context: string) =>
  openValue(Buffer.from(s, 'base64'), context, key()).toString();
const conflict = () =>
  new HttpError(409, 'The case changed or this action is unavailable. Refresh and check its status.');
const editable = (c: Case) => ['Draft', 'Needs documents'].includes(c.state);
const closed = (c: Case) => ['Issued', 'Declined', 'Withdrawn'].includes(c.state);
const assigned = (c: Case, a: Actor) => c[a.role] === a.id;
const review = (c: Case, a: Actor) =>
  assigned(c, a) &&
  ((a.role === 'verifier' && c.state === 'Verifying') ||
    (a.role === 'officer' && c.state === 'Under review'));
function scope(a: Actor) {
  const training = !!a.trainingArtist;
  if (a.role === 'artist') return { artist: a.id, training };
  const independent = { training, artist: a.trainingArtist ?? { $ne: a.id } };
  if (a.role === 'verifier')
    return {
      ...independent,
      officer: { $ne: a.id },
      $or: [{ verifier: a.id }, { state: 'Submitted', verifier: null }],
    };
  return {
    ...independent,
    verifier: { $ne: a.id },
    $or: [
      { officer: a.id },
      { state: 'Incoming', officer: null },
      { requestId: { $exists: true }, state: { $in: ['Submitted', 'Verifying'] }, officer: null },
    ],
  };
}
async function log(c: Case, a: Actor, action: string, session: ClientSession, slot?: Slot) {
  await Log.create(
    [{ application: c._id, actor: a.id, role: a.role, action, kind: slot?.kind, version: slot?.version }],
    { session },
  );
}
function summary(c: Case, a: Actor) {
  const mine = assigned(c, a);
  return {
    training: c.training,
    id: String(c._id),
    code: c.code,
    state: a.role === 'officer' && !mine && c.state !== 'Incoming' ? 'Awaiting verification' : c.state,
    organization: c.organization,
    requestId: a.role === 'artist' ? c.requestId : undefined,
    eventId: a.role === 'artist' ? c.eventId : undefined,
    event: c.event,
    stage: c.stage,
    category: c.category,
    arrival: mine ? c.arrival : undefined,
    departure: mine ? c.departure : undefined,
    submitted: c.submitted,
    created: c.createdAt,
    expires: c.expires,
    revision: c.revision,
    mine,
  };
}
export async function queue(a: Actor) {
  const cases = await Application.find({ ...scope(a), expires: { $gt: new Date() } })
    .select('-legal -slots -decision -reference')
    .sort({ updatedAt: -1 });
  return {
    accepting: a.role === 'artist' ? await accepting(a) : undefined,
    training: !!a.trainingArtist,
    requests: a.role === 'artist' ? await incoming(a) : undefined,
    items: cases.map((c) => summary(c, a)),
    kinds,
  };
}
const requested = (kind: Kind): Slot => ({ kind, status: 'Requested', version: 0 });
const creation = Joi.object({
  legal: text(120).required(),
  category: text(100).required(),
  eventId: Joi.string().hex().length(24),
  event: text(140),
  requestId: Joi.string().hex().length(24),
  arrival: day.required(),
  departure: day.required(),
  consent: Joi.boolean().strict().valid(true).required(),
}).xor('event', 'eventId', 'requestId');
export async function start(a: Actor, input: unknown) {
  if (!(await accepting(a))) throw new HttpError(409, 'Applications are not open for this review team.');
  const body = parse(creation, input);
  if (!a.categories?.includes(body.category)) throw new HttpError(400, 'Select a category on your profile.');
  if (body.arrival < today() || body.departure < body.arrival)
    throw new HttpError(400, 'Choose valid future travel dates.');
  let event = body.event;
  if (body.eventId) {
    const found = await Event.findOne({
      _id: body.eventId,
      status: { $in: [EventStatus.PUBLISHED, EventStatus.ONGOING] },
    }).select('name eventDate endTime');
    if (!found) throw new HttpError(400, 'Select a published event.');
    if (body.departure < localDay(found.eventDate) || body.arrival > localDay(found.endTime))
      throw new HttpError(400, 'Travel dates must overlap the event.');
    event = found.name;
  }
  return transact(async (session) => {
    const c = new Application({
      training: !!a.trainingArtist,
      artist: a.id,
      stage: a.name,
      category: body.category,
      event,
      eventId: body.eventId,
      arrival: body.arrival,
      departure: body.departure,
      slots: [requested('passport'), requested('photo'), requested('clearance')],
      expires: new Date(Date.now() + 30 * 86400000),
    });
    if (body.requestId) await attachRequest(a, body.requestId, c, session);
    c.legal = encrypt(a.trainingArtist ? 'Sample Artist' : body.legal, c.id + ':legal');
    await c.save({ session });
    await log(c, a, 'Created with consent', session);
    return summary(c, a);
  });
}
export const kindRule = Joi.string<Kind>()
  .valid(...Object.keys(kinds))
  .required();
async function caseFor(a: Actor, id: string, session: ClientSession) {
  const c = await Application.findOne({ _id: id, ...scope(a), expires: { $gt: new Date() } }).session(
    session,
  );
  if (!c) throw new HttpError(404, 'Application unavailable.');
  return c;
}
export function detail(a: Actor, id: string) {
  return transact(async (session) => {
    const c = await caseFor(a, id, session);
    if (!assigned(c, a)) throw deny();
    await log(c, a, 'Opened case', session);
    const files = a.role === 'artist' || review(c, a);
    const audit =
      a.role === 'artist'
        ? undefined
        : await Log.find({ application: c._id })
            .session(session)
            .select('actor role action kind version at')
            .sort({ at: -1 })
            .lean();
    return {
      ...summary(c, a),
      legal: files && !closed(c) ? decrypt(c.legal, c.id + ':legal') : undefined,
      slots: files
        ? c.slots.map((s) => ({
            kind: s.kind,
            version: s.version,
            status: s.status,
            reason: s.reason && decrypt(s.reason, c.id + s.kind),
          }))
        : [],
      decision: c.decision && decrypt(c.decision, c.id + ':decision'),
      reference: c.reference,
      audit,
    };
  });
}
const context = (c: Case, s: Slot) => [c.id, c.artist, s.kind, s.version].join(':');
export function view(a: Actor, id: string, kind: Kind) {
  return transact(async (session) => {
    const c = await caseFor(a, id, session);
    if (!assigned(c, a) || closed(c) || (a.role !== 'artist' && !review(c, a))) throw deny();
    const slot = c.slots.find((s) => s.kind === kind);
    if (!slot || slot.status === 'Requested' || (a.role === 'officer' && slot.status !== 'Verified'))
      throw deny();
    const row = await Vault.findOne({
      application: c._id,
      kind,
      version: slot.version,
      expires: { $gt: new Date() },
    })
      .select('+bytes')
      .session(session);
    if (!row) throw new HttpError(410, 'File unavailable. Request a replacement.');
    const bytes = openValue(row.bytes, context(c, slot), key());
    await log(c, a, 'Viewed document', session, slot);
    return bytes;
  });
}
export async function normalize(bytes: Buffer) {
  try {
    const image = sharp(bytes, { limitInputPixels: 24_000_000, failOn: 'warning' });
    const meta = await image.metadata();
    if (!['jpeg', 'png', 'webp'].includes(meta.format) || (meta.pages ?? 1) !== 1) throw new Error();
    return await image
      .rotate()
      .resize({ width: 2600, height: 2600, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#fff' })
      .jpeg({ quality: 90 })
      .toBuffer();
  } catch {
    throw new HttpError(400, 'Choose a valid single JPEG, PNG or WebP image up to 24 megapixels.');
  }
}
const actions = [
  'claim',
  'submit',
  'link-request',
  'approve-request',
  'withdraw',
  'verify',
  'request',
  'forward',
  'approve',
  'decline',
  'issue',
] as const;
export const actionRule = Joi.object({
  revision: Joi.number().integer().min(0).required(),
  action: Joi.string()
    .valid(...actions)
    .required(),
  requestId: Joi.string()
    .hex()
    .length(24)
    .lowercase()
    .when('action', { is: 'link-request', then: Joi.required(), otherwise: Joi.forbidden() }),
  kind: kindRule.optional(),
  note: text(400),
  reference: text(64)
    .uppercase()
    .pattern(/^[A-Z0-9/-]+$/),
});
type Change = {
  action: (typeof actions)[number] | 'upload';
  revision: number;
  requestId?: string;
  kind?: Kind;
  note?: string;
  reference?: string;
  bytes?: Buffer;
};
export async function change(a: Actor, id: string, x: Change) {
  return transact(async (session) => {
    const c = await caseFor(a, id, session);
    if (c.revision !== x.revision || closed(c)) throw conflict();
    let slot = c.slots.find((s) => s.kind === x.kind);
    const owner = a.role === 'artist' && assigned(c, a);
    const officer = review(c, a) && a.role === 'officer';
    const verifier = review(c, a) && a.role === 'verifier';
    const verified = c.slots.every((s) => s.status === 'Verified');
    const viewed = async (s: Slot) =>
      !!(await Log.exists({
        actor: a.id,
        application: c._id,
        kind: s.kind,
        version: s.version,
        action: 'Viewed document',
      }).session(session));
    switch (x.action) {
      case 'claim':
        if (a.role === 'verifier' && c.state === 'Submitted' && !c.verifier) {
          c.verifier = a.id;
          c.state = 'Verifying';
        } else if (a.role === 'officer' && c.state === 'Incoming' && !c.officer) {
          c.officer = a.id;
          c.state = 'Under review';
        } else throw deny();
        break;
      case 'upload':
        if (!owner || !editable(c) || !slot || slot.status === 'Verified' || !x.bytes) throw deny();
        slot.version++;
        slot.status = 'Received';
        slot.reason = undefined;
        await Vault.updateOne(
          { application: c._id, kind: slot.kind },
          {
            $set: {
              version: slot.version,
              bytes: seal(x.bytes, context(c, slot), key()),
              expires: c.expires,
            },
          },
          { upsert: true, session },
        );
        break;
      case 'link-request':
        if (!owner || c.requestId || c.state !== 'Draft' || !c.eventId || !x.requestId) throw deny();
        await attachRequest(a, x.requestId, c, session);
        break;
      case 'approve-request':
      case 'submit': {
        if (!owner || !editable(c)) throw deny();
        if (c.slots.some((s) => s.status === 'Requested'))
          throw new HttpError(400, 'Upload all requested documents first.');
        const requestedConsent = !!c.requestId && c.state === 'Draft';
        if (requestedConsent !== (x.action === 'approve-request')) throw deny();
        if (requestedConsent) await answer(a, c, true, session);
        c.submitted = new Date();
        c.state = c.verifier ? 'Verifying' : 'Submitted';
        break;
      }
      case 'withdraw':
        if (!owner || c.state === 'Approved') throw deny();
        await answer(a, c, false, session);
        c.state = 'Withdrawn';
        break;
      case 'verify':
        if (!verifier || !slot || slot.status !== 'Received') throw deny();
        if (!(await viewed(slot))) throw new HttpError(409, 'Open this version before verifying it.');
        slot.status = 'Verified';
        if (c.requestId && c.slots.every((s) => s.status === 'Verified')) {
          c.state = c.officer ? 'Under review' : 'Incoming';
          await log(c, a, 'Forwarded to Home Affairs after verification', session);
        }
        break;
      case 'request':
        if (!review(c, a) || !x.kind || !x.note) throw deny();
        if (!slot) {
          c.slots.push(requested(x.kind));
          slot = c.slots[c.slots.length - 1]!;
        }
        slot.status = 'Requested';
        slot.reason = encrypt(x.note, c.id + x.kind);
        await Vault.deleteOne({ application: c._id, kind: x.kind }, { session });
        c.state = 'Needs documents';
        break;
      case 'forward':
        if (!verifier || !verified) throw deny();
        c.state = c.officer ? 'Under review' : 'Incoming';
        break;
      case 'approve':
        if (!officer || !a.decide || !verified) throw deny();
        for (const s of c.slots)
          if (!(await viewed(s))) throw new HttpError(409, 'Review every current file before approval.');
        c.state = 'Approved';
        break;
      case 'decline':
        if (!officer || !a.decide || !x.note) throw deny();
        c.decision = encrypt(x.note, c.id + ':decision');
        c.state = 'Declined';
        break;
      case 'issue':
        if (a.role !== 'officer' || !a.decide || !assigned(c, a) || c.state !== 'Approved' || !x.reference)
          throw deny();
        if (c.training && !x.reference.startsWith('TEST-'))
          throw new HttpError(400, 'Use a reference beginning with TEST-.');
        if (!c.training && x.reference.startsWith('TEST-'))
          throw new HttpError(400, 'Training references cannot be recorded on official cases.');
        c.reference = x.reference;
        c.state = 'Issued';
        break;
      default:
        throw deny();
    }
    if (closed(c)) await Vault.deleteMany({ application: c._id }, { session });
    await c.save({ session });
    await log(c, a, x.action, session, slot);
    const forwarded = x.action === 'verify' && !review(c, a);
    if (!owner && (forwarded || !['verify', 'claim'].includes(x.action)))
      await NotificationService.create(
        'buyer',
        c.artist,
        'permit_update',
        'Private application update',
        'Open your secure workspace to see the latest status.',
        {},
        session,
      );
    return summary(c, a);
  });
}
