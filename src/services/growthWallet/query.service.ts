import mongoose, { FilterQuery, Types } from 'mongoose';
import { GrowthAccount, GrowthAward, GrowthIssue, GrowthJournal, GrowthRedemption } from '@models/growthWallet.model';
import { GrowthJournalRecord, GROWTH_BUCKETS } from '@interfaces/growthWallet.interface';
import { Event } from '@models/event.model';
import { EventStatus } from '@interfaces/event.interface';
import { ExportService } from '@services/export.service';
import { HttpError } from '@utils/httpError.util';
import { ticketPolicy, GROWTH_OFFERS } from './policy.service';
import { TicketRewardsService } from './ticketRewards.service';

export interface GrowthActivityFilter { page: number; limit: number; kind?: string; search?: string; from?: string; to?: string }
export class GrowthWalletQueryService {
  static async dashboard(vendorId: string) {
    const policy = await ticketPolicy();
    const vendor = new Types.ObjectId(vendorId);
    const session = await mongoose.startSession();
    let snapshot!: {
      balance: { pending: number; available: number; reserved: number; redeemed: number; debt: number };
      stats: { grossPoints: number; netPoints: number; reversedPoints: number; qualifyingTickets: number; qualifyingSales: number; registeredCustomers: number; guestSales: number; lastProcessedAt: Date | null };
      spendByCurrency: Array<{ currency: string; cents: number }>;
      months: Array<{ month: string; points: number; tickets: number }>;
      nextClearAt: Date | null;
    };
    try {
      await session.withTransaction(async () => {
        const account = await GrowthAccount.findOne({ vendorId: vendor }).session(session).lean();
        const postings = await GrowthJournal.aggregate<{ _id: string; total: number }>([
          { $match: { vendorId: vendor } }, { $unwind: '$postings' },
          { $group: { _id: '$postings.account', total: { $sum: '$postings.delta' } } },
        ]).session(session);
        const sums = new Map(postings.map(p => [p._id,p.total]));
        const balance = { pending: 0, available: 0, reserved: 0, redeemed: 0 };
        for (const key of GROWTH_BUCKETS) {
          balance[key] = account ? account[key] : 0;
          if (balance[key] !== (sums.get(key) ?? 0)) throw new Error('Growth ledger reconciliation failed; balance is unavailable until repaired');
        }
        if (postings.reduce((sum,p) => sum+p.total,0) !== 0) throw new Error('Growth journal is unbalanced');
        const [metrics] = await GrowthAward.aggregate([ { $match: { vendorId: vendor } }, { $facet: {
          totals: [{ $group: { _id: null, grossPoints: { $sum: '$grossPoints' }, netPoints: { $sum: '$currentPoints' }, qualifyingTickets: { $sum: { $divide: ['$currentPoints','$pointsPerTicket'] } }, qualifyingSales: { $sum: { $cond: [{ $gt: ['$currentPoints',0] },1,0] } }, lastProcessedAt: { $max: '$processedAt' } } }],
          customers: [{ $match: { buyerId: { $exists: true, $ne: null }, currentPoints: { $gt: 0 } } }, { $group: { _id: '$buyerId' } }, { $count: 'count' }],
          guests: [{ $match: { buyerId: null, currentPoints: { $gt: 0 } } }, { $count: 'count' }],
          spend: [{ $group: { _id: '$currency', cents: { $sum: '$netSpendCents' } } }],
          months: [{ $group: { _id: { $dateToString: { format: '%Y-%m', date: '$earnedAt', timezone: 'UTC' } }, points: { $sum: '$currentPoints' }, tickets: { $sum: { $divide: ['$currentPoints','$pointsPerTicket'] } } } }, { $sort: { _id: 1 } }],
          clearing: [{ $match: { cleared: false, currentPoints: { $gt: 0 } } }, { $group: { _id: null, nextClearAt: { $min: '$clearAt' } } }],
        } } ]).session(session);
        const totals = metrics?.totals[0] ?? { grossPoints: 0, netPoints: 0, qualifyingTickets: 0, qualifyingSales: 0, lastProcessedAt: null };
        if (totals.netPoints !== balance.pending+balance.available+balance.reserved+balance.redeemed) throw new Error('Growth entitlement reconciliation failed; balance is unavailable until repaired');
        snapshot = { balance: { ...balance, available: Math.max(0,balance.available), debt: Math.max(0,-balance.available) },
          stats: { ...totals, reversedPoints: totals.grossPoints-totals.netPoints, registeredCustomers: metrics?.customers[0]?.count ?? 0, guestSales: metrics?.guests[0]?.count ?? 0 },
          spendByCurrency: (metrics?.spend ?? []).map((row: { _id: string; cents: number }) => ({ currency: row._id, cents: row.cents })),
          months: (metrics?.months ?? []).map((row: { _id: string; points: number; tickets: number }) => ({ month: row._id, points: row.points, tickets: row.tickets })),
          nextClearAt: metrics?.clearing[0]?.nextClearAt ?? null,
        };
      });
    } finally { await session.endSession(); }
    const [events,redemptions,redemptionCount,issues,candidates] = await Promise.all([
      Event.find({ vendorId: vendor, status: { $in: [EventStatus.PUBLISHED,EventStatus.ONGOING] } }).select('name startTime').sort({ createdAt: -1 }).limit(100).lean(),
      GrowthRedemption.find({ vendorId: vendor }).sort({ createdAt: -1, _id: -1 }).limit(50).lean(),
      GrowthRedemption.countDocuments({ vendorId: vendor }),
      GrowthIssue.find({ vendorId: vendor }).select('saleId message attempts updatedAt').sort({ updatedAt: -1 }).limit(10).lean(),
      TicketRewardsService.candidates(vendorId,1),
    ]);
    const failedSales = await GrowthIssue.countDocuments({ vendorId: vendor });
    return { ...snapshot, policy: { key: policy.key, startsAt: policy.startsAt, pointsPerTicket: policy.pointsPerTicket, holdSeconds: policy.holdSeconds, environment: 'dev', currencyCreditsEnabled: false, acquisitionEnabled: false, tierMultipliersEnabled: false },
      catalogue: GROWTH_OFFERS, events: events.map(e => ({ id: String(e._id), name: e.name })),
      redemptions: redemptions.map(r => ({ id: String(r._id), offerName: r.offerName, eventName: r.eventName, points: r.points, status: r.status, createdAt: r.createdAt, completedAt: r.completedAt, completionReference: r.completionReference })), redemptionCount,
      processing: { failedSales, hasMoreToSync: candidates.length > 0, issues: issues.map(i => ({ saleId: String(i.saleId), message: i.message, attempts: i.attempts })) },
    };
  }

  private static activityFilter(vendorId: string, input: GrowthActivityFilter): FilterQuery<GrowthJournalRecord> {
    const filter: FilterQuery<GrowthJournalRecord> = { vendorId: new Types.ObjectId(vendorId) };
    if (input.kind) filter.kind = input.kind;
    if (input.from || input.to) filter.createdAt = { ...(input.from ? { $gte: new Date(input.from+'T00:00:00.000Z') } : {}), ...(input.to ? { $lte: new Date(input.to+'T23:59:59.999Z') } : {}) };
    if (input.search) {
      const escaped = input.search.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
      filter.$or = [{ eventName: { $regex: escaped, $options: 'i' } }, { saleRef: { $regex: escaped, $options: 'i' } }, { note: { $regex: escaped, $options: 'i' } }];
    }
    return filter;
  }
  static async activity(vendorId: string, input: GrowthActivityFilter) {
    await ticketPolicy();
    const filter = this.activityFilter(vendorId,input);
    const [rows,total] = await Promise.all([
      GrowthJournal.find(filter).sort({ createdAt: -1, _id: -1 }).skip((input.page-1)*input.limit).limit(input.limit).lean(),
      GrowthJournal.countDocuments(filter),
    ]);
    return { entries: rows.map(row => ({ id: String(row._id), kind: row.kind, points: row.points, postings: row.postings, saleRef: row.saleRef, eventName: row.eventName, note: row.note, createdAt: row.createdAt })), total, page: input.page, limit: input.limit };
  }
  static async exportActivity(vendorId: string, input: GrowthActivityFilter) {
    const result = await this.activity(vendorId,{ ...input, page: 1, limit: 10001 });
    if (result.total > 10000) throw new HttpError(400,'Narrow the export date range to at most 10,000 entries');
    return '\uFEFF'+ExportService.arrayToCSV([
      ['Journal reference','Date UTC','Kind','Event','Sale','Points','Unit','Postings','Note'],
      ...result.entries.map(e => [e.id,new Date(e.createdAt).toISOString(),e.kind,e.eventName.trim(),e.saleRef ?? '',e.points,'points',JSON.stringify(e.postings),e.note.trim()]),
    ]);
  }
}
