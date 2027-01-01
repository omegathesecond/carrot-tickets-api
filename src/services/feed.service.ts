import { publicMedia } from '@utils/publicMedia.util';
import { BlockService } from '@services/block.service';
import { Types } from 'mongoose';
import { MarketProfile } from '../marketplace/models';
import { Update } from '@models/update.model';
import { Event } from '@models/event.model';
import { Vendor } from '@models/vendor.model';
import { Buyer } from '@models/buyer.model';
import { Follow } from '@models/follow.model';
import { EventReaction } from '@models/eventReaction.model';
import { Community } from '@models/community.model';
import { Membership } from '@models/membership.model';
import { Ticket } from '@models/ticket.model';
import { TicketStatus } from '@interfaces/ticket.interface';
import { EventStatus } from '@interfaces/event.interface';
import { notEndedFilter } from '@utils/eventVisibility.util';
import type { SocialActor } from '@utils/socialActor.util';
import { buildEventCardFields } from '@utils/eventCard.util';
import { getVoteFeedCard } from '@services/vote.service';
import { EventPlanService } from '@services/eventPlan.service';
import { weekendRecapCandidates, rankWeekendRecapCandidates, buildWeekendRecapSectionSlide, buildWeekendRecapEmptyStateSlide } from '@services/weekendRecap.service';
import { getFeedSlide as getWhatsHotFeedSlide } from '@services/whatsHot.service';

/** Posts bundled into one Weekend Recap Home-feed section — a small rail,
 *  not a single card, per the spec's "swipeable cards (mobile) / row with
 *  navigation arrows (desktop)" requirement. */
const WEEKEND_RECAP_SECTION_SIZE = 5;

export type FeedSlide =
  | { type: 'update'; id: string; sortAt: string; [k: string]: any }
  | { type: 'event'; id: string; sortAt: string; [k: string]: any }
  | { type: 'vote'; id: string; sortAt: string; [k: string]: any }
  | { type: 'plan'; id: string; sortAt: string; [k: string]: any }
  | { type: 'weekendRecap'; id: string; sortAt: string; [k: string]: any }
  | { type: 'hot'; id: string; sortAt: string; [k: string]: any };

interface FeedOpts {
  tab: 'for-you' | 'following' | 'events';
  cursor?: string;
  actor?: SocialActor;
  limit?: number;
  category?: string;
  /** "Promote the section most strongly from Thursday through Saturday,
   *  using each user's local timezone" (What's Hot spec §1). The API has no
   *  reliable per-buyer timezone (same gap weekendWindow.util documents), so
   *  the client computes this from its OWN local clock (`new Date().getDay()`
   *  in [4,5,6]) and passes it through — doubling the 'h' token's frequency
   *  in the shuffled window when true, so the section surfaces more often
   *  without ever pinning it to a fixed position. */
  promoteHot?: boolean;
  surface?: 'home';
  previousTop?: string[];
}
/** `e` is the $skip-based event cursor. `s` ("seen") covers update ids already
 *  served THIS random walk — every tab with update slides ('for-you' and
 *  'following') now samples them via $sample, so a later page's $nin
 *  exclusion is what keeps it from ever repeating one. `v` ("vote-seen") is
 *  the Home feed spec's "don't repeatedly show the same Vote during one
 *  browsing session" (§4) — event ids whose Vote card has already been
 *  served THIS session, across every tab that shows one. `p` ("plan-seen")
 *  is the same "don't repeat" treatment for Event Plan cards. `wr`
 *  ("weekend-recap-seen") is the same treatment for Weekend Recap post ids (a
 *  single 'weekendRecap' slide bundles several posts, so this accumulates
 *  every post id any slide has already shown, not one id per slide). `h`
 *  ("hot-seen") is the identical treatment for What's Hot post ids. `lv`
 *  ("last was vote") marks that the previous page's last served item was a
 *  Vote card — the pattern buffer is rebuilt from scratch on every getFeed()
 *  call (including a paginated continuation), so without this the slot-0
 *  guard that keeps a fresh load from opening on a Vote card has no memory
 *  of what a continuation request's page just ended on, and two Vote cards
 *  can land back-to-back across the pagination boundary. `lp`/`lwr`/`lh` are
 *  the identical carry-forward for Event Plan / Weekend Recap / What's Hot
 *  cards. */
interface Cursor { e?: number; s?: string[]; v?: string[]; p?: string[]; wr?: string[]; h?: string[]; lv?: boolean; lp?: boolean; lwr?: boolean; lh?: boolean; }

function decode(cursor?: string): Cursor { if (!cursor) return {}; try { return JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')); } catch { return {}; } }
function encode(c: Cursor): string { return Buffer.from(JSON.stringify(c)).toString('base64url'); }

type Slot = 'u' | 'e' | 'v' | 'p' | 'wr' | 'h';

// per-window slot pattern (12): mostly posts, an event every ~4th slot, a
// Vote card once every 12, an Event Plan card once every 12, a Weekend Recap
// section once every 12, and a What's Hot slide once every 12 (twice, when
// promoteHot is set — see below) — "mix ... cards naturally... without
// overwhelming the feed" (spec §4, extended to Event Plan, Weekend Recap and
// What's Hot by their own follow-ups: "Display Weekend Recap naturally
// between regular posts... Do not place it permanently at the top"). Only
// the 'following' blend and the 'events' tab surface event slots; 'for-you'
// (Discover) is posts-only, so its empty event bucket makes this pattern
// fall through to updates/votes/plans/weekendRecap/hot. The
// vote/plan/weekendRecap/hot buckets are themselves only ever populated for
// 'for-you'/'following' (see getFeed), so they're no-op dry slots on the
// 'events' tab.
//
// The window's slot ORDER is re-shuffled every time one is generated (not a
// fixed constant) — the Home feed follow-up spec: "do not use a fixed feed
// position for Vote cards" / "vary their position whenever the feed is
// refreshed" (extended to Event Plan, Weekend Recap and What's Hot cards for
// the same reason: none of them should camp on a fixed position). Each
// getFeed() call builds its pattern buffer from scratch, so a fresh
// load/refresh (no cursor) always re-randomizes from slot 0.
// Weekend Recap gets one 'wr' slot per window, the same base frequency as
// Vote and Event Plan (~1-in-12) — a fixed size regardless of day-of-week:
// "prioritize Weekend Recap from Sunday through Tuesday" is done via
// rankWeekendRecapCandidates (WHICH posts surface) instead of changing how
// OFTEN the slot itself appears, which would make the interleave pattern's
// shape date-dependent — this window is what feed.service.test.ts's
// Math.random()-driven Vote/Plan adjacency tests assume is stable on every
// day of the week.
function shuffledWindow(promoteHot: boolean): Slot[] {
  const tokens: Slot[] = ['u', 'u', 'u', 'u', 'u', 'u', 'wr', 'e', 'e', 'v', 'p', 'h'];
  // Thu-Sat promotion (spec §1) is a frequency bump, never a fixed slot —
  // adding a second 'h' token still goes through the same shuffle+guard
  // logic below, so it can land anywhere in the window except slot 0.
  if (promoteHot) tokens.push('h');
  for (let i = tokens.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = tokens[i]!;
    tokens[i] = tokens[j]!;
    tokens[j] = tmp;
  }
  return tokens;
}

/**
 * Appends one freshly-shuffled window to the interleave pattern buffer, with
 * guards so "continue displaying normal posts before and after each
 * Vote/Event Plan card" still holds despite the randomness: (1) never let a
 * 'v' or 'p' land right after the previous window's trailing slot of the
 * SAME type and (2) on the buffer's very first window, never put a type
 * named in `guardZeroFor` in slot 0. For a fresh load that's both 'v' and
 * 'p' — the literal top of a fresh feed load ("do not always display the
 * Vote card at the top of the Home feed"). For a paginated continuation
 * request the buffer is rebuilt from scratch too, so `guardZeroFor` also
 * carries 'v' when the previous page's cursor recorded that IT ended on a
 * Vote card (`cur.lv`), likewise 'p'/'wr'/'h' for an Event Plan (`cur.lp`),
 * Weekend Recap (`cur.lwr`) or What's Hot (`cur.lh`) card — otherwise this
 * fresh buffer's slot 0 has no memory of the prior page's trailing slot and
 * two cards of the same type can land back-to-back across the pagination
 * boundary.
 */
function appendWindow(pattern: Slot[], guardZeroFor: ReadonlySet<Slot>, promoteHot: boolean): void {
  const win = shuffledWindow(promoteHot);
  const isFirstWindow = pattern.length === 0;
  const prevTail = pattern[pattern.length - 1];
  for (const special of ['v', 'p', 'wr', 'h'] as const) {
    if (win[0] !== special) continue;
    if (!(prevTail === special || (isFirstWindow && guardZeroFor.has(special)))) continue;
    const swapIdx = win.findIndex((t, idx) => idx > 0 && t !== 'v' && t !== 'p' && t !== 'wr' && t !== 'h');
    if (swapIdx > 0) {
      const tmp = win[0]!;
      win[0] = win[swapIdx]!;
      win[swapIdx] = tmp;
    }
  }
  pattern.push(...win);
}

/**
 * Up to `limit` events whose Vote is currently open, soonest-closing first —
 * a Mongo-provable equivalent of "window has opened and not closed" (see
 * @utils/voteWindow.util's doc comment: for ANY published event, that holds
 * exactly when `now < startTime <= now + 7d`), so no per-row window
 * computation is needed just to shortlist candidates.
 */
async function voteCandidateEvents(limit: number, excludeEventIds: string[]): Promise<any[]> {
  const now = new Date();
  const sevenDaysOut = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
  const query: any = { status: EventStatus.PUBLISHED, publishedAt: { $ne: null }, startTime: { $gt: now, $lte: sevenDaysOut } };
  if (excludeEventIds.length) query._id = { $nin: excludeEventIds.map((id) => new Types.ObjectId(id)) };
  return Event.find(query).sort({ startTime: 1 }).limit(limit).lean();
}

/**
 * "Prioritize Votes for events the user follows, saved, joined, purchased
 * tickets for or has previously engaged with" (spec §4). Scores each
 * candidate by how many of those signals apply and stable-sorts by score
 * (ties keep the soonest-closing order from voteCandidateEvents). A no-op for
 * an anonymous viewer — there's no engagement history to rank by.
 */
async function rankVoteCandidates(events: any[], actor?: SocialActor): Promise<any[]> {
  if (!actor || events.length === 0) return events;
  const eventIds = events.map((e) => e._id);

  const [reactions, follows, memberships, ticketPhones] = await Promise.all([
    EventReaction.find({ eventId: { $in: eventIds }, actorType: actor.type, buyerId: actor.id }).select('eventId').lean(),
    Follow.find({ followerType: actor.type === 'vendor' ? 'vendor' : 'buyer', followerId: actor.id, targetType: 'organizer' }).select('targetId').lean(),
    actor.type === 'buyer'
      ? Community.find({ eventId: { $in: eventIds } }).select('eventId').lean().then(async (communities) => {
          if (communities.length === 0) return [] as string[];
          const joined = await Membership.find({ communityId: { $in: communities.map((c: any) => c._id) }, buyerId: actor.id }).select('communityId').lean();
          const joinedCommunityIds = new Set(joined.map((m: any) => String(m.communityId)));
          return communities.filter((c: any) => joinedCommunityIds.has(String(c._id))).map((c: any) => String(c.eventId));
        })
      : Promise.resolve([] as string[]),
    actor.type === 'buyer' ? Buyer.findById(actor.id).select('phone').lean().then((b: any) => (b?.phone ? [b.phone] : [])) : Promise.resolve([] as string[]),
  ]);

  const engagedEventIds = new Set(reactions.map((r: any) => String(r.eventId)));
  const followedOrgIds = new Set(follows.map((f: any) => String(f.targetId)));
  const joinedEventIds = new Set(memberships as string[]);
  const ticketedEventIds = new Set(
    ticketPhones.length
      ? (await Ticket.find({ eventId: { $in: eventIds }, customerPhone: { $in: ticketPhones }, status: { $in: [TicketStatus.SOLD, TicketStatus.CHECKED_IN] } }).select('eventId').lean()).map(
          (t: any) => String(t.eventId)
        )
      : []
  );

  const score = (e: any): number => {
    const id = String(e._id);
    let s = 0;
    if (engagedEventIds.has(id)) s++;
    if (e.vendorId && followedOrgIds.has(String(e.vendorId))) s++;
    if (joinedEventIds.has(id)) s++;
    if (ticketedEventIds.has(id)) s++;
    return s;
  };
  return [...events].sort((a, b) => score(b) - score(a)); // stable: ties keep incoming (soonest-closing) order
}

export async function getFeed(opts: FeedOpts): Promise<{ items: FeedSlide[]; nextCursor: string | null }> {
  const limit = Math.min(opts.limit ?? 12, 30);
  const cur = decode(opts.cursor);

  // Discover ('for-you') is posts-only: no event cards, and no synthetic
  // "activity" FOMO interstitials (those had no other home, so they're gone
  // entirely). Events remain the substance of the 'events' tab and part of the
  // 'following' blend — so only those two tabs fetch events.
  const wantEvents = opts.tab !== 'for-you';

  // resolve follow sets for personalization/following
  let followedAuthorIds: any[] = [];
  let followedOrgIds: any[] = [];
  if (opts.actor && opts.tab === 'following') {
    const follows = await Follow.find({ followerType: opts.actor.type === 'vendor' ? 'vendor' : 'buyer', followerId: opts.actor.id }).lean();
    followedAuthorIds = follows.filter((f) => f.targetType === 'buyer').map((f) => f.targetId);
    followedOrgIds = follows.filter((f) => f.targetType === 'organizer').map((f) => f.targetId);
  }

  // Category chip filter (Discover tab). 'All' or absent = unfiltered, same
  // convention as getPublicEvents (src/controllers/public.controller.ts).
  // Resolved once up front so both the update-slide and event-slide queries
  // below can use it — update slides are restricted to the category's event
  // ids, and updates with no eventId are dropped when a category is active.
  let categoryEventIds: any[] | null = null;
  if (opts.category && opts.category !== 'All') {
    const categoryEvents = await Event.find({ status: EventStatus.PUBLISHED, ...notEndedFilter(), category: opts.category })
      .select('_id')
      .lean();
    categoryEventIds = categoryEvents.map((e) => e._id);
  }

  // ---- fetch each source (over-fetch `limit`) ----
  const updateQuery: any = { status: 'active' };
  if (opts.surface !== 'home') updateQuery['activitySource.id'] = { $exists: false };
  else if (opts.actor) {
    const blocked = [...await BlockService.listBlockedIds(opts.actor.id), ...await BlockService.listBlockerIds(opts.actor.id)].map(id => new Types.ObjectId(id));
    if (blocked.length) {
      updateQuery.authorId = { $nin: blocked };
      updateQuery['activitySource.subjectId'] = { $nin: blocked };
    }
  }
  if (opts.tab === 'following') updateQuery.authorId = { ...updateQuery.authorId, $in: [...followedAuthorIds, ...followedOrgIds] };
  // Each feed excludes its own moderation stamp; profiles stay untouched.
  if (opts.surface === 'home') updateQuery.hiddenFromHomeAt = null;
  else updateQuery.hiddenFromDiscoverAt = null;
  if (categoryEventIds) updateQuery.eventId = { $in: categoryEventIds };

  let updates: any[];
  if (opts.tab === 'events') {
    updates = [];
  } else {
    // Exclude posts already served during this pagination walk. Home ranks
    // the eligible pool by author and recency; Discover keeps random sampling.
    const seenIds = (cur.s ?? []).map((id) => new Types.ObjectId(id));
    if (seenIds.length) updateQuery._id = { $nin: seenIds };
    const sourceVisibility = { status: 'active', 'media.status': 'ready',
      ...(opts.surface === 'home' ? { hiddenFromHomeAt: null } : { hiddenFromDiscoverAt: null }) };
    updates = await Update.aggregate([
      { $match: opts.surface === 'home'
        ? { ...updateQuery, 'activitySource.id': { $exists: false }, 'media.status': 'ready' }
        : { ...updateQuery, 'media.status': 'ready' } },
      // Only generated cards need the identity/source joins. Sample the complete
      // union so every eligible post keeps the same chance of appearing.
      ...(opts.surface === 'home' ? [{ $unionWith: {
        coll: Update.collection.name,
        pipeline: [
          { $match: { ...updateQuery, 'activitySource.id': { $exists: true },
            $and: [{ $or: [{ 'media.status': 'ready' }, { media: { $size: 0 } }] }] } },
          // Match Activity feed actor eligibility before sampling; ordinary posts
          // and suspended follow targets retain their existing visibility.
          { $lookup: { from: Buyer.collection.name, localField: 'authorId', foreignField: '_id',
            pipeline: [{ $match: { socialSuspendedAt: null } }], as: '_eligibleActivityBuyer' } },
          { $lookup: { from: Vendor.collection.name, localField: 'authorId', foreignField: '_id', as: '_eligibleActivityVendor' } },
          { $match: { $or: [
            { authorType: 'buyer', '_eligibleActivityBuyer.0': { $exists: true } },
            { authorType: 'vendor', '_eligibleActivityVendor.0': { $exists: true } },
          ] } },
          { $unset: ['_eligibleActivityBuyer', '_eligibleActivityVendor'] },
          { $lookup: { from: Buyer.collection.name, localField: 'activitySource.targetId', foreignField: '_id', as: '_activityTargetBuyer' } },
          { $lookup: { from: Vendor.collection.name, localField: 'activitySource.targetId', foreignField: '_id', as: '_activityTargetVendor' } },
          { $match: { $or: [
            { 'activitySource.type': { $ne: 'follow' } },
            { 'activitySource.targetType': 'buyer', '_activityTargetBuyer.avatarUrl': { $type: 'string', $regex: /\S/ } },
            { 'activitySource.targetType': 'vendor', '_activityTargetVendor.logoUrl': { $type: 'string', $regex: /\S/ } },
          ] } },
          { $unset: ['_activityTargetBuyer', '_activityTargetVendor'] },
          { $lookup: { from: Update.collection.name, localField: 'activitySource.targetId', foreignField: '_id',
            pipeline: [{ $match: sourceVisibility }], as: '_visibleActivitySource' } },
          { $match: { $or: [{ 'activitySource.type': { $ne: 'like_post' } }, { '_visibleActivitySource.0': { $exists: true } }] } },
          { $unset: '_visibleActivitySource' },
        ],
      } }] : []),
      ...(opts.surface === 'home' ? [
        // Rank within each author first, then take one from each author before
        // taking their second. Recent posts get a modest weight; older posts
        // remain eligible. Previous top posts are deferred, not discarded.
        // Sort only ranking keys, not full posts with potentially large media
        // metadata. Retrieve the selected documents after the ranking limit.
        { $project: { authorType: 1, authorId: 1, createdAt: 1 } },
        { $set: { _feedScore: { $add: [ { $rand: {} }, { $cond: [{ $gte: ['$createdAt', new Date(Date.now() - 7 * 86400000)] }, 0.5, 0] } ] },
          _previousTop: { $cond: [{ $in: ['$_id', (opts.previousTop ?? []).map(id => new Types.ObjectId(id))] }, 1, 0] } } },
        { $setWindowFields: { partitionBy: { type: '$authorType', id: '$authorId' }, sortBy: { _feedScore: -1 as const }, output: { _authorRank: { $documentNumber: {} } } } },
        { $sort: { _previousTop: 1 as const, _authorRank: 1 as const, _feedScore: -1 as const } },
        { $limit: limit },
        { $lookup: { from: Update.collection.name, localField: '_id', foreignField: '_id', as: '_feedPost' } },
        { $replaceWith: { $arrayElemAt: ['$_feedPost', 0] } },
      ] : [{ $sample: { size: limit } }]),
    ]).allowDiskUse(true);
  }

  const eventSkip = cur.e ?? 0;
  const eventQuery: any = { status: EventStatus.PUBLISHED, ...notEndedFilter() };
  if (opts.tab === 'following') eventQuery.vendorId = { $in: followedOrgIds };
  if (opts.category && opts.category !== 'All') eventQuery.category = opts.category;
  const events = wantEvents
    ? await Event.find(eventQuery).sort({ eventDate: 1 }).skip(eventSkip).limit(limit).lean()
    : [];

  // ---- shape slides ----
  const vendorIds = [
    ...events.map((e) => e.vendorId),
    ...updates.filter((u) => u.authorType === 'vendor').map((u) => u.authorId),
    ...updates.filter((u) => u.activitySource?.type === 'follow' && u.activitySource.targetType === 'vendor').map((u) => u.activitySource!.targetId),
  ];
  const vendors = await Vendor.find({ _id: { $in: vendorIds } }).select('businessName slug logoUrl').lean();
  const vendorMap = new Map(vendors.map((v) => [String(v._id), v]));
  const buyerIds = [
    ...updates.filter((u) => u.authorType === 'buyer').map((u) => u.authorId),
    ...updates.filter((u) => u.activitySource?.type === 'follow' && u.activitySource.targetType === 'buyer').map((u) => u.activitySource!.targetId),
  ];
  const buyers = await Buyer.find({ _id: { $in: buyerIds } }).select('username name avatarUrl accountRole').lean();
  const buyerMap = new Map(buyers.map((b) => [String(b._id), b]));

  const experienceProfiles = await MarketProfile.find({ ownerId: { $in: updates.map(u => u.authorId) }, 'experiencePhotos.0': { $exists: true } }).select('ownerId businessName experiencePhotos').lean();
  const photosByOwner = new Map<string, { businessName: string; photos: string[] }[]>();
  for (const profile of experienceProfiles) {
    const owner = String(profile.ownerId);
    const groups = photosByOwner.get(owner) || [];
    groups.push({ businessName: profile.businessName || '', photos: profile.experiencePhotos || [] });
    photosByOwner.set(owner, groups);
  }

  const updateSlides: FeedSlide[] = updates.map((u) => ({
    experiencePhotos: photosByOwner.get(String(u.authorId)) || [],
    type: 'update', id: String(u._id), sortAt: u.createdAt.toISOString(),
    kind: u.kind, activityType: u.activitySource?.type ?? null,
    followTarget: u.activitySource?.type === 'follow' ? (() => {
      const id = String(u.activitySource.targetId);
      if (u.activitySource.targetType === 'buyer') {
        const target = buyerMap.get(id);
        return target ? { name: target.name ?? target.username ?? 'User', imageUrl: target.avatarUrl ?? null, href: target.accountRole === 'entertainer' ? `/entertainers/${id}` : `/u/${target.username ?? id}` } : null;
      }
      const target = vendorMap.get(id);
      return target ? { name: target.businessName, imageUrl: target.logoUrl ?? null, href: `/o/${id}` } : null;
    })() : null, category: u.category ?? 'general', caption: u.caption, location: u.location ?? null,
    editedAt: u.editedAt ? new Date(u.editedAt).toISOString() : null, media: u.media.map(publicMedia),
    likeCount: u.likeCount, saveCount: u.saveCount, shareCount: u.shareCount, viewCount: u.viewCount ?? 0,
    // `?? 0`: posts created before the counter existed have no stored field,
    // and `undefined + 1` would render NaN on the rail after the first comment.
    commentCount: u.commentCount ?? 0,
    eventId: u.eventId ? String(u.eventId) : null,
    author: u.authorType === 'vendor'
      ? { type: 'organizer', id: String(u.authorId), name: vendorMap.get(String(u.authorId))?.businessName ?? 'Organizer', avatarUrl: vendorMap.get(String(u.authorId))?.logoUrl ?? null, slug: vendorMap.get(String(u.authorId))?.slug }
      : { type: 'buyer', accountRole: buyerMap.get(String(u.authorId))?.accountRole, id: String(u.authorId), name: buyerMap.get(String(u.authorId))?.name ?? null, username: buyerMap.get(String(u.authorId))?.username ?? null, avatarUrl: buyerMap.get(String(u.authorId))?.avatarUrl ?? null },
  }));

  const eventSlides: FeedSlide[] = events.map((e) => {
    const org = vendorMap.get(String(e.vendorId));
    return {
      type: 'event', id: String(e._id), sortAt: new Date(e.eventDate).toISOString(),
      // Shared with toPublicEventCard (src/utils/eventCard.util.ts) so a new
      // event-card field can't be added there and silently miss the feed.
      ...buildEventCardFields(e),
      // `?? 0`: events predating the like counter have no stored field.
      likeCount: (e as any).likeCount ?? 0,
      organizer: org ? { id: String(e.vendorId), businessName: org.businessName, logoUrl: org.logoUrl ?? null, slug: org.slug } : null,
    };
  });

  // Vote cards (spec §4) — only the two personal-scroll tabs; 'events' is
  // dedicated event browsing and gets none (see shuffledWindow's doc
  // comment). "Don't repeatedly show the same Vote during one session" is
  // `cur.v` (accumulated below, same mechanism as for-you's `s`); a small
  // over-fetch (2x the pattern's per-page budget) covers ranking + any
  // candidate whose window closed between the shortlist query and
  // getVoteFeedCard.
  const voteSlides: FeedSlide[] = [];
  if (opts.tab === 'for-you' || opts.tab === 'following') {
    const voteBudget = Math.max(1, Math.ceil(limit / 11));
    const candidates = await rankVoteCandidates(await voteCandidateEvents(voteBudget * 2, cur.v ?? []), opts.actor);
    for (const candidate of candidates) {
      if (voteSlides.length >= voteBudget) break;
      const card = await getVoteFeedCard(candidate, opts.actor ?? null);
      if (card) voteSlides.push({ type: 'vote', id: card.eventId, sortAt: new Date(candidate.startTime).toISOString(), ...card });
    }
  }

  // Event Plan cards (Home-feed-discoverability follow-up to spec §5) —
  // same two personal-scroll tabs as Vote. getFeedCards is a live
  // visibility='public'/status='active' query (src/services/eventPlan.service.ts),
  // so a plan the admin just made private or cancelled is already excluded —
  // no separate ranking/window-closed race to guard against, unlike Vote.
  // `cur.p` gives the same "don't repeat this session" treatment as `cur.v`.
  const planSlides: FeedSlide[] = [];
  if (opts.tab === 'for-you' || opts.tab === 'following') {
    const planBudget = Math.max(1, Math.ceil(limit / 11));
    const viewerBuyerId = opts.actor?.type === 'buyer' ? opts.actor.id : null;
    const cards = await EventPlanService.getFeedCards(planBudget, cur.p ?? [], viewerBuyerId);
    for (const card of cards) planSlides.push(card as FeedSlide);
  }

  // Weekend Recap section (Home-feed placement spec) — ONE feed slide
  // bundling up to WEEKEND_RECAP_SECTION_SIZE posts (a rail, not a single
  // card), same two personal-scroll tabs as Vote/Plan, same ~1-in-12 slot
  // frequency, and "don't repeatedly show the same content during one
  // browsing session" via `cur.wr` (every bundled post id, not just the
  // section's own synthetic id — see the cursor bookkeeping below).
  // "Prioritize ... Sunday through Tuesday" happens inside
  // rankWeekendRecapCandidates (which posts get picked), not by changing how
  // often the slot itself appears.
  const wrSlides: FeedSlide[] = [];
  if (opts.tab === 'for-you' || opts.tab === 'following') {
    const raw = await weekendRecapCandidates(WEEKEND_RECAP_SECTION_SIZE, cur.wr ?? [], opts.surface === 'home' ? 'home' : 'discover');
    const ranked = rankWeekendRecapCandidates(raw, WEEKEND_RECAP_SECTION_SIZE);
    const section = await buildWeekendRecapSectionSlide(ranked, opts.actor ?? null);
    if (section) wrSlides.push(section as FeedSlide);
    // Client escalation (2026-09-15): "It is not showing" — with zero
    // weekend_recap posts anywhere yet, `section` above is null and nothing
    // would render at all, not even the spec's required empty state /
    // bootstrap CTA. Fresh-load-only (not a paginated continuation) so it
    // occupies its normal interleaved slot once per feed load rather than on
    // every page.
    else if (!opts.cursor) wrSlides.push(buildWeekendRecapEmptyStateSlide() as FeedSlide);
  }

  // What's Hot This Weekend slides (spec §1) — same two personal-scroll tabs
  // as Vote/Plan; "farther down the feed between regular posts", never at
  // slot 0 (guardZeroFor below). Each slide bundles several posts (a
  // "horizontally scrollable preview"), so the budget is slides, not posts —
  // at most one 'h' token per shuffled window (two when promoteHot), so
  // that's the ceiling on how many slides one page could ever consume.
  // `cur.h` accumulates every post id shown across every slide THIS session
  // (not one id per slide) so a later slide never repeats an earlier one's
  // posts (spec §6: "do not duplicate the same post multiple times within
  // one feed session").
  const hotSlides: FeedSlide[] = [];
  if (opts.tab === 'for-you' || opts.tab === 'following') {
    const hotSlideBudget = Math.max(1, Math.ceil(limit / (opts.promoteHot ? 6 : 12)));
    let hotSeen = cur.h ?? [];
    for (let i = 0; i < hotSlideBudget; i++) {
      const slide = await getWhatsHotFeedSlide(hotSeen, undefined, undefined, opts.surface === 'home' ? 'home' : 'discover');
      if (!slide) break;
      const ids = slide.items.map((it: any) => it.id);
      hotSlides.push({ type: 'hot', id: `hot-${ids[0]}`, sortAt: new Date().toISOString(), items: slide.items });
      hotSeen = [...hotSeen, ...ids];
    }
  }

  // ---- interleave by a freshly-shuffled pattern, dropping dry slots ----
  const hotSlidesOriginal = hotSlides.slice();
  const q = { u: updateSlides, e: eventSlides, v: voteSlides, p: planSlides, wr: wrSlides, h: hotSlides };
  const items: FeedSlide[] = [];
  const pattern: Slot[] = [];
  const isFreshLoad = !opts.cursor;
  const guardZeroFor = new Set<Slot>(
    isFreshLoad
      ? (['v', 'p', 'wr', 'h'] as const)
      : ([
          ...(cur.lv ? (['v'] as const) : []),
          ...(cur.lp ? (['p'] as const) : []),
          ...(cur.lwr ? (['wr'] as const) : []),
          ...(cur.lh ? (['h'] as const) : []),
        ] as const),
  );
  let pi = 0;
  while (items.length < limit && (q.u.length || q.e.length || q.v.length || q.p.length || q.wr.length || q.h.length)) {
    if (pi >= pattern.length) appendWindow(pattern, guardZeroFor, !!opts.promoteHot);
    const slot = pattern[pi]!;
    pi++;
    const bucket = q[slot];
    if (bucket.length) { items.push(bucket.shift()!); continue; }
    // slot dry: fall back to whichever has items (u > e > v > p > wr > h), else break out of this pass
    const fallback = q.u.length ? q.u : q.e.length ? q.e : q.v.length ? q.v : q.p.length ? q.p : q.wr.length ? q.wr : q.h.length ? q.h : null;
    if (!fallback) break;
    items.push(fallback.shift()!);
  }

  // Client escalation (2026-09-12): "still not visible on the Home feed...
  // place it within the first three posts... every time the feed loads...
  // not hidden because of feed ranking, pagination, caching or the absence
  // of followed creators." The shuffled window above only makes a *chance*
  // placement anywhere in the page — on a real page it can easily land past
  // post #3 or miss the page's `limit` cutoff entirely (u/e can fill the
  // whole page before the pattern ever reaches its 'h' token). So a fresh
  // load's first page (never a paginated continuation — that's not "the
  // feed loads") gets a hard placement guarantee here, on top of the
  // shuffle: if a hot slide made it into the page but landed past index 2,
  // pull it forward; if none made it in at all but one was available, force
  // it in. Index 0 is still avoided (unchanged "never permanently pinned to
  // the very top" from the original spec) — slot 1 or 2 satisfies both.
  if (isFreshLoad && (opts.tab === 'for-you' || opts.tab === 'following') && hotSlidesOriginal.length) {
    const hotIdx = items.findIndex((i) => i.type === 'hot');
    let hotItem: FeedSlide | undefined;
    if (hotIdx > 2) hotItem = items.splice(hotIdx, 1)[0];
    else if (hotIdx === -1) hotItem = hotSlidesOriginal[0];
    if (hotItem) {
      const insertAt = Math.min(2, Math.max(1, items.length));
      items.splice(insertAt, 0, hotItem);
      // Trim from the end to respect `limit`, but never trim the hotItem we
      // just forced in — at small limits (e.g. 2) it can land in the last
      // slot, and an unconditional pop() would undo the guarantee above.
      while (items.length > limit && items.length > 1) {
        const lastIdx = items.length - 1;
        const removeIdx = items[lastIdx] === hotItem ? lastIdx - 1 : lastIdx;
        items.splice(removeIdx, 1);
      }
    }
  }

  // ---- next cursor from the last consumed position of each source ----
  const consumedEventCount = items.filter((i) => i.type === 'event').length;

  const next: Cursor = {};
  // Accumulate every update id served across this random walk (not just this
  // page) so a later page's $nin exclusion still covers earlier pages too.
  // The 'events' tab never produces update items, so this is a no-op there.
  const newIds = items.filter((i) => i.type === 'update').map((i) => i.id);
  const merged = [...(cur.s ?? []), ...newIds];
  if (merged.length) next.s = merged;
  if (consumedEventCount) next.e = eventSkip + consumedEventCount;
  else if (cur.e) next.e = cur.e;

  const consumedVoteEventIds = items.filter((i) => i.type === 'vote').map((i) => i.id);
  const mergedVoteSeen = [...(cur.v ?? []), ...consumedVoteEventIds];
  if (mergedVoteSeen.length) next.v = mergedVoteSeen;
  // Carried to the next page's slot-0 guard (see appendWindow's doc comment)
  // so a continuation request can't open on a Vote card right after this
  // page's last item was one.
  if (items[items.length - 1]?.type === 'vote') next.lv = true;

  const consumedPlanIds = items.filter((i) => i.type === 'plan').map((i) => i.id);
  const mergedPlanSeen = [...(cur.p ?? []), ...consumedPlanIds];
  if (mergedPlanSeen.length) next.p = mergedPlanSeen;
  // Carried to the next page's slot-0 guard (see appendWindow's doc comment)
  // so a continuation request can't open on an Event Plan card right after
  // this page's last item was one.
  if (items[items.length - 1]?.type === 'plan') next.lp = true;

  // Excludes every INDIVIDUAL post bundled into a consumed section (not the
  // section's own synthetic `wr-<id>` id) — otherwise the same posts could
  // resurface in a later page's section.
  const consumedRecapIds = items.filter((i) => i.type === 'weekendRecap').flatMap((i) => (i['posts'] as { id: string }[]).map((p) => p.id));
  const mergedRecapSeen = [...(cur.wr ?? []), ...consumedRecapIds];
  if (mergedRecapSeen.length) next.wr = mergedRecapSeen;
  // Carried to the next page's slot-0 guard, same reasoning as lv/lp above.
  if (items[items.length - 1]?.type === 'weekendRecap') next.lwr = true;

  // Flatten every consumed 'hot' slide's bundled post ids (not one id per
  // slide — see the hotSlides comment above) into the session "don't repeat"
  // list.
  const consumedHotIds = items.filter((i) => i.type === 'hot').flatMap((i: any) => (i.items as any[]).map((it) => it.id));
  const mergedHotSeen = [...(cur.h ?? []), ...consumedHotIds];
  if (mergedHotSeen.length) next.h = mergedHotSeen;
  // Carried to the next page's slot-0 guard (see appendWindow's doc comment)
  // so a continuation request can't open on a What's Hot slide right after
  // this page's last item was one.
  if (items[items.length - 1]?.type === 'hot') next.lh = true;

  const anyMore = items.length >= limit; // conservative: only advertise more if we filled a page
  return { items, nextCursor: anyMore ? encode(next) : null };
}
