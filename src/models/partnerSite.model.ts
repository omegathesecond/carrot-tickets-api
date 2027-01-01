import mongoose, { Schema, Types } from 'mongoose';

export const templates = [
  'poster',
  'journal',
  'agenda',
  'spotlight',
  'gallery',
  'festival',
  'playbill',
  'boutique',
  'stadium',
  'midnight',
  'coast',
  'studio',
] as const;
export interface SiteCopy {
  banner?: string;
  faq?: { question: string; answer: string }[];
  language: string;
  headline: string;
  intro: string;
  notes: { eventId: string; text: string }[];
}
export const sections = ['hero', 'events', 'faq', 'contact'] as const;
export interface Design {
  sections?: (typeof sections)[number][];
  font?: 'theme' | 'sans' | 'serif' | 'mono';
  corners?: 'theme' | 'square' | 'soft' | 'round';
  background?: 'theme' | 'light' | 'dark';
  layout?: 'theme' | 'grid' | 'list';
  showPrices?: boolean;
  showSearch?: boolean;
  showVenue?: boolean;
  showCountry?: boolean;
  showTimezone?: boolean;
  brand: string;
  logo: string;
  cover: string;
  accent: string;
  template: (typeof templates)[number];
  hideSoldOut?: boolean;
  whatsapp?: string;
  instagram?: string;
  email?: string;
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
  eventClicks?: Record<string, number>;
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
    eventClicks: Schema.Types.Mixed,
  },
  { timestamps: true },
);
export const PartnerSite = mongoose.model<Partner>('PartnerSite', schema);
