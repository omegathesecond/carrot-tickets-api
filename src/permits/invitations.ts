import type { Request } from 'express';
import { ClientSession, Schema, model } from 'mongoose';
import Joi from 'joi';
import { OperatorType } from '@interfaces/vendor.interface';
import { EventStatus } from '@interfaces/event.interface';
import { Vendor } from '@models/vendor.model';
import { Buyer } from '@models/buyer.model';
import { Event } from '@models/event.model';
import { NotificationService } from '@services/notification.service';
import { SecurityRateLimitService } from '@services/securityRateLimit.service';
import { HttpError } from '@utils/httpError.util';
import { findArtist } from '@/entertainers/service';
import { today } from '@/entertainers/bookings';
import { parse, day, text } from '@/entertainers/profile';
import { accepting, deny } from './access';
import { Actor, Application, Case, permitCode, transact } from './models';

const required = { type: String, required: true };
const schema = new Schema(
  {
    // Requests share the permit lifecycle and TTL but are never reviewable cases.
    // The recipient field is distinct from the application's artist and staff assignments.
    recipient: required,
    code: permitCode,
    state: { type: String, enum: ['Invitation'], default: 'Invitation', immutable: true },
    organizer: required,
    organization: required,
    training: { type: Boolean, required: true },
    event: required,
    eventId: required,
    date: required,
    end: required,
    status: { ...required, enum: ['Pending', 'Approved', 'Declined', 'Withdrawn'], default: 'Pending' },
    application: String,
    answered: Date,
    expires: { type: Date, required: true },
  },
  { timestamps: true },
);
schema.index(
  { recipient: 1, organizer: 1, eventId: 1 },
  { unique: true, partialFilterExpression: { state: 'Invitation' } },
);
schema.index({ expires: 1 }, { expireAfterSeconds: 0 });
export const Invitation = model('PermitDocumentRequest', schema, Application.collection.name);
const active = () => ({ state: 'Invitation', expires: { $gt: new Date() } });
const pending = (a: Actor) => ({
  recipient: a.id,
  training: !!a.trainingArtist,
  status: 'Pending',
  ...active(),
});
const invalid = () => new HttpError(409, 'This request has changed or expired. Refresh your applications.');
const published = { status: { $in: [EventStatus.PUBLISHED, EventStatus.ONGOING] } };
const organizerFilter = {
  isActive: true,
  'apps.tickets.enabled': true,
  operatorType: { $in: [OperatorType.EVENTS, OperatorType.BOTH] },
};
export const localDay = (date: Date) => new Date(date.getTime() + 7200000).toISOString().slice(0, 10);
const eventFields = (e: { _id: unknown; name: string; eventDate: Date; endTime: Date }) => ({
  eventId: String(e._id),
  event: e.name,
  date: localDay(e.eventDate),
  end: localDay(e.endTime),
});
async function resolveOrganizer(req: Request) {
  const u = (req as any).ticketsUser;
  if (u.permitTraining && req.params['artist'] === 'training') {
    const account = await Buyer.findOne({
      _id: u.buyerId,
      permitTrainingUntil: { $gt: new Date() },
      accountRole: 'user',
    }).select('permitOrganizerTarget name');
    if (!account?.permitOrganizerTarget || !account.name) throw deny();
    const b = await Buyer.findOne({
      _id: account.permitOrganizerTarget,
      accountRole: 'entertainer',
      permitTrainingUntil: { $gt: new Date() },
    }).select('name performer.categories city performer.country');
    if (!b?.name || !b.performer) throw deny();
    return {
      organizer: String(account._id),
      organization: account.name,
      artist: String(b._id),
      training: true,
      profile: {
        name: b.name,
        city: b.city,
        country: b.performer.country,
        categories: b.performer.categories,
      },
    };
  }
  if (u.userType !== 'vendor' || !u.vendorId) throw deny();
  const vendor = await Vendor.findOne({ _id: u.vendorId, ...organizerFilter }).select('businessName');
  if (!vendor?.businessName) throw deny();
  const artist = parse(Joi.string().hex().length(24).lowercase(), req.params['artist']);
  await findArtist(artist, { id: String(vendor._id), type: 'vendor' });
  return { organizer: String(vendor._id), organization: vendor.businessName, artist, training: false };
}
export async function outgoing(req: Request) {
  const { artist, organizer, training, profile } = await resolveOrganizer(req);
  const events = training
    ? []
    : (
        await Event.find({ vendorId: organizer, ...published, endTime: { $gt: new Date() } })
          .sort({ eventDate: 1 })
          .select('name eventDate endTime')
      ).map(eventFields);
  const requests = await Invitation.find({ recipient: artist, organizer, training, ...active() })
    .select('event eventId date status -_id')
    .sort({ createdAt: -1 })
    .lean();
  return {
    training,
    profile,
    events,
    requests,
    accepting: await accepting({ trainingArtist: training ? artist : undefined }),
  };
}
export async function invite(req: Request) {
  const { artist, organizer, organization, training } = await resolveOrganizer(req);
  await SecurityRateLimitService.consume('permit-organizer', organizer, 30, 3600000);
  if (!(await accepting({ trainingArtist: training ? artist : undefined })))
    throw new HttpError(409, 'Permit intake is closed.');
  let performance;
  if (training) {
    const { event, date } = parse(
      Joi.object({ event: text(100).required(), date: day.required() }),
      req.body,
    );
    if (date < today()) throw new HttpError(400, 'Choose a future performance.');
    performance = { eventId: 'sample-' + date + '-' + event.toLowerCase(), event, date, end: date };
  } else {
    const { eventId } = parse(Joi.object({ eventId: Joi.string().hex().length(24).required() }), req.body);
    const event = await Event.findOne({
      _id: eventId,
      vendorId: organizer,
      ...published,
      endTime: { $gt: new Date() },
    }).select('name eventDate endTime');
    if (!event) throw deny();
    performance = eventFields(event);
  }
  await Invitation.init();
  return transact(async (session) => {
    const expires = new Date(
      Math.min(Date.now() + 30 * 86400000, Date.parse(performance.end + 'T23:59:59+02:00')),
    );
    await Invitation.create(
      [{ recipient: artist, organizer, organization, training, ...performance, expires }],
      {
        session,
      },
    );
    await NotificationService.create(
      'buyer',
      artist,
      'permit_update',
      'Permit documents requested',
      'Review the event and decide whether to share documents with Home Affairs.',
      {},
      session,
    );
    return { status: 'Pending' };
  });
}
export async function incoming(a: Actor) {
  return Invitation.find(pending(a))
    .select('eventId event organization date end application expires')
    .sort({ createdAt: -1 })
    .lean();
}
async function checkRequest(a: Actor, id: string, session: ClientSession) {
  const r = await Invitation.findOne({ _id: id, ...pending(a) }).session(session);
  if (!r || r.end < today()) throw invalid();
  if (!r.training) {
    const v = await Vendor.findOne({ _id: r.organizer, ...organizerFilter })
      .select('businessName')
      .session(session);
    const event = await Event.findOne({
      _id: r.eventId,
      vendorId: r.organizer,
      ...published,
      endTime: { $gt: new Date() },
    })
      .select('name eventDate endTime')
      .session(session);
    if (
      !event ||
      v?.businessName !== r.organization ||
      event.name !== r.event ||
      localDay(event.eventDate) !== r.date ||
      localDay(event.endTime) !== r.end
    )
      throw invalid();
    await findArtist(a.id, { id: r.organizer, type: 'vendor' });
  }
  return r;
}
export async function attachRequest(a: Actor, id: string, c: Case, session: ClientSession) {
  const r = await checkRequest(a, id, session);
  if (c.eventId && c.eventId !== r.eventId) throw invalid();
  if (r.application || c.departure < r.date || c.arrival > r.end)
    throw new HttpError(
      409,
      'Choose travel dates that overlap this event and refresh if the request changed.',
    );
  c.requestId = id;
  c.organization = r.organization;
  c.event = r.event;
  if (!r.training) c.eventId = r.eventId;
  r.application = String(c._id);
  r.expires = new Date(Math.min(+r.expires, +c.expires));
  await r.save({ session });
}
async function notify(
  organizer: string,
  artist: string,
  status: string,
  training: boolean,
  session: ClientSession,
) {
  if (!training)
    await NotificationService.create(
      'vendor',
      organizer,
      'permit_update',
      'Permit request updated',
      'The entertainer has ' + status.toLowerCase() + ' your request.',
      { artistId: artist },
      session,
    );
}
export async function declineRequest(a: Actor, id: string) {
  return transact(async (session) => {
    const r = await Invitation.findOneAndUpdate(
      { _id: id, ...pending(a), application: { $exists: false } },
      { $set: { status: 'Declined', answered: new Date() } },
      { session },
    );
    if (!r) throw invalid();
    await notify(r.organizer, a.id, 'Declined', r.training, session);
    return { status: 'Declined' };
  });
}
export async function answer(a: Actor, c: Case, approved: boolean, session: ClientSession) {
  if (!c.requestId) return;
  if (approved) {
    await checkRequest(a, c.requestId, session);
    if (!(await accepting(a))) throw new HttpError(409, 'Permit intake is closed.');
  }
  const status = approved ? 'Approved' : 'Withdrawn';
  const r = await Invitation.findOneAndUpdate(
    {
      _id: c.requestId,
      application: String(c._id),
      recipient: a.id,
      training: !!a.trainingArtist,
      ...(approved ? { status: 'Pending', ...active() } : {}),
    },
    { $set: { status, answered: new Date(), expires: c.expires } },
    { session },
  );
  if (!r && approved) throw invalid();
  if (r) await notify(r.organizer, a.id, status, r.training, session);
}
