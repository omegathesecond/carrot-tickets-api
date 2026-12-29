import { nameChangeLockedUntil, formatNameChangeDate } from '@utils/profileName.util';
import { Buyer, IBuyer } from '@models/buyer.model';
import { Update } from '@models/update.model';
import { UpdateController } from '@controllers/update.controller';
import { Event } from '@models/event.model';
import { EventStatus } from '@interfaces/event.interface';
import { Follow } from '@models/follow.model';
import { ProfileOpening } from '@models/profileVisit.model';
import { FollowService } from '@services/follow.service';
import { BlockService } from '@services/block.service';
import { SocialActor } from '@utils/socialActor.util';
import { HttpError } from '@utils/httpError.util';
import { hasUploadedProfilePhoto } from '@utils/profilePhoto.util';
import { hexId } from '@utils/controllerHelpers.util';
import { Booking, today } from './bookings';
import { calendar, details, parse } from './profile';

const artistFilter = {
  accountRole: 'entertainer',
  'performer.categories.0': { $exists: true },
};
const performers = { ...artistFilter, socialSuspendedAt: null, permitTrainingUntil: { $exists: false } };
const events = { status: { $in: [EventStatus.PUBLISHED, EventStatus.ONGOING, EventStatus.COMPLETED] } };
const media = (artist: string) => ({
  authorType: 'buyer',
  authorId: artist,
  status: 'active',
  'media.status': 'ready',
});
const photo = (b: IBuyer) => hasUploadedProfilePhoto('buyer', String(b._id), b.avatarUrl);
function card(b: IBuyer) {
  return {
    id: String(b._id),
    name: b.name,
    avatarUrl: b.avatarUrl,
    city: b.city,
    country: b.performer!.country,
    categories: b.performer!.categories,
  };
}

export async function directory(before?: string, category?: string) {
  const rows = await Buyer.find({
    ...performers,
    ...(category && { 'performer.categories': category }),
    avatarUrl: { $regex: /\S/ },
    ...(before && { _id: { $lt: before } }),
  })
    .select('name city avatarUrl performer.country performer.categories')
    .sort({ _id: -1 })
    .limit(41);
  return {
    items: rows.slice(0, 40).filter(photo).map(card),
    next: rows.length > 40 ? String(rows[39]!._id) : null,
  };
}

export async function findArtist(id: string, viewer: SocialActor | null, privateView = false) {
  const b = await Buyer.findOne({
    _id: id,
    ...(privateView && viewer?.type === 'buyer' && viewer.id === id
      ? { $or: [performers, { ...artistFilter, permitTrainingUntil: { $gt: new Date() } }] }
      : performers),
  });
  if (
    !b ||
    !b.performer ||
    (!privateView && !photo(b)) ||
    (viewer && (await BlockService.isBlockedEitherWay(viewer.id, id)))
  )
    throw new HttpError(404, 'Entertainer unavailable');
  return b;
}

export async function profile(b: IBuyer, actor: SocialActor | null, manage = false) {
  const id = String(b._id),
    p = b.performer!;
  const owner = actor?.type === 'buyer' && actor.id === id;
  if (manage && !owner) throw new HttpError(403, 'Entertainer account required');
  const [followers, following, isFollowing, appearances, posts, reviews, reserved] = await Promise.all([
    FollowService.followerCount('buyer', id),
    FollowService.followingCount(id),
    actor &&
      Follow.exists({ followerType: actor.type, followerId: actor.id, targetType: 'buyer', targetId: id }),
    Event.find({ ...events, _id: { $in: p.events } })
      .select('name venue eventDate endTime')
      .sort({ eventDate: 1 })
      .lean(),
    Update.find({ ...media(id), _id: { $in: [...p.portfolio, p.cover].filter(Boolean) } }).sort({ _id: -1 }),
    Booking.find({ artist: id, rating: { $exists: true } })
      .select('clientName rating review reply')
      .sort({ updatedAt: -1 })
      .lean(),
    Booking.distinct('date', { artist: id, status: 'accepted', date: { $gte: today() } }),
  ]);
  const publicInfo = {
    ...card(b),
    owner,
    followers,
    following,
    isFollowing: !!isFollowing,
    bio: b.bio,
    areas: p.areas,
    links: p.links,
    experience: p.experience,
    accepting: p.accepting,
    today: today(),
    unavailable: [...new Set([...p.closedDates.filter((day) => day >= today()), ...reserved])],
    appearances,
    reviews,
    coverUrl: posts.find((post) => post._id.equals(p.cover))?.media[0]?.image?.url,
    portfolio: postCards(posts.filter((post) => p.portfolio.some((x) => x.equals(post._id)))),
  };
  if (!manage) return publicInfo;
  const since = new Date(Date.now() - 30 * 86400000);
  const [bookings, visits, newFollowers, brands] = await Promise.all([
    Booking.find({ artist: id }).sort({ date: -1 }).lean(),
    ProfileOpening.countDocuments({ targetId: id, targetType: 'buyer', createdAt: { $gte: since } }),
    Follow.countDocuments({ targetType: 'buyer', targetId: id, createdAt: { $gte: since } }),
    Follow.countDocuments({ targetType: 'buyer', targetId: id, followerType: 'vendor' }),
  ]);
  return {
    ...publicInfo,
    closedDates: p.closedDates,
    bookings,
    visits,
    newFollowers,
    brands,
  };
}

function postCards(posts: import('@models/update.model').IUpdate[], includeText = false) {
  return posts.map((post) => {
    const dto = UpdateController.dto(post);
    return { ...dto, media: dto.media.filter((item: any) => item.status === 'ready').map((item: any) => {
      const plain = typeof item.toObject === 'function' ? item.toObject() : item;
      return { status: plain.status, ...(plain.image && { image: plain.image }), ...(plain.video && { video: plain.video }) };
    }) };
  }).filter((post) => includeText || post.media.length > 0);
}
export async function library(id: string, before?: unknown) {
  let boundary: { createdAt: Date; id: string } | undefined;
  if (before !== undefined) {
    if (typeof before !== 'string') throw new HttpError(400, 'Invalid cursor');
    const [date, postId, extra] = before.split('|');
    const createdAt = new Date(date || '');
    if (Number.isNaN(createdAt.getTime()) || !hexId(postId) || extra !== undefined)
      throw new HttpError(400, 'Invalid cursor');
    boundary = { createdAt, id: postId! };
  }
  const posts = await Update.find({
    authorType: 'buyer', authorId: id, status: 'active', 'activitySource.id': { $exists: false },
    $and: [
      { $or: [{ 'media.status': 'ready' }, { 'media.0': { $exists: false } }] },
      ...(boundary ? [{ $or: [
        { createdAt: { $lt: boundary.createdAt } },
        { createdAt: boundary.createdAt, _id: { $lt: boundary.id } },
      ] }] : []),
    ],
  })
    .sort({ createdAt: -1, _id: -1 })
    .limit(25);
  const last = posts[23];
  return { items: postCards(posts.slice(0, 24), true), next: posts.length > 24 && last ? `${last.createdAt.toISOString()}|${last.id}` : null };
}
export async function saveDetails(id: string, input: unknown) {
  const { name, city, bio, country, areas, links, experience, categories } = parse(details, input);
  const current = await Buyer.findOne({ _id: id, ...performers })
    .select('name nameChangedAt')
    .orFail();
  const changed = name !== current.name;
  const until = nameChangeLockedUntil(current);
  if (changed && until)
    throw new HttpError(
      409,
      'You can change your profile name again on ' + formatNameChangeDate(until) + '.',
    );
  const result = await Buyer.updateOne(
    { _id: id, ...performers, name: current.name },
    {
      $set: {
        ...(changed && { name, nameChangedAt: new Date() }),
        city,
        bio,
        'performer.country': country,
        'performer.categories': categories,
        'performer.links': links,
        'performer.areas': areas,
        'performer.experience': experience,
      },
    },
    { runValidators: true },
  );
  if (!result.matchedCount) throw new HttpError(409, 'Profile changed. Reload and try again.');
}
export async function availability(id: string, input: unknown) {
  const { accepting, closedDates } = parse(calendar, input);
  await Buyer.updateOne(
    { _id: id, ...performers },
    { $set: { 'performer.accepting': accepting, 'performer.closedDates': closedDates } },
  ).orFail();
}
export async function link(id: string, kind: string, target: string, remove: boolean) {
  if (!['events', 'portfolio', 'cover'].includes(kind)) throw new HttpError(400, 'Invalid collection');
  if (!remove) {
    const found =
      kind === 'events'
        ? await Event.exists({ ...events, _id: target })
        : await Update.exists({
            ...media(id),
            _id: target,
            ...(kind === 'cover' && { kind: 'image', 'media.0.status': 'ready' }),
          });
    if (!found) throw new HttpError(404, 'Choose a public event or one of your own published posts');
  }
  const value = { ['performer.' + kind]: target };
  const mutation =
    kind === 'cover'
      ? { $set: { 'performer.cover': remove ? null : target } }
      : remove
        ? { $pull: value }
        : { $addToSet: value };
  await Buyer.updateOne({ _id: id, ...performers }, mutation).orFail();
}
