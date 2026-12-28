import mongoose, { Schema, model } from 'mongoose';
import Joi from 'joi';
import { Buyer } from '@models/buyer.model';
import { Vendor } from '@models/vendor.model';
import { NotificationService } from '@services/notification.service';
import { BlockService } from '@services/block.service';
import { HttpError } from '@utils/httpError.util';
import { SocialActor } from '@utils/socialActor.util';
import { day, parse, text } from './profile';

const bookingSchema = new Schema(
  {
    artist: { type: Schema.Types.ObjectId, ref: 'Buyer', required: true },
    client: { type: Schema.Types.ObjectId, required: true },
    clientType: { type: String, enum: ['buyer', 'vendor'], required: true },
    clientName: { type: String, required: true },
    date: { type: String, required: true },
    message: { type: String, required: true },
    bookingName: { type: String, required: true },
    status: { type: String, enum: ['pending', 'accepted', 'declined'], default: 'pending', required: true },
    response: String,
    rating: { type: Number, min: 1, max: 5 },
    review: String,
    reply: String,
  },
  { timestamps: true },
);
bookingSchema.index(
  { artist: 1, date: 1 },
  { unique: true, partialFilterExpression: { status: 'accepted' } },
);
bookingSchema.index({ artist: 1, client: 1, clientType: 1, date: 1 }, { unique: true });
bookingSchema.index({ client: 1, clientType: 1, date: -1 });
export const Booking = model('EntertainerBooking', bookingSchema);

// Dates are calendar days in Carrot's local time zone (UTC+02:00).
export const today = () => new Date(Date.now() + 7200000).toISOString().slice(0, 10);
const requestSchema = Joi.object({ date: day.required(), bookingName: text(150).required(), message: text(1000).required() });
const responseSchema = Joi.object({
  status: Joi.string().valid('accepted', 'declined').required(),
  response: text(1000).allow('').required(),
});
const reviewSchema = Joi.object({
  rating: Joi.number().integer().min(1).max(5).required(),
  review: text(1000).required(),
});

export async function requestBooking(artist: string, actor: SocialActor, input: unknown) {
  const { date, message, bookingName } = parse(requestSchema, input);
  if (actor.id === artist) throw new HttpError(400, 'You cannot book yourself');
  if (date < today()) throw new HttpError(400, 'Choose a current or future date');
  const person = actor.type === 'buyer' ? await Buyer.findById(actor.id) : null;
  const brand = actor.type === 'vendor' ? await Vendor.findById(actor.id).select('businessName') : null;
  const clientName = person?.name || person?.username || brand?.businessName;
  if (!clientName) throw new HttpError(400, 'Add a display name before requesting a booking');
  // Acceptance and duplicate-request checks depend on unique indexes.
  await Booking.init();
  await mongoose.connection.transaction(async (session) => {
    const open = await Buyer.exists({
      _id: artist,
      'performer.accepting': true,
      'performer.closedDates': { $ne: date },
    }).session(session);
    if (!open || (await Booking.exists({ artist, date, status: 'accepted' }).session(session)))
      throw new HttpError(409, 'This date is unavailable');
    await Booking.create([{ artist, client: actor.id, clientType: actor.type, clientName, date, message, bookingName }], {
      session,
    });
    await NotificationService.create(
      'buyer',
      artist,
      'entertainer_booking',
      'New booking request',
      clientName + ' requested ' + date,
      { direction: 'received' },
      session,
    );
  });
}

export async function respond(artist: string, id: string, input: unknown) {
  const { status, response } = parse(responseSchema, input);
  await Booking.init();
  await mongoose.connection.transaction(async (session) => {
    const booking = await Booking.findOneAndUpdate(
      { _id: id, artist, status: 'pending' },
      { $set: { status, response } },
      { new: true, session },
    );
    if (!booking) throw new HttpError(409, 'Request unavailable or already answered');
    if (await BlockService.isBlockedEitherWay(artist, String(booking.client)))
      throw new HttpError(403, 'This conversation is blocked');
    if (status === 'accepted') {
      // Serialize acceptance with availability changes on the same profile.
      const open = await Buyer.findOneAndUpdate(
        { _id: artist, 'performer.accepting': true, 'performer.closedDates': { $ne: booking.date } },
        { $inc: { __v: 1 } },
        { session },
      );
      if (!open || booking.date < today()) throw new HttpError(409, 'This date is unavailable');
    }
    await NotificationService.create(
      booking.clientType,
      String(booking.client),
      'entertainer_booking',
      'Booking ' + status,
      'Your request for ' + booking.date + ' was ' + status + '.',
      { direction: 'sent' },
      session,
    );
  });
}

export const clientScope = (actor: SocialActor) => ({ client: actor.id, clientType: actor.type });
export async function reviewBooking(actor: SocialActor, id: string, input: unknown) {
  const review = parse(reviewSchema, input);
  const filter = {
    _id: id,
    ...clientScope(actor),
    status: 'accepted',
    date: { $lt: today() },
    rating: { $exists: false },
  };
  const booking = await Booking.findOne(filter);
  if (!booking) throw new HttpError(403, 'Only a past accepted booking can be reviewed once');
  if (await BlockService.isBlockedEitherWay(actor.id, String(booking.artist)))
    throw new HttpError(403, 'This conversation is blocked');
  if (!(await Booking.findOneAndUpdate(filter, { $set: review })))
    throw new HttpError(409, 'Already reviewed');
}

export async function replyToReview(artist: string, id: string, input: unknown) {
  const { reply } = parse(Joi.object({ reply: text(1000).required() }), input);
  if (!(await Booking.findOneAndUpdate({ _id: id, artist, rating: { $exists: true } }, { $set: { reply } })))
    throw new HttpError(404, 'Review not found');
}
