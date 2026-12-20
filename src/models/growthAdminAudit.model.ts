import { Schema, model, Types } from "mongoose";

interface GrowthAdminAuditRecord {
  actorId: Types.ObjectId;
  action: "settlement-refund";
  targetId: Types.ObjectId;
  eventId: Types.ObjectId;
  currency: "SZL" | "ZAR";
  previousAmount: number;
  amount: number;
  createdAt: Date;
}
const audit = new Schema<GrowthAdminAuditRecord>({
  actorId: {type: Schema.Types.ObjectId, required: true, immutable: true},
  action: {type: String, enum: ["settlement-refund"], required: true, immutable: true},
  targetId: {type: Schema.Types.ObjectId, required: true, immutable: true},
  eventId: {type: Schema.Types.ObjectId, required: true, immutable: true},
  currency: {type: String, enum: ["SZL", "ZAR"], required: true, immutable: true},
  previousAmount: {type: Number, required: true, immutable: true},
  amount: {type: Number, required: true, immutable: true},
}, {autoCreate: false, autoIndex: false, timestamps: {createdAt: true, updatedAt: false}});
for (const operation of ["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "deleteOne", "deleteMany", "findOneAndDelete"] as const) {
  audit.pre(operation, function () { throw new Error("Growth administration audit is append-only"); });
}
audit.pre("save", function () {if (!this.isNew) throw new Error("Growth administration audit is append-only");});
export const GrowthAdminAudit = model<GrowthAdminAuditRecord>("GrowthAdminAudit", audit);
