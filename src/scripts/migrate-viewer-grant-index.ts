/** Run after the event-aware API revision serves all traffic. */
import mongoose from 'mongoose';
import { OrganizerViewerGrant } from '../models/organizerViewerGrant.model';
export async function migrateViewerGrantIndex(): Promise<void> {
  await OrganizerViewerGrant.createIndexes();
  const indexes = await OrganizerViewerGrant.collection.indexes();
  if (indexes.some(index => index.name === 'ownerId_1_buyerId_1' && index.unique)) {
    await OrganizerViewerGrant.collection.dropIndex('ownerId_1_buyerId_1');
  }
}
if (require.main === module) {
  (async () => {
    if (!process.env['MONGODB_URI']) throw new Error('MONGODB_URI is required');
    await mongoose.connect(process.env['MONGODB_URI'], { autoIndex: false });
    try { await migrateViewerGrantIndex(); } finally { await mongoose.disconnect(); }
  })().catch(error => { console.error(error); process.exitCode = 1; });
}
