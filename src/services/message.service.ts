import { Channel } from '@models/channel.model';
import { Community } from '@models/community.model';
import { Membership } from '@models/membership.model';
import { Message, IMessage } from '@models/message.model';
import { Buyer } from '@models/buyer.model';
import { Vendor } from '@models/vendor.model';
import { isTicketHolderForBuyer } from '@utils/ticketHolder.util';
import { consumeToken } from '@utils/rateLimit.util';
import { HttpError } from '@utils/httpError.util';
import { OrganizerViewer, assertOrganizerOwnsCommunity } from '@utils/communityViewer.util';
import { assertNotSuspended } from '@utils/socialSuspension.util';
import { assertActorNotSuspended } from '@services/socialAuthor.service';
import { memberKey } from '@utils/communityMember.util';
import { emitToRoom, isSocketEmitterInitialized } from '@/realtime/emitter';
import { channelRoom, dmRoom } from '@/realtime/rooms';
import { DmThreadService } from '@services/dmThread.service';
import { IDmThread } from '@models/dmThread.model';
import { BlockService } from '@services/block.service';
import { FollowService } from '@services/follow.service';
import { NotificationDispatcher } from '@services/notificationDispatcher.service';
import { NotificationService } from '@services/notification.service';
import mongoose from 'mongoose';
import type { SocialActor } from '@utils/socialActor.util';

export interface MessageView {
  id: string;
  channelId: string | null;
  dmThreadId: string | null;
  body: string;
  deleted: boolean;
  replyTo: string | null;
  sender: { id: string; accountRole?: 'user' | 'entertainer'; username: string | null; name: string | null; avatarUrl: string | null } | null;
  senderType: 'buyer' | 'organizer';
  createdAt: Date;
  editedAt: Date | null;
  pinnedAt: Date | null;
}

export class MessageService {
  /**
   * Shared authz for reading/writing a channel: member of the community,
   * not banned, and (for gated channels) a verified ticket holder — with an
   * on-demand re-check so a purchase unlocks access without an extra call.
   *
   * Also used by the realtime gateway's channel:join (see
   * src/realtime/channelHandlers.ts), so WS room membership can never be
   * broader than REST access.
   */
  static async requireChannelAccess(channelId: string, actor: SocialActor) {
    const channel = await Channel.findById(channelId);
    if (!channel) throw new HttpError(404, 'Channel not found');
    if (channel.archived) throw new HttpError(403, 'This channel is archived');

    const community = await Community.findById(channel.communityId);
    if (!community) throw new HttpError(404, 'Community not found');

    const membership = await Membership.findOne({ ...memberKey(actor), communityId: community._id });
    if (!membership) throw new HttpError(403, 'Join the community first');
    if (membership.bannedAt) throw new HttpError(403, 'You have been banned from this community');

    // Gated channels need a verified ticket. A brand that manages the event
    // (role 'organizer') owns the gating and is exempt; any other brand holds
    // no Carrot ticket, so it can't unlock a gated channel. Only a buyer can
    // clear the gate on-demand (a fresh purchase unlocks without an extra call).
    if (channel.gated && !membership.ticketVerifiedAt && membership.role !== 'organizer') {
      if (actor.type === 'buyer') {
        const buyer = await Buyer.findById(actor.id);
        if (buyer && (await isTicketHolderForBuyer(String(community.eventId), buyer))) {
          membership.ticketVerifiedAt = new Date();
          await membership.save();
        } else {
          throw new HttpError(403, 'This channel is for ticket holders only');
        }
      } else {
        throw new HttpError(403, 'This channel is for ticket holders only');
      }
    }

    return { channel, community, membership };
  }

  /**
   * Best-effort live broadcast AFTER the durable write (see emitter module
   * for why async bus failures can't reach us here).
   */
  private static broadcastRoom(room: string, event: string, payload: unknown): void {
    if (!isSocketEmitterInitialized()) return;
    try {
      emitToRoom(room, event, payload);
    } catch (err) {
      console.error('[realtime-emit] broadcast failed (clients recover via resync):', err);
    }
  }

  private static trunc(body: string, max = 140): string {
    return body.length <= max ? body : `${body.slice(0, max - 1)}…`;
  }

  /** Resolve @username mentions (cap 10) to un-banned members of the
   *  community, excluding the sender. Returns their buyer ids. */
  private static async resolveChannelMentions(
    body: string,
    communityId: string,
    senderId: string
  ): Promise<string[]> {
    // Case-insensitive with a left boundary: '@Friend_Two' should mention
    // friend_two (usernames are stored lowercase), while 'foo@gmail.com'
    // must not treat '@gmail' as a mention.
    const usernames = [
      ...new Set(
        [...body.matchAll(/(?<![a-zA-Z0-9_.])@([a-zA-Z0-9_]{3,20})/g)].map((m) => m[1]!.toLowerCase())
      ),
    ].slice(0, 10);
    if (usernames.length === 0) return [];
    const buyers = await Buyer.find({ username: { $in: usernames } }).select('_id');
    const candidateIds = buyers.map((b) => String(b._id)).filter((id) => id !== senderId);
    if (candidateIds.length === 0) return [];
    const members = await Membership.find({
      communityId,
      buyerId: { $in: candidateIds },
      bannedAt: { $exists: false },
    }).select('buyerId');
    return members.map((m) => String(m.buyerId));
  }

  private static async listWithCursor(
    filter: Record<string, unknown>,
    opts: { before?: string; after?: string; limit?: number }
  ): Promise<MessageView[]> {
    if (opts.before && opts.after) {
      throw new HttpError(400, 'before and after are mutually exclusive');
    }
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 100);
    const query: Record<string, unknown> = { ...filter };
    let sort: Record<string, 1 | -1> = { _id: -1 };
    if (opts.before) query['_id'] = { $lt: opts.before };
    if (opts.after) {
      query['_id'] = { $gt: opts.after };
      sort = { _id: 1 };
    }
    const docs = await Message.find(query)
      .sort(sort)
      .limit(limit)
      .populate('senderId', 'username name avatarUrl accountRole')
      .populate('senderVendorId', 'businessName logoUrl');
    return docs.map((doc) => MessageService.toView(doc));
  }

  static async listMessages(
    channelId: string,
    actor: SocialActor,
    opts: { before?: string; after?: string; limit?: number } = {}
  ): Promise<MessageView[]> {
    await MessageService.requireReadAccess(channelId, actor);
    return MessageService.listWithCursor({ channelId }, opts);
  }

  /**
   * Read gate for listMessages: an organizer-only, non-gated channel (e.g.
   * #announcements) is broadcast to the whole audience, so viewing it never
   * requires joining the community first — only an actual ban blocks it.
   * Posting there still goes through the full requireChannelAccess +
   * postPolicy check in sendMessage, unaffected by this. Every other channel
   * keeps the full membership/ticket gate.
   */
  private static async requireReadAccess(channelId: string, actor: SocialActor): Promise<void> {
    const channel = await Channel.findById(channelId);
    if (!channel) throw new HttpError(404, 'Channel not found');
    if (channel.archived) throw new HttpError(403, 'This channel is archived');

    if (channel.postPolicy === 'organizer' && !channel.gated) {
      const membership = await Membership.findOne({ ...memberKey(actor), communityId: channel.communityId });
      if (membership?.bannedAt) throw new HttpError(403, 'You have been banned from this community');
      return;
    }

    await MessageService.requireChannelAccess(channelId, actor);
  }

  /** Cheap "is this actor a member of the channel's community?" check with no
   *  gating/side-effects — lets a read controller pick the member path vs the
   *  managing-brand read-only peek without a try/catch on access errors. */
  static async hasChannelMembership(channelId: string, actor: SocialActor): Promise<boolean> {
    const channel = await Channel.findById(channelId).select('communityId');
    if (!channel) return false;
    const membership = await Membership.exists({ ...memberKey(actor), communityId: channel.communityId });
    return membership !== null;
  }

  /**
   * Read-only channel access for the managing organizer: gated by event
   * ownership, not membership, and never ticket-gated (they own the event, so
   * every channel is visible). No read cursor is touched. Returns the channel
   * + community for the caller, mirroring requireChannelAccess's shape.
   */
  static async requireChannelAccessAsOrganizer(channelId: string, organizer: OrganizerViewer) {
    const channel = await Channel.findById(channelId);
    if (!channel) throw new HttpError(404, 'Channel not found');
    if (channel.archived) throw new HttpError(403, 'This channel is archived');

    const community = await Community.findById(channel.communityId);
    if (!community) throw new HttpError(404, 'Community not found');
    await assertOrganizerOwnsCommunity(community, organizer);

    return { channel, community };
  }

  static async listMessagesAsOrganizer(
    channelId: string,
    organizer: OrganizerViewer,
    opts: { before?: string; after?: string; limit?: number } = {}
  ): Promise<MessageView[]> {
    await MessageService.requireChannelAccessAsOrganizer(channelId, organizer);
    return MessageService.listWithCursor({ channelId }, opts);
  }

  static async listDmMessages(
    threadId: string,
    actor: SocialActor,
    opts: { before?: string; after?: string; limit?: number } = {}
  ): Promise<MessageView[]> {
    const thread = await DmThreadService.requireDmAccess(threadId, actor);
    return MessageService.listWithCursor({ dmThreadId: thread._id }, opts);
  }

  static async sendMessage(
    channelId: string,
    actor: SocialActor,
    input: { body: string; replyTo?: string }
  ): Promise<MessageView> {
    await assertActorNotSuspended(actor);
    const { channel, community, membership } = await MessageService.requireChannelAccess(channelId, actor);

    // Organizer-only channels (e.g. #announcements) accept only a managing
    // brand — a plain member (buyer or a non-owning brand) can't post there.
    if (channel.postPolicy === 'organizer' && membership.role !== 'organizer') {
      throw new HttpError(403, 'Only the organizer can post in this channel');
    }
    if (membership.mutedUntil && membership.mutedUntil > new Date()) {
      throw new HttpError(403, 'You are muted in this community');
    }
    // Buyers and brands keep separate rate-limit buckets, mirroring DM sends.
    const rateKey = actor.type === 'buyer' ? `msg:${actor.id}` : `msg:v:${actor.id}`;
    if (!consumeToken(rateKey)) {
      throw new HttpError(429, 'You are sending messages too quickly — slow down');
    }

    const mentionIds = await MessageService.resolveChannelMentions(
      input.body,
      String(community._id),
      actor.type === 'buyer' ? actor.id : '', // no self-exclude for a brand sender
    );

    const message = await Message.create({
      channelId: channel._id,
      communityId: community._id,
      ...(actor.type === 'buyer'
        ? { senderId: new mongoose.Types.ObjectId(actor.id) }
        : { senderVendorId: new mongoose.Types.ObjectId(actor.id) }),
      body: input.body,
      replyTo: input.replyTo || undefined,
      mentions: mentionIds,
    });
    await message.populate('senderId', 'username name avatarUrl accountRole');
    await message.populate('senderVendorId', 'businessName logoUrl');
    const view = MessageService.toView(message);
    MessageService.broadcastRoom(channelRoom(String(channel._id)), 'message:new', view);

    if (mentionIds.length > 0) {
      const senderLabel = await MessageService.actorMentionLabel(actor);
      NotificationDispatcher.dispatchAsync(
        mentionIds,
        'mention',
        senderLabel,
        MessageService.trunc(input.body),
        { eventId: String(community.eventId), channelId: String(channel._id), messageId: view.id, actorId: actor.id, actorType: actor.type },
        actor.id
      );
    }
    return view;
  }

  /** Display label for a mention notification's "from" — a buyer's handle/name
   *  or a brand's business name. */
  private static async actorMentionLabel(actor: SocialActor): Promise<string> {
    if (actor.type === 'buyer') {
      const b = await Buyer.findById(actor.id).select('username name');
      return b?.username ?? b?.name ?? 'Mention';
    }
    const v = await Vendor.findById(actor.id).select('businessName');
    return v?.businessName ?? 'Mention';
  }

  static async sendDmMessage(
    threadId: string,
    actor: SocialActor,
    input: { body: string; replyTo?: string }
  ): Promise<MessageView> {
    const thread = await DmThreadService.requireDmAccess(threadId, actor);

    // Brand↔buyer block (either direction), re-checked at send time.
    if (thread.vendorParticipantId) {
      const otherId = actor.type === 'buyer' ? String(thread.vendorParticipantId) : String(thread.participants[0] ?? '');
      if (otherId && (await BlockService.isBlockedEitherWay(actor.id, otherId))) {
        throw new HttpError(403, 'You cannot message this user');
      }
    }

    // Brand↔brand block (either direction), re-checked at send time.
    if (thread.vendorParticipantIds?.length) {
      const otherVid = thread.vendorParticipantIds.map(String).find((id) => id !== actor.id);
      if (otherVid && (await BlockService.isBlockedEitherWay(actor.id, otherVid))) {
        throw new HttpError(403, 'You cannot message this organizer');
      }
    }

    // Suspension + buyer↔buyer block gates apply to buyer senders (a brand
    // isn't suspended). Buyer↔buyer blocks are re-checked at send time —
    // "server-refused DMs" must hold even for pre-block threads.
    if (actor.type === 'buyer') {
      const sender = await Buyer.findById(actor.id);
      if (!sender) throw new HttpError(404, 'Account not found');
      assertNotSuspended(sender);
      if (!thread.isGroup && !thread.vendorParticipantId) {
        const other = thread.participants.find((p) => String(p) !== actor.id);
        if (other && (await BlockService.isBlockedEitherWay(actor.id, String(other)))) {
          throw new HttpError(403, 'You cannot message this user');
        }
      }
    }

    // Preserve the buyer's shared open-thread/send budget (`msg:<buyerId>`);
    // a brand shares its own budget with openVendorThread (`msg:v:<vendorId>`).
    const rateKey = actor.type === 'buyer' ? `msg:${actor.id}` : `msg:v:${actor.id}`;
    if (!consumeToken(rateKey)) {
      throw new HttpError(429, 'You are sending messages too quickly — slow down');
    }

    const message = await Message.create({
      dmThreadId: thread._id,
      ...(actor.type === 'buyer'
        ? { senderId: new mongoose.Types.ObjectId(actor.id) }
        : { senderVendorId: new mongoose.Types.ObjectId(actor.id) }),
      body: input.body,
      replyTo: input.replyTo || undefined,
    });
    thread.lastMessageAt = new Date();
    thread.readState.set(actor.id, new Date());
    await thread.save();

    await message.populate('senderId', 'username name avatarUrl accountRole');
    await message.populate('senderVendorId', 'businessName logoUrl');
    const view = MessageService.toView(message);
    MessageService.broadcastRoom(dmRoom(String(thread._id)), 'message:new', view);

    await MessageService.notifyDmRecipients(thread, actor, input.body, view.id);
    return view;
  }

  /** Notify the other party of a new DM: buyers via the dispatcher (inbox +
   *  push when offline), the brand via a vendor inbox row (no push). */
  private static async notifyDmRecipients(
    thread: IDmThread,
    actor: SocialActor,
    body: string,
    messageId: string
  ): Promise<void> {
    const preview = MessageService.trunc(body);
    if (actor.type === 'buyer') {
      const sender = await Buyer.findById(actor.id).select('username name');
      const title = sender?.username ?? sender?.name ?? 'New message';
      const otherBuyers = thread.participants.map(String).filter((id) => id !== actor.id);
      if (otherBuyers.length) {
        NotificationDispatcher.dispatchAsync(otherBuyers, 'dm', title, preview, { threadId: String(thread._id), messageId, actorId: actor.id, actorType: 'buyer' }, actor.id);
      }
      if (thread.vendorParticipantId) {
        await NotificationService.create('vendor', String(thread.vendorParticipantId), 'dm', 'New message', `${title}: ${preview}`, { threadId: String(thread._id), messageId, actorId: actor.id, actorType: 'buyer' }).catch(() => undefined);
      }
    } else {
      const vendor = await Vendor.findById(actor.id).select('businessName');
      const brandName = vendor?.businessName ?? 'A brand';
      const buyers = thread.participants.map(String);
      if (buyers.length) {
        NotificationDispatcher.dispatchAsync(buyers, 'dm', brandName, preview, { threadId: String(thread._id), messageId, actorId: actor.id, actorType: 'vendor' }, actor.id);
      }
      // Brand↔brand: notify the OTHER brand (a vendor inbox row, no push).
      if (thread.vendorParticipantIds?.length) {
        const otherVid = thread.vendorParticipantIds.map(String).find((id) => id !== actor.id);
        if (otherVid) {
          await NotificationService.create('vendor', otherVid, 'dm', 'New message', `${brandName}: ${preview}`, { threadId: String(thread._id), messageId, actorId: actor.id, actorType: 'vendor' }).catch(() => undefined);
        }
      }
    }
  }

  static async markDmRead(threadId: string, actor: SocialActor): Promise<void> {
    const thread = await DmThreadService.requireDmAccess(threadId, actor);
    thread.readState.set(actor.id, new Date());
    await thread.save();
  }

  /**
   * Soft-delete a CHANNEL message and broadcast `message:deleted` on its
   * channel room. Shared by self-delete (below) and organizer moderation
   * delete-any (see ModerationService.deleteMessage) so the broadcast path
   * can never drift between the two callers — do not fork this logic.
   * Caller owns all authz/ownership checks; this only persists + emits.
   *
   * Also auto-unpins (deleted messages can never stay pinned) — same write,
   * no extra save, no new bus event.
   */
  static async softDeleteChannelMessage(message: IMessage): Promise<void> {
    message.deletedAt = new Date();
    message.pinnedAt = null;
    await message.save();
    MessageService.broadcastRoom(channelRoom(String(message.channelId)), 'message:deleted', {
      channelId: String(message.channelId),
      messageId: String(message._id),
    });
  }

  static async deleteOwnMessage(messageId: string, actor: SocialActor): Promise<void> {
    const message = await Message.findById(messageId);
    if (!message || message.deletedAt) throw new HttpError(404, 'Message not found');
    // Authorship is polymorphic: a buyer owns senderId, a brand owns
    // senderVendorId. The actor-type clause is load-bearing (an id-only compare
    // would let a buyer whose id equalled a vendor's delete that brand's post).
    const isAuthor =
      actor.type === 'buyer'
        ? String(message.senderId) === actor.id
        : String(message.senderVendorId) === actor.id;
    if (!isAuthor) {
      throw new HttpError(403, 'You can only delete your own messages');
    }

    if (message.dmThreadId) {
      await DmThreadService.requireDmAccess(String(message.dmThreadId), actor);
      message.deletedAt = new Date();
      await message.save();
      MessageService.broadcastRoom(dmRoom(String(message.dmThreadId)), 'message:deleted', {
        dmThreadId: String(message.dmThreadId),
        messageId: String(message._id),
      });
      return;
    }

    // "Banned members are blocked everywhere" — including cleaning up their
    // own history. The message carries communityId, so no channel load needed.
    const membership = await Membership.findOne({
      ...memberKey(actor),
      communityId: message.communityId,
    });
    if (!membership) throw new HttpError(403, 'Join the community first');
    if (membership.bannedAt) throw new HttpError(403, 'You have been banned from this community');

    await MessageService.softDeleteChannelMessage(message);
  }

  /**
   * GET /api/community/channels/:channelId/pins — buyer read, same access
   * gate as listMessages (requireChannelAccess). Newest-pinned-first, capped
   * at 10 (the same cap ModerationService.pinMessage enforces on write).
   */
  static async listPinnedMessages(channelId: string, actor: SocialActor): Promise<MessageView[]> {
    await MessageService.requireChannelAccess(channelId, actor);
    return MessageService.listPinsFor(channelId);
  }

  /** Organizer read-only pins — ownership-gated twin of listPinnedMessages. */
  static async listPinnedMessagesAsOrganizer(
    channelId: string,
    organizer: OrganizerViewer
  ): Promise<MessageView[]> {
    await MessageService.requireChannelAccessAsOrganizer(channelId, organizer);
    return MessageService.listPinsFor(channelId);
  }

  private static async listPinsFor(channelId: string): Promise<MessageView[]> {
    const docs = await Message.find({ channelId, pinnedAt: { $ne: null } })
      .sort({ pinnedAt: -1 })
      .limit(10)
      .populate('senderId', 'username name avatarUrl accountRole')
      .populate('senderVendorId', 'businessName logoUrl');
    return docs.map((doc) => MessageService.toView(doc));
  }

  /** Stamp the member's read cursor for a channel (drives unread badges). */
  static async markRead(channelId: string, actor: SocialActor): Promise<void> {
    const { channel, membership } = await MessageService.requireChannelAccess(channelId, actor);
    // Key by the CANONICAL id — the raw param can arrive as uppercase hex,
    // which casts fine for queries but would orphan the Map entry the view
    // reads back via String(channel._id).
    membership.readState.set(String(channel._id), new Date());
    await membership.save();
  }

  private static toView(doc: any): MessageView {
    const deleted = Boolean(doc.deletedAt);
    const isOrganizer = Boolean(doc.senderVendorId);
    let sender: MessageView['sender'] = null;
    if (!deleted) {
      if (isOrganizer && typeof doc.senderVendorId === 'object' && doc.senderVendorId._id) {
        sender = {
          id: String(doc.senderVendorId._id),
          username: null,
          name: doc.senderVendorId.businessName ?? null,
          avatarUrl: doc.senderVendorId.logoUrl ?? null,
        };
      } else if (doc.senderId && typeof doc.senderId === 'object' && doc.senderId._id) {
        sender = {
          id: String(doc.senderId._id),
          accountRole: doc.senderId.accountRole,
          username: doc.senderId.username ?? null,
          name: doc.senderId.name ?? null,
          avatarUrl: doc.senderId.avatarUrl ?? null,
        };
      }
    }
    return {
      id: String(doc._id),
      channelId: doc.channelId ? String(doc.channelId) : null,
      dmThreadId: doc.dmThreadId ? String(doc.dmThreadId) : null,
      body: deleted ? '' : doc.body,
      deleted,
      replyTo: doc.replyTo ? String(doc.replyTo) : null,
      sender,
      senderType: isOrganizer ? 'organizer' : 'buyer',
      createdAt: doc.createdAt,
      editedAt: doc.editedAt ?? null,
      pinnedAt: doc.pinnedAt ?? null,
    };
  }

  /**
   * Organizer post into the event's #announcements channel (spec §5.1 write
   * path — push fan-out arrives in Plan 5). Same durable-write-then-broadcast
   * shape as buyer sends; the sender is the VENDOR, rendered with brand
   * identity by toView.
   */
  static async postAnnouncement(eventId: string, vendorId: string, body: string): Promise<MessageView> {
    const community = await Community.findOne({ eventId });
    if (!community) throw new HttpError(404, 'Community not found for this event');
    const channel = await Channel.findOne({ communityId: community._id, slug: 'announcements', archived: false });
    if (!channel) throw new HttpError(404, 'Announcements channel not found');

    if (!consumeToken(`msg:${vendorId}`)) {
      throw new HttpError(429, 'You are sending messages too quickly — slow down');
    }

    const message = await Message.create({
      channelId: channel._id,
      communityId: community._id,
      senderVendorId: vendorId,
      body,
    });
    await message.populate('senderVendorId', 'businessName logoUrl');
    const view = MessageService.toView(message);
    MessageService.broadcastRoom(channelRoom(String(channel._id)), 'message:new', view);

    const [memberRows, followerIds] = await Promise.all([
      Membership.find({ communityId: community._id, bannedAt: { $exists: false } }).select('buyerId'),
      FollowService.organizerFollowerIds(vendorId),
    ]);
    const recipients = [...new Set([...memberRows.map((m) => String(m.buyerId)), ...followerIds])];
    NotificationDispatcher.dispatchAsync(
      recipients,
      'announcement',
      view.sender?.name ?? 'Announcement',
      MessageService.trunc(body),
      { eventId, channelId: String(channel._id), messageId: view.id, actorId: String(vendorId), actorType: 'vendor' }
    );
    return view;
  }
}
