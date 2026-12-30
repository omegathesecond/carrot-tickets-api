import mongoose from 'mongoose';
import { TagWithdrawalRequest, walletScope } from '@models/tagWithdrawalRequest.model';

/** Preserve historical evidence while giving each wallet one payable request. */
export async function migrateTagWithdrawalDedup() {
  const collection = TagWithdrawalRequest.collection;
  const groups = await collection.aggregate<{ _id: mongoose.Types.ObjectId }>([{ $match: walletScope }, { $group: { _id: '$walletId' } }]).toArray();
  let archived = 0;
  for (const group of groups) {
    const session = await mongoose.startSession();
    let archivedThisGroup = 0;
    try { await session.withTransaction(async () => {
      archivedThisGroup = 0;
      const rows = await collection.find({ walletId: group._id }, { session }).sort({ createdAt: 1, _id: 1 }).toArray();
      const paid = rows.filter(row => row.status === 'paid');
      const active = rows.filter(row => row.active);
      if (paid.length > 1 || active.length > 1 || paid.length && active.length)
        throw new Error(`Conflicting payouts require reconciliation for wallet ${group._id}`);
      const canonical = paid[0] || active[0] || rows[0];
      if (!canonical) return;
      for (const row of rows) {
        if (String(row._id) === String(canonical._id) || row.canonical === false && String(row.duplicateOf) === String(canonical._id)) continue;
        await collection.updateOne({ _id: row._id }, { $set: { canonical: false, duplicateOf: canonical._id, active: false },
          $push: { history: { status: row.status, at: new Date(), by: 'withdrawal-dedup-migration', note: `Duplicate archived under request ${canonical._id}; original evidence retained.` } } }, { session });
        archivedThisGroup++;
      }
      await collection.updateOne({ _id: canonical._id }, { $set: { canonical: true }, $unset: { duplicateOf: '' } }, { session });
    }); archived += archivedThisGroup; } finally { await session.endSession(); }
  }
  await collection.createIndex({ walletId: 1 }, { name: 'one_tag_withdrawal_per_wallet', unique: true, partialFilterExpression: { canonical: true } });
  return { wallets: groups.length, archived };
}
