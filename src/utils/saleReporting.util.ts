/** Shared net sale expressions: refunded counters are written by TicketService. */
export const NET_SALE_AMOUNT = { $subtract: ['$totalAmount', { $ifNull: ['$refundedAmount', 0] }] };
export const NET_SALE_QUANTITY = { $subtract: ['$quantity', { $ifNull: ['$refundedQuantity', 0] }] };
