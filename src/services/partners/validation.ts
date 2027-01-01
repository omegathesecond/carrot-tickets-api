import Joi from 'joi';
import { HttpError } from '@utils/httpError.util';
import { Design, templates, sections } from '@models/partnerSite.model';

export const slugRule = Joi.string()
  .lowercase()
  .trim()
  .pattern(/^[a-z][a-z0-9-]{1,38}[a-z0-9]$/)
  .invalid(
    'admin',
    'api',
    'manage',
    'carrot',
    'carrottickets',
    'support',
    'www',
    'dev',
    'help',
    'login',
    'signup',
    'account',
  )
  .required();
export const hostRule = Joi.string()
  .lowercase()
  .trim()
  .domain({ tlds: { allow: false }, allowUnicode: false })
  .max(253)
  .pattern(/\.[a-z]{2,63}$/)
  .required();
export const customHost = hostRule.pattern(
  /(^|\.)(carrottickets\.com|pages\.dev|workers\.dev|localhost|local|internal|test|invalid)$/,
  { invert: true },
);
const text = (limit: number) =>
  Joi.string().trim().max(limit).allow('').required();
const image = text(1024).uri({ scheme: ['https'] });
const id = Joi.string().hex().length(24).lowercase().required();
const copy = Joi.object({
  language: Joi.string()
    .valid('en', 'fr', 'pt', 'sw', 'ss', 'zu', 'es', 'ar')
    .required(),
  headline: text(100),
  banner: text(140).optional(),
  faq: Joi.array()
    .items(
      Joi.object({
        question: text(120).empty('').required(),
        answer: text(500).empty('').required(),
      }),
    )
    .max(6),
  intro: text(420),
  notes: Joi.array()
    .items(Joi.object({ eventId: id, text: text(360) }))
    .max(60)
    .unique('eventId')
    .required(),
});
const design = Joi.object({
  brand: Joi.string().trim().min(2).max(70).required(),
  logo: image,
  cover: image,
  template: Joi.string()
    .valid(...templates)
    .required(),
  sections: Joi.array()
    .items(Joi.string().valid(...sections))
    .unique()
    .has(Joi.valid('events'))
    .min(1)
    .max(sections.length),
  font: Joi.string().valid('theme', 'sans', 'serif', 'mono'),
  corners: Joi.string().valid('theme', 'square', 'soft', 'round'),
  background: Joi.string().valid('theme', 'light', 'dark'),
  layout: Joi.string().valid('theme', 'grid', 'list'),
  showPrices: Joi.boolean().strict(),
  showSearch: Joi.boolean().strict(),
  showVenue: Joi.boolean().strict(),
  showCountry: Joi.boolean().strict(),
  showTimezone: Joi.boolean().strict(),
  hideSoldOut: Joi.boolean().strict(),
  whatsapp: Joi.string()
    .trim()
    .pattern(/^[1-9][0-9]{6,14}$/)
    .allow(''),
  instagram: Joi.string()
    .trim()
    .pattern(/^[a-zA-Z0-9_][a-zA-Z0-9_.]{0,29}$/)
    .allow(''),
  email: Joi.string()
    .trim()
    .email({ tlds: { allow: false } })
    .max(254)
    .allow(''),
  accent: Joi.string()
    .pattern(/^#[a-fA-F0-9]{6}$/)
    .required(),
  country: Joi.string()
    .pattern(/^[A-Z]{2}$/)
    .required(),
  zone: Joi.string()
    .max(64)
    .custom((z, h) => {
      try {
        new Intl.DateTimeFormat('en', { timeZone: z });
        return z;
      } catch {
        return h.error('any.invalid');
      }
    })
    .required(),
  eventIds: Joi.array().items(id.optional()).max(60).unique().required(),
  translations: Joi.array()
    .items(copy)
    .min(1)
    .max(8)
    .unique('language')
    .required(),
}).required();
const revision = Joi.number().strict().integer().min(0).required();
export const saveRule = Joi.object({
  slug: slugRule,
  revision,
  draft: design,
  domain: customHost.allow(''),
}).required();
export const revisionRule = Joi.object({ revision }).required();
export interface Save {
  slug: string;
  revision: number;
  draft: Design;
  domain: string;
}
export function parse<T>(schema: Joi.Schema, input: unknown): T {
  const { value, error } = schema.validate(input);
  if (error) throw new HttpError(400, error.message);
  return value;
}
