import mongoose, { Schema, Types } from 'mongoose';

export interface SiteCopy {
  language: string;
  headline: string;
  intro: string;
  notes: { eventId: string; text: string }[];
}
export interface Design {
  brand: string;
  logo: string;
  cover: string;
  accent: string;
  template: 'poster' | 'journal' | 'agenda';
  country: string;
  zone: string;
  eventIds: string[];
  translations: SiteCopy[];
}
export interface Partner {
  vendorId: Types.ObjectId;
  slug: string;
  draft: Design;
  live?: Design;
  revision: number;
  publishedRevision?: number;
  publishedAt?: Date;
  domain?: string;
  challenge?: string;
  verifiedHost?: string;
  views: number;
  clicks: number;
}
const schema = new Schema<Partner>(
  {
    vendorId: { type: Schema.Types.ObjectId, required: true, unique: true },
    slug: { type: String, required: true, unique: true },
    // Both documents are whole snapshots validated before an atomic replace.
    draft: { type: Schema.Types.Mixed, required: true },
    live: Schema.Types.Mixed,
    revision: { type: Number, required: true },
    publishedRevision: Number,
    publishedAt: Date,
    domain: String,
    challenge: String,
    verifiedHost: { type: String, unique: true, sparse: true },
    views: { type: Number, default: 0 },
    clicks: { type: Number, default: 0 },
  },
  { timestamps: true },
);
export const PartnerSite = mongoose.model<Partner>('PartnerSite', schema);
