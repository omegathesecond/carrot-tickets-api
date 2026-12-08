import mongoose from 'mongoose';
import { Event } from '@models/event.model';
import { Ticket } from '@models/ticket.model';
import { TicketSale } from '@models/ticketSale.model';
import { TicketScan } from '@models/ticketScan.model';
import { EventStatus } from '@interfaces/event.interface';
import { TicketStatus, PaymentMethod, PaymentStatus, SalesChannel } from '@interfaces/ticket.interface';

// A ticket stays SOLD once the holder is scanned in — CHECKED_IN is a sold
// ticket that has arrived, not one fewer sale. Every "tickets sold" figure
// counts both, so the number never shrinks over the night as attendees check in.
const SOLD_TICKET_STATUSES = [TicketStatus.SOLD, TicketStatus.CHECKED_IN];

// What a sale is still worth after refunds. TicketService.refundTicket keeps
// the sale COMPLETED (the money was collected) and records the refunded
// tickets on it as refundedQuantity / refundedAmount, so every sale-based
// figure below reads the net. $ifNull: sales written before the counters
// existed carry no field and count as unrefunded (backfill:sale-refunds
// fills them in from the refunded Ticket docs).
const NET_SALE_AMOUNT = { $subtract: ['$totalAmount', { $ifNull: ['$refundedAmount', 0] }] };
const NET_SALE_QUANTITY = { $subtract: ['$quantity', { $ifNull: ['$refundedQuantity', 0] }] };
const TICKETS_SOLD_SUM = { $sum: NET_SALE_QUANTITY };

// Revenue that belongs to the ORGANIZER. A reseller allocation-block sale
// (isAllocation) is money held for the reseller's settlement — never the
// organizer's — so it's summed as 0 here. Counts/attendance are deliberately
// left untouched, so the organizer still sees those seats as sold.
const ORGANIZER_REVENUE_SUM = { $sum: { $cond: [{ $ne: ['$isAllocation', true] }, NET_SALE_AMOUNT, 0] } };

export interface AnalyticsQuery {
  vendorId: string;
  startDate?: Date;
  endDate?: Date;
  eventId?: string;
  isSuperAdmin?: boolean;
  channel?: SalesChannel;
}

export interface DashboardStats {
  events: {
    total: number;
    draft: number;
    published: number;
    completed: number;
    cancelled: number;
  };
  tickets: {
    totalSold: number;
    totalRevenue: number;
    totalCheckedIn: number;
    checkInRate: number;
  };
  sales: {
    totalSales: number;
    cashSales: number;
    walletSales: number;
    momoSales: number;
    cashRevenue: number;
    walletRevenue: number;
    momoRevenue: number;
  };
  recentActivity: {
    recentSales: any[];
    recentScans: any[];
    upcomingEvents: any[];
  };
}

export interface SalesStats {
  period: string;
  totalSales: number;
  totalRevenue: number;
  ticketsSold: number;
  averageOrderValue: number;
  salesByPaymentMethod: {
    cash: { count: number; revenue: number };
    wallet: { count: number; revenue: number };
    momo: { count: number; revenue: number };
  };
  salesByEvent: Array<{
    eventId: string;
    eventName: string;
    ticketsSold: number;
    revenue: number;
  }>;
}

export interface RevenueStats {
  period: string;
  totalRevenue: number;
  ticketsSold: number;
  averageTicketPrice: number;
  revenueByEvent: Array<{
    eventId: string;
    eventName: string;
    revenue: number;
    ticketsSold: number;
  }>;
  revenueByPaymentMethod: Array<{
    method: PaymentMethod;
    amount: number;
    count: number;
  }>;
  dailyRevenue?: Array<{
    date: string;
    revenue: number;
    ticketsSold: number;
  }>;
  revenueByChannel: Array<{
    channel: SalesChannel;
    amount: number;
    count: number;
  }>;
  topResellerSources: Array<{
    resellerName: string;
    hubName: string;
    amount: number;
    count: number;
  }>;
}

export class AnalyticsService {
  /**
   * Get dashboard statistics
   */
  static async getDashboardStats(query: AnalyticsQuery): Promise<any> {
    try {
      const { vendorId, startDate, endDate, eventId, isSuperAdmin = false, channel } = query;

      // Build date filter
      const dateFilter: any = {};
      if (startDate || endDate) {
        dateFilter.createdAt = {};
        if (startDate) dateFilter.createdAt.$gte = startDate;
        if (endDate) dateFilter.createdAt.$lte = endDate;
      }

      // Build vendor filter - skip for superadmin
      const vendorFilter: any = {};
      if (!isSuperAdmin) {
        vendorFilter.vendorId = new mongoose.Types.ObjectId(vendorId);
      }

      // Get event stats
      const eventStats = await Event.aggregate([
        { $match: { ...vendorFilter, ...dateFilter, ...(eventId ? { _id: new mongoose.Types.ObjectId(eventId) } : {}) } },
        {
          $group: {
            _id: '$status',
            count: { $sum: 1 }
          }
        }
      ]);

      const events = {
        total: 0,
        draft: 0,
        published: 0,
        completed: 0,
        cancelled: 0
      };

      eventStats.forEach(stat => {
        events.total += stat.count;
        if (stat._id === EventStatus.DRAFT) events.draft = stat.count;
        if (stat._id === EventStatus.PUBLISHED) events.published = stat.count;
        if (stat._id === EventStatus.COMPLETED) events.completed = stat.count;
        if (stat._id === EventStatus.CANCELLED) events.cancelled = stat.count;
      });

      // Everything a customer can be scanned in with — wristband/tag batches
      // included. Only the check-in rate uses this, so its denominator matches
      // the scans it is compared against.
      const admissionsFilter: any = { ...vendorFilter, paymentStatus: PaymentStatus.COMPLETED, ...(eventId ? { eventId: new mongoose.Types.ObjectId(eventId) } : {}) };
      if (startDate || endDate) {
        admissionsFilter.soldAt = {};
        if (startDate) admissionsFilter.soldAt.$gte = startDate;
        if (endDate) admissionsFilter.soldAt.$lte = endDate;
      }
      if (channel) admissionsFilter.channel = channel;
      // Sales figures: wristband/tag batches are platform-printed, zero-amount
      // admissions, not sales (see getEventAnalytics) — left out unless the
      // caller asks for that channel explicitly.
      const salesFilter: any = channel
        ? admissionsFilter
        : { ...admissionsFilter, channel: { $ne: SalesChannel.WRISTBAND } };

      // Build ticket filter for count
      const ticketFilter: any = { status: TicketStatus.CHECKED_IN, ...dateFilter, ...(eventId ? { eventId: new mongoose.Types.ObjectId(eventId) } : {}) };
      if (!isSuperAdmin) {
        ticketFilter.vendorId = vendorId;
      }

      const [ticketsSoldResult, admissionsResult, totalRevenueResult, checkedInCount] = await Promise.all([
        TicketSale.aggregate([
          { $match: salesFilter },
          { $group: { _id: null, total: TICKETS_SOLD_SUM } }
        ]),
        TicketSale.aggregate([
          { $match: admissionsFilter },
          { $group: { _id: null, total: TICKETS_SOLD_SUM } }
        ]),
        TicketSale.aggregate([
          { $match: salesFilter },
          { $group: { _id: null, total: ORGANIZER_REVENUE_SUM } }
        ]),
        Ticket.countDocuments(ticketFilter)
      ]);

      const totalSold = ticketsSoldResult[0]?.total || 0;
      const totalAdmissions = admissionsResult[0]?.total || 0;
      const totalRevenue = totalRevenueResult[0]?.total || 0;
      const checkInRate = totalAdmissions > 0 ? (checkedInCount / totalAdmissions) * 100 : 0;

      const tickets = {
        totalSold,
        totalRevenue,
        totalCheckedIn: checkedInCount,
        checkInRate: Math.round(checkInRate * 100) / 100
      };

      // Get sales stats by payment method
      const salesByMethod = await TicketSale.aggregate([
        { $match: salesFilter },
        {
          $group: {
            _id: '$paymentMethod',
            count: { $sum: 1 },
            revenue: ORGANIZER_REVENUE_SUM
          }
        }
      ]);

      const sales = {
        totalSales: 0,
        cashSales: 0,
        walletSales: 0,
        momoSales: 0,
        cashRevenue: 0,
        walletRevenue: 0,
        momoRevenue: 0
      };

      salesByMethod.forEach(stat => {
        sales.totalSales += stat.count;
        if (stat._id === PaymentMethod.CASH) {
          sales.cashSales = stat.count;
          sales.cashRevenue = stat.revenue;
        } else if (stat._id === PaymentMethod.KESHLESS_WALLET) {
          sales.walletSales = stat.count;
          sales.walletRevenue = stat.revenue;
        } else if (stat._id === PaymentMethod.MTN_MOMO) {
          sales.momoSales = stat.count;
          sales.momoRevenue = stat.revenue;
        }
      });

      // Get recent activity
      const recentActivityFilter: any = { ...(isSuperAdmin ? {} : { vendorId: new mongoose.Types.ObjectId(vendorId) }), ...(eventId ? { eventId: new mongoose.Types.ObjectId(eventId) } : {}) };
      // Organizers only see paid sales in the Recent Sales widget; failed and
      // pending payment attempts are visible to Carrot super-admins only.
      // (Scans have no paymentStatus, so keep this off the shared filter.)
      const recentSalesFilter: any = isSuperAdmin
        ? recentActivityFilter
        : { ...recentActivityFilter, paymentStatus: PaymentStatus.COMPLETED };
      const upcomingEventsFilter: any = {
        status: EventStatus.PUBLISHED,
        eventDate: { $gte: new Date() },
        ...(eventId ? { _id: new mongoose.Types.ObjectId(eventId) } : {})
      };
      if (!isSuperAdmin) {
        upcomingEventsFilter.vendorId = new mongoose.Types.ObjectId(vendorId);
      }

      const [recentSales, recentScans, upcomingEvents] = await Promise.all([
        TicketSale.find(recentSalesFilter)
          .populate('eventId', 'name venue')
          .sort({ soldAt: -1 })
          .limit(5)
          .lean(),
        TicketScan.find(recentActivityFilter)
          .populate('ticketId')
          .populate('eventId', 'name venue')
          .sort({ scannedAt: -1 })
          .limit(5)
          .lean(),
        Event.find(upcomingEventsFilter)
          .sort({ eventDate: 1 })
          .limit(5)
          .lean()
      ]);

      return {
        // Flat structure for frontend compatibility
        totalRevenue: tickets.totalRevenue,
        ticketsSold: tickets.totalSold,
        activeEvents: events.published, // Active = published events
        todayScans: tickets.totalCheckedIn, // Using total checked in as proxy for scans
        revenueChange: 0, // TODO: Calculate based on previous period
        salesChange: 0, // TODO: Calculate based on previous period
        eventsChange: 0, // TODO: Calculate based on previous period
        scansChange: 0, // TODO: Calculate based on previous period
        // Nested structure for detailed views
        events,
        tickets,
        sales,
        recentActivity: {
          recentSales,
          recentScans,
          upcomingEvents
        }
      };
    } catch (error: any) {
      console.error('Get dashboard stats error:', error);
      throw new Error(error.message || 'Failed to fetch dashboard statistics');
    }
  }

  /**
   * Get sales statistics
   */
  static async getSalesStats(query: AnalyticsQuery): Promise<SalesStats> {
    try {
      const { vendorId, startDate, endDate, eventId, isSuperAdmin = false, channel } = query;

      // Build filter - skip vendorId for superadmin
      const filter: any = {
        paymentStatus: PaymentStatus.COMPLETED
      };
      if (!isSuperAdmin) {
        filter.vendorId = new mongoose.Types.ObjectId(vendorId);
      }

      if (eventId) filter.eventId = new mongoose.Types.ObjectId(eventId);
      // Wristband/tag batches are platform-printed, zero-amount admissions,
      // not sales (see getEventAnalytics) — left out unless asked for.
      filter.channel = channel ?? { $ne: SalesChannel.WRISTBAND };

      if (startDate || endDate) {
        filter.soldAt = {};
        if (startDate) filter.soldAt.$gte = startDate;
        if (endDate) filter.soldAt.$lte = endDate;
      }

      // Get overall stats
      const overallStats = await TicketSale.aggregate([
        { $match: filter },
        {
          $group: {
            _id: null,
            totalSales: { $sum: 1 },
            totalRevenue: ORGANIZER_REVENUE_SUM,
            ticketsSold: TICKETS_SOLD_SUM
          }
        }
      ]);

      const stats = overallStats[0] || { totalSales: 0, totalRevenue: 0, ticketsSold: 0 };
      const averageOrderValue = stats.totalSales > 0 ? stats.totalRevenue / stats.totalSales : 0;

      // Sales by payment method
      const methodStats = await TicketSale.aggregate([
        { $match: filter },
        {
          $group: {
            _id: '$paymentMethod',
            count: { $sum: 1 },
            revenue: ORGANIZER_REVENUE_SUM
          }
        }
      ]);

      const salesByPaymentMethod = {
        cash: { count: 0, revenue: 0 },
        wallet: { count: 0, revenue: 0 },
        momo: { count: 0, revenue: 0 }
      };

      methodStats.forEach(stat => {
        if (stat._id === PaymentMethod.CASH) {
          salesByPaymentMethod.cash = { count: stat.count, revenue: stat.revenue };
        } else if (stat._id === PaymentMethod.KESHLESS_WALLET) {
          salesByPaymentMethod.wallet = { count: stat.count, revenue: stat.revenue };
        } else if (stat._id === PaymentMethod.MTN_MOMO) {
          salesByPaymentMethod.momo = { count: stat.count, revenue: stat.revenue };
        }
      });

      // Sales by event
      const eventStats = await TicketSale.aggregate([
        { $match: filter },
        {
          $group: {
            _id: '$eventId',
            ticketsSold: TICKETS_SOLD_SUM,
            revenue: ORGANIZER_REVENUE_SUM
          }
        },
        { $sort: { revenue: -1 } },
        {
          $lookup: {
            from: 'events',
            localField: '_id',
            foreignField: '_id',
            as: 'event'
          }
        },
        { $unwind: '$event' }
      ]);

      const salesByEvent = eventStats.map(stat => ({
        eventId: stat._id.toString(),
        eventName: stat.event.name,
        ticketsSold: stat.ticketsSold,
        revenue: stat.revenue
      }));

      const period = this.getPeriodString(startDate, endDate);

      return {
        period,
        totalSales: stats.totalSales,
        totalRevenue: stats.totalRevenue,
        ticketsSold: stats.ticketsSold,
        averageOrderValue: Math.round(averageOrderValue * 100) / 100,
        salesByPaymentMethod,
        salesByEvent
      };
    } catch (error: any) {
      console.error('Get sales stats error:', error);
      throw new Error(error.message || 'Failed to fetch sales statistics');
    }
  }

  /**
   * Get revenue statistics with time series data
   */
  static async getRevenueStats(
    query: AnalyticsQuery & { groupBy?: 'daily' | 'weekly' | 'monthly' }
  ): Promise<RevenueStats> {
    try {
      const { vendorId, startDate, endDate, eventId, groupBy = 'daily', isSuperAdmin = false, channel } = query;

      // Build filter - skip vendorId for superadmin
      const filter: any = {
        paymentStatus: PaymentStatus.COMPLETED
      };
      if (!isSuperAdmin) {
        filter.vendorId = new mongoose.Types.ObjectId(vendorId);
      }

      if (eventId) filter.eventId = new mongoose.Types.ObjectId(eventId);
      // Wristband/tag batches are platform-printed, zero-amount admissions,
      // not sales (see getEventAnalytics) — left out unless asked for.
      filter.channel = channel ?? { $ne: SalesChannel.WRISTBAND };

      if (startDate || endDate) {
        filter.soldAt = {};
        if (startDate) filter.soldAt.$gte = startDate;
        if (endDate) filter.soldAt.$lte = endDate;
      }

      // Get total revenue by payment method
      const methodStats = await TicketSale.aggregate([
        { $match: filter },
        {
          $group: {
            _id: '$paymentMethod',
            revenue: ORGANIZER_REVENUE_SUM
          }
        }
      ]);

      let totalRevenue = 0;
      let cashRevenue = 0;
      let walletRevenue = 0;

      methodStats.forEach(stat => {
        totalRevenue += stat.revenue;
        if (stat._id === PaymentMethod.CASH) cashRevenue = stat.revenue;
        if (stat._id === PaymentMethod.KESHLESS_WALLET) walletRevenue = stat.revenue;
      });

      // Revenue by day/week/month
      const dateGrouping = this.getDateGrouping(groupBy);
      const revenueByTime = await TicketSale.aggregate([
        { $match: filter },
        {
          $group: {
            _id: dateGrouping,
            revenue: ORGANIZER_REVENUE_SUM,
            ticketsSold: TICKETS_SOLD_SUM
          }
        },
        { $sort: { _id: 1 } }
      ]);

      const dailyRevenue = revenueByTime.map(stat => ({
        date: this.formatDate(stat._id, groupBy),
        revenue: stat.revenue,
        ticketsSold: stat.ticketsSold
      }));

      // Revenue by event
      const eventStats = await TicketSale.aggregate([
        { $match: filter },
        {
          $group: {
            _id: '$eventId',
            revenue: ORGANIZER_REVENUE_SUM,
            ticketsSold: TICKETS_SOLD_SUM
          }
        },
        { $sort: { revenue: -1 } },
        {
          $lookup: {
            from: 'events',
            localField: '_id',
            foreignField: '_id',
            as: 'event'
          }
        },
        { $unwind: '$event' }
      ]);

      const revenueByEvent = eventStats.map(stat => ({
        eventId: stat._id.toString(),
        eventName: stat.event.name,
        revenue: stat.revenue,
        ticketsSold: stat.ticketsSold
      }));

      // Calculate total tickets sold
      const totalTicketsSold = await TicketSale.aggregate([
        { $match: filter },
        {
          $group: {
            _id: null,
            total: TICKETS_SOLD_SUM
          }
        }
      ]);
      const ticketsSold = totalTicketsSold[0]?.total || 0;

      // Calculate average ticket price
      const averageTicketPrice = ticketsSold > 0 ? totalRevenue / ticketsSold : 0;

      // Build payment method breakdown array
      const paymentMethodStats = await TicketSale.aggregate([
        { $match: filter },
        {
          $group: {
            _id: '$paymentMethod',
            amount: ORGANIZER_REVENUE_SUM,
            count: { $sum: 1 }
          }
        }
      ]);

      const revenueByPaymentMethod = paymentMethodStats.map(stat => ({
        method: stat._id as PaymentMethod,
        amount: stat.amount,
        count: stat.count
      }));

      // Revenue by channel — "where bought"
      const channelStats = await TicketSale.aggregate([
        { $match: filter },
        { $group: { _id: '$channel', amount: { $sum: NET_SALE_AMOUNT }, count: { $sum: 1 } } },
        { $sort: { amount: -1 } }
      ]);
      const revenueByChannel = channelStats.map(stat => ({
        channel: stat._id as SalesChannel,
        amount: stat.amount,
        count: stat.count
      }));

      // Top reseller sources (reseller + hub) for the reseller_pos slice
      const sourceStats = await TicketSale.aggregate([
        { $match: { ...filter, channel: SalesChannel.RESELLER_POS } },
        { $group: { _id: { resellerId: '$resellerId', hubId: '$hubId' }, amount: { $sum: NET_SALE_AMOUNT }, count: { $sum: 1 } } },
        { $sort: { amount: -1 } },
        { $limit: 10 },
        { $lookup: { from: 'resellers', localField: '_id.resellerId', foreignField: '_id', as: 'reseller' } },
        { $lookup: { from: 'resellerhubs', localField: '_id.hubId', foreignField: '_id', as: 'hub' } }
      ]);
      const topResellerSources = sourceStats.map(stat => ({
        resellerName: stat.reseller?.[0]?.name || 'Unknown reseller',
        hubName: stat.hub?.[0]?.name || 'Unknown hub',
        amount: stat.amount,
        count: stat.count
      }));

      const period = this.getPeriodString(startDate, endDate);

      return {
        period,
        totalRevenue,
        ticketsSold,
        averageTicketPrice,
        revenueByEvent,
        revenueByPaymentMethod,
        dailyRevenue,
        revenueByChannel,
        topResellerSources
      };
    } catch (error: any) {
      console.error('Get revenue stats error:', error);
      throw new Error(error.message || 'Failed to fetch revenue statistics');
    }
  }

  /**
   * Get event-specific analytics
   */
  static async getEventAnalytics(eventId: string, vendorId: string, isSuperAdmin: boolean = false) {
    try {
      // Build event query - skip vendorId for superadmin
      const eventQuery: any = { _id: new mongoose.Types.ObjectId(eventId) };
      if (!isSuperAdmin) {
        eventQuery.vendorId = new mongoose.Types.ObjectId(vendorId);
      }

      const event = await Event.findOne(eventQuery);
      if (!event) {
        throw new Error('Event not found');
      }

      // Build filter for queries - skip vendorId for superadmin
      const eventIdFilter: any = { eventId: new mongoose.Types.ObjectId(eventId) };
      if (!isSuperAdmin) {
        eventIdFilter.vendorId = new mongoose.Types.ObjectId(vendorId);
      }

      // Wristband/tag batches (TicketService.issueWristbandBatch) are
      // platform-printed, zero-amount admission tickets, not sales — mixing
      // them into "tickets sold" / "total sales" makes an organizer's count
      // look inflated against what they actually collected. They're reported
      // separately as `tagsPrinted` and excluded from the real-sale figures.
      const wristbandSaleIds = await TicketSale.distinct('_id', {
        ...eventIdFilter,
        paymentStatus: PaymentStatus.COMPLETED,
        channel: SalesChannel.WRISTBAND
      });
      const realSaleFilter = {
        ...eventIdFilter,
        paymentStatus: PaymentStatus.COMPLETED,
        channel: { $ne: SalesChannel.WRISTBAND }
      };

      // Get sales data
      const [
        totalSales,
        totalRevenue,
        ticketsSold,
        allTicketsSoldStatus,
        checkedInCount,
        realSoldByType,
        tagsPrintedAgg,
        cashSalesAgg
      ] = await Promise.all([
        TicketSale.countDocuments(realSaleFilter),
        TicketSale.aggregate([
          { $match: realSaleFilter },
          { $group: { _id: null, total: ORGANIZER_REVENUE_SUM } }
        ]),
        Ticket.countDocuments({
          ...eventIdFilter,
          status: { $in: SOLD_TICKET_STATUSES },
          saleId: { $nin: wristbandSaleIds }
        }),
        // Same-shape count including wristband tickets — kept only to
        // preserve the existing check-in-rate math below unchanged.
        Ticket.countDocuments({ ...eventIdFilter, status: TicketStatus.SOLD }),
        Ticket.countDocuments({ ...eventIdFilter, status: TicketStatus.CHECKED_IN }),
        // Per-type breakdown, wristband batches excluded — same status
        // filter as `ticketsSold` above, so the two stay consistent. Revenue
        // is the face value of the tickets still held, so it drops with refunds.
        Ticket.aggregate([
          { $match: { ...eventIdFilter, status: { $in: SOLD_TICKET_STATUSES }, saleId: { $nin: wristbandSaleIds } } },
          { $group: { _id: '$ticketType', sold: { $sum: 1 }, revenue: { $sum: '$price' } } }
        ]),
        TicketSale.aggregate([
          {
            $match: {
              ...eventIdFilter,
              paymentStatus: PaymentStatus.COMPLETED,
              channel: SalesChannel.WRISTBAND
            }
          },
          // Printed-tag count, not a sale figure — gross on purpose.
          { $group: { _id: null, total: { $sum: '$quantity' } } }
        ]),
        TicketSale.aggregate([
          { $match: { ...realSaleFilter, paymentMethod: PaymentMethod.CASH } },
          { $group: { _id: null, total: ORGANIZER_REVENUE_SUM } }
        ])
      ]);

      const revenue = totalRevenue[0]?.total || 0;
      const tagsPrinted = tagsPrintedAgg[0]?.total || 0;
      const cashSales = cashSalesAgg[0]?.total || 0;
      const checkInRate = allTicketsSoldStatus > 0 ? (checkedInCount / allTicketsSoldStatus) * 100 : 0;

      return {
        event: {
          id: event._id,
          name: event.name,
          venue: event.venue,
          eventDate: event.eventDate,
          status: event.status
        },
        sales: {
          totalSales,
          totalRevenue: revenue,
          ticketsSold,
          tagsPrinted,
          cashSales,
          checkedIn: checkedInCount,
          checkInRate: Math.round(checkInRate * 100) / 100
        },
        ticketTypes: event.ticketTypes.map(tt => {
          const realSoldStats = realSoldByType.find(s => s._id === tt.name);
          return {
            name: tt.name,
            price: tt.price,
            quantity: tt.quantity,
            // Wristband/tag batches and refunded tickets excluded — see
            // `ticketsSold` above. Persisted tt.sold (inventory/available)
            // is untouched.
            sold: realSoldStats?.sold || 0,
            available: tt.available,
            revenue: realSoldStats?.revenue || 0
          };
        })
      };
    } catch (error: any) {
      console.error('Get event analytics error:', error);
      throw new Error(error.message || 'Failed to fetch event analytics');
    }
  }

  /**
   * Live per-event sales summary for the event detail / ticket-config admin
   * view. event.totalTicketsSold and ticketTypes[].sold are persisted
   * counters incremented for every issued ticket, wristband/tag batches
   * included — they make an organizer's "Sold" figure look inflated against
   * what they actually collected. This recomputes the real (non-wristband)
   * count live, so it's correct for events that already carry an inflated
   * counter without needing a backfill. Unlike getEventAnalytics's
   * `sales.ticketsSold`, sold tickets that have since been checked in still
   * count here — this must not shrink as people scan in at the gate.
   */
  static async getEventSalesSummary(eventId: string, vendorId: string, isSuperAdmin: boolean = false) {
    try {
      const eventIdFilter: any = { eventId: new mongoose.Types.ObjectId(eventId) };
      if (!isSuperAdmin) {
        eventIdFilter.vendorId = new mongoose.Types.ObjectId(vendorId);
      }

      const wristbandSaleIds = await TicketSale.distinct('_id', {
        ...eventIdFilter,
        paymentStatus: PaymentStatus.COMPLETED,
        channel: SalesChannel.WRISTBAND
      });
      const realSaleFilter = {
        ...eventIdFilter,
        paymentStatus: PaymentStatus.COMPLETED,
        channel: { $ne: SalesChannel.WRISTBAND }
      };

      const [ticketsSold, tagsPrinted, cashSalesAgg, soldByType, tagsByType] = await Promise.all([
        Ticket.countDocuments({ ...eventIdFilter, status: { $in: SOLD_TICKET_STATUSES }, saleId: { $nin: wristbandSaleIds } }),
        Ticket.countDocuments({ ...eventIdFilter, saleId: { $in: wristbandSaleIds } }),
        TicketSale.aggregate([
          { $match: { ...realSaleFilter, paymentMethod: PaymentMethod.CASH } },
          { $group: { _id: null, total: ORGANIZER_REVENUE_SUM } }
        ]),
        Ticket.aggregate([
          { $match: { ...eventIdFilter, status: { $in: SOLD_TICKET_STATUSES }, saleId: { $nin: wristbandSaleIds } } },
          { $group: { _id: '$ticketType', sold: { $sum: 1 } } }
        ]),
        Ticket.aggregate([
          { $match: { ...eventIdFilter, saleId: { $in: wristbandSaleIds } } },
          { $group: { _id: '$ticketType', count: { $sum: 1 } } }
        ])
      ]);

      return {
        ticketsSold,
        tagsPrinted,
        cashSales: cashSalesAgg[0]?.total || 0,
        ticketTypes: soldByType.map(s => ({ name: s._id as string, sold: s.sold as number })),
        tagsPrintedByType: tagsByType.map(t => ({ name: t._id as string, count: t.count as number }))
      };
    } catch (error: any) {
      console.error('Get event sales summary error:', error);
      throw new Error(error.message || 'Failed to fetch event sales summary');
    }
  }

  /**
   * Helper: Get date grouping for aggregation
   */
  private static getDateGrouping(groupBy: 'daily' | 'weekly' | 'monthly') {
    switch (groupBy) {
      case 'daily':
        return {
          year: { $year: '$soldAt' },
          month: { $month: '$soldAt' },
          day: { $dayOfMonth: '$soldAt' }
        };
      case 'weekly':
        return {
          year: { $year: '$soldAt' },
          week: { $week: '$soldAt' }
        };
      case 'monthly':
        return {
          year: { $year: '$soldAt' },
          month: { $month: '$soldAt' }
        };
      default:
        return {
          year: { $year: '$soldAt' },
          month: { $month: '$soldAt' },
          day: { $dayOfMonth: '$soldAt' }
        };
    }
  }

  /**
   * Helper: Format date based on grouping
   */
  private static formatDate(dateObj: any, groupBy: 'daily' | 'weekly' | 'monthly'): string {
    if (groupBy === 'daily') {
      return `${dateObj.year}-${String(dateObj.month).padStart(2, '0')}-${String(dateObj.day).padStart(2, '0')}`;
    } else if (groupBy === 'weekly') {
      return `${dateObj.year}-W${String(dateObj.week).padStart(2, '0')}`;
    } else {
      return `${dateObj.year}-${String(dateObj.month).padStart(2, '0')}`;
    }
  }

  /**
   * Helper: Get period string
   */
  private static getPeriodString(startDate?: Date, endDate?: Date): string {
    if (!startDate && !endDate) return 'All time';
    if (startDate && !endDate) return `From ${startDate.toLocaleDateString()}`;
    if (!startDate && endDate) return `Until ${endDate.toLocaleDateString()}`;
    return `${startDate!.toLocaleDateString()} - ${endDate!.toLocaleDateString()}`;
  }
}
