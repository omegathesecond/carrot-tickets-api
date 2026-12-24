import { Schema, Types } from 'mongoose';
import Joi from 'joi';
import { HttpError } from '@utils/httpError.util';

export const categories = [
  'Musician',
  'DJ',
  'Dancer',
  'Comedian',
  'MC or Host',
  'Actor',
  'Poet',
  'Band or Group',
  'Content Creator',
  'Influencer',
  'Performer',
  'Other',
] as const;

export interface Performer {
  categories: string[];
  country: string;
  areas: string[];
  links: string[];
  experience: string;
  closedDates: string[];
  accepting: boolean;
  events: Types.ObjectId[];
  portfolio: Types.ObjectId[];
  cover?: Types.ObjectId | null;
}

export const performerSchema = new Schema<Performer>(
  {
    categories: [{ type: String, enum: categories }],
    country: { type: String, required: true },
    areas: [String],
    links: [String],
    experience: String,
    closedDates: [String],
    accepting: { type: Boolean, default: true },
    events: [{ type: Schema.Types.ObjectId, ref: 'Event' }],
    portfolio: [{ type: Schema.Types.ObjectId, ref: 'Update' }],
    cover: { type: Schema.Types.ObjectId, ref: 'Update' },
  },
  { _id: false },
);

export function parse<T>(schema: Joi.Schema<T>, body: unknown): T {
  const { value, error } = schema.required().validate(body);
  if (error) throw new HttpError(400, error.message);
  return value;
}
export const text = (max: number) => Joi.string().trim().max(max);
export const day = Joi.string()
  .pattern(/^\d{4}-\d\d-\d\d$/)
  .custom((v, h) => {
    const date = new Date(v);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === v
      ? v
      : h.error('any.invalid');
  });
const core = {
  name: text(100).required(),
  country: text(80).required(),
  city: text(100).required(),
  categories: Joi.array()
    .items(Joi.string().valid(...categories))
    .min(1)
    .unique()
    .required(),
};
export const signup = Joi.object({
  ...core,
  email: text(254)
    .email({ tlds: { allow: false } })
    .required(),
  phone: text(25)
    .pattern(/^\+?[\d ()-]+$/)
    .required(),
  password: Joi.string().min(6).max(72).required(),
  confirmation: Joi.valid(Joi.ref('password')).required().messages({ 'any.only': 'Passwords must match' }),
  emailCode: Joi.string()
    .pattern(/^\d{6}$/)
    .required(),
  phoneCode: Joi.string()
    .pattern(/^\d{6}$/)
    .required(),
});
export const details = Joi.object({
  ...core,
  bio: text(280).allow('').required(),
  experience: text(2000).allow('').required(),
  areas: Joi.array().items(text(100)).max(30).unique().required(),
  links: Joi.array()
    .items(text(500).uri({ scheme: ['https', 'http'] }))
    .max(12)
    .unique()
    .required(),
});
export const calendar = Joi.object({
  accepting: Joi.boolean().required(),
  closedDates: Joi.array().items(day).max(730).unique().required(),
});
