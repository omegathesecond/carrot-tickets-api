/** Explicit DEV metadata migration. Preserves every journal amount and posting.
 * No compatibility reader or production invocation exists. Deploy while dev is
 * paused, then start v2; never rewrite a financial posting to reconcile a mismatch. */
import mongoose from "mongoose";
import { createHash } from "crypto";
async function main() {
  const uri = process.env["MONGODB_URI"];
  if (
    process.env["NODE_ENV"] !== "development" ||
    !uri ||
    new URL(uri).pathname !== "/carrot-tickets-dev"
  )
    throw new Error("Explicit carrot-tickets-dev migration only");
  await mongoose.connect(uri, { autoIndex: false });
  try {
    const db = mongoose.connection.db;
    const financialSnapshot = async () => {
      const accounts = await db
        .collection("growthaccounts")
        .find({})
        .sort({ _id: 1 })
        .toArray();
      const journals = await db
        .collection("growthjournals")
        .find({})
        .sort({ _id: 1 })
        .toArray();
      const requests = await db
        .collection("growthredemptions")
        .find({})
        .sort({ _id: 1 })
        .toArray();
      return createHash("sha256")
        .update(
          JSON.stringify({
            accounts: accounts.map((a) => [
              a._id,
              a.vendorId,
              a.pending,
              a.available,
              a.reserved,
              a.redeemed,
            ]),
            journals: journals.map((j) => [
              j._id,
              j.vendorId,
              j.operationKey,
              j.amount ?? j.points,
              j.postings,
            ]),
            requests: requests.map((r) => [
              r._id,
              r.vendorId,
              r.amount ?? r.points,
              r.status,
            ]),
          }),
        )
        .digest("hex");
    };
    const before = await financialSnapshot();
    for (const name of [
      "growthaccounts",
      "growthjournals",
      "growthredemptions",
    ]) {
      const c = db.collection(name);
      await c.updateMany(
        { asset: { $exists: false } },
        { $set: { asset: "points" } },
      );
      if (name !== "growthaccounts")
        await c.updateMany(
          { amount: { $exists: false }, points: { $exists: true } },
          { $rename: { points: "amount" } },
        );
    }
    const old = await db
      .collection("growthawards")
      .find({ currentTicketCount: { $exists: false } })
      .toArray();
    for (const a of old) {
      if (a.currentPoints % a.pointsPerTicket !== 0)
        throw new Error("Unexpected v1 ticket amount");
      await db.collection("growthawards").updateOne(
        { _id: a._id },
        {
          $set: {
            currentTicketCount: a.currentPoints / a.pointsPerTicket,
            multiplierBps: 10000,
            level: "Starter",
          },
        },
      );
    }
    await db
      .collection("growthpolicies")
      .updateMany({ paused: { $exists: false } }, { $set: { paused: false } });
    for (const [name, index] of [
      ["growthaccounts", "vendorId_1"],
      ["growthjournals", "vendorId_1_operationKey_1"],
    ]) {
      const c = db.collection(name!);
      if ((await c.indexes()).some((i) => i.name === index))
        await c.dropIndex(index!);
    }
    const after = await financialSnapshot();
    if (before !== after)
      throw new Error(
        "Financial state changed during the dev metadata migration",
      );
    console.log(
      JSON.stringify({
        devOnly: true,
        journalAmountsPreserved: true,
        financialHash: after,
        awardMetadataMigrated: old.length,
      }),
    );
  } finally {
    await mongoose.disconnect();
  }
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
