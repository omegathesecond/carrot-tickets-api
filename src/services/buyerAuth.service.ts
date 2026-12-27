import { GrowthAttributionService } from '@services/growthWallet/attribution.service';
import { HttpError } from '@utils/httpError.util';
import { parse, signup } from '@/entertainers/profile';
import jwt, { SignOptions } from 'jsonwebtoken';
import { Buyer, IBuyer } from '@models/buyer.model';
import { OtpService } from '@services/otp.service';
import { classifyIdentifier, Identifier } from '@utils/identifier.util';
import { JWT_SECRET } from '@config/jwt.config';
import { SecurityRateLimitService } from '@services/securityRateLimit.service';

/**
 * Buyer (ticket-holder) authentication.
 *
 * Buyers authenticate with EITHER a phone number OR an email address — the
 * raw identifier is classified once via classifyIdentifier and every flow
 * below is generic over the resulting { channel, value } pair. Identity is
 * the buyer's Mongo _id (buyerId); phone/email are verified handles carried
 * on the token only when present, never the primary key.
 *
 * Two-tier flow that proves handle ownership exactly once:
 *
 *   - First-time registration is OTP-gated. An identifier with no account
 *     cannot be turned into an account by simply choosing a password — the
 *     caller must prove control of it with a one-time code first
 *     (requestRegistrationOtp -> registerWithOtp). This closes the
 *     account-takeover hole where anyone could "claim" a stranger's phone or
 *     email. SMS codes go via SmsService, email codes via EmailService
 *     (YeboLink under the hood for both).
 *   - Returning buyers sign in with identifier + password only (login). No
 *     OTP, so the per-message cost is paid at most once per buyer lifetime.
 *
 * Every issued token carries { app: 'tickets', userType: 'buyer', role, buyerId,
 * userPhone?, userEmail? }. buyerId rides the SAME secret and app claim
 * TicketsAuthService.verifyToken already accepts; userPhone/userEmail are
 * included only when the buyer has that verified handle, for callers that
 * still key off phone (e.g. "My Tickets" / purchase lookups).
 */
const BUYER_JWT_EXPIRY: string = process.env['BUYER_JWT_EXPIRY'] || '30d';
const MIN_PASSWORD_LENGTH = 6;

export type BuyerIdentity = { accountRole?: 'entertainer'; phone?: string; email?: string };

export type LoginResult =
  | { requiresRegistration: true; channel: 'sms' | 'email'; identifier: string }
  | { requiresRegistration: false; accessToken: string; identity: BuyerIdentity };

export class BuyerAuthService {
  /**
   * Sign a buyer access token. Identity is buyerId; userPhone/userEmail ride
   * along only when the buyer has that verified handle.
   */
  static signToken(buyer: IBuyer): string {
    if (buyer.permitTrainingUntil) {
      const expires = Math.floor((buyer.permitTrainingUntil.getTime() - Date.now()) / 1000);
      if (expires < 1) throw new HttpError(403, 'This permit exercise has ended.');
      // A purpose-bound token carries no usable ticket, social or vendor identity.
      return jwt.sign({
        app: 'tickets', purpose: 'permit-training', trainingId: String(buyer._id),
        authVersion: buyer.authVersion,
      }, JWT_SECRET, { expiresIn: Math.min(expires, 3600) });
    }
    const payload: Record<string, unknown> = {
      userType: 'buyer', // ticket and social principal
      role: buyer.accountRole,
      app: 'tickets',
      buyerId: String(buyer._id),
      authVersion: buyer.authVersion,
    };
    if (buyer.phone) payload['userPhone'] = buyer.phone;
    if (buyer.email) payload['userEmail'] = buyer.email;
    return jwt.sign(payload, JWT_SECRET, { expiresIn: BUYER_JWT_EXPIRY } as SignOptions);
  }

  private static identityOf(buyer: IBuyer): BuyerIdentity {
    return {
      ...(buyer.accountRole === 'entertainer' ? { accountRole: buyer.accountRole } : {}),
      ...(buyer.phone ? { phone: buyer.phone } : {}),
      ...(buyer.email ? { email: buyer.email } : {}),
    };
  }

  private static findByIdentifier(id: Identifier) {
    return id.channel === 'email'
      ? Buyer.findOne({ email: id.value })
      : Buyer.findOne({ phone: id.value });
  }

  /**
   * Identifier (phone or email) + password login for EXISTING buyers.
   *
   * If the identifier has no account yet we do NOT create one here — instead
   * we report `requiresRegistration: true` so the caller can route the buyer
   * through OTP-gated registration. Returning buyers get their token straight
   * away with no OTP cost.
   */
  static async login(rawIdentifier: string, password: string, growthCode?: string, entertainer = false): Promise<LoginResult> {
    const id = classifyIdentifier(rawIdentifier);
    if (!password || password.length < MIN_PASSWORD_LENGTH) {
      throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
    }

    await SecurityRateLimitService.consume('buyer-login', id.value, 10, 15 * 60 * 1000);
    const existing = await this.findByIdentifier(id).select('+password');
    if (!existing) {
      // No account on this identifier yet — ownership must be proven via OTP
      // before we create one. Don't leak password validity for non-accounts.
      return { requiresRegistration: true, channel: id.channel, identifier: id.value };
    }

    const matches = await existing.comparePassword(password);
    if (matches && entertainer && existing.accountRole !== 'entertainer') {
      throw new HttpError(403, 'This is a My Tickets account. Use an Entertainer account to manage a stage profile.');
    }
    if (!matches) {
      throw new Error('Incorrect password. Please try again.');
    }

    await SecurityRateLimitService.clear('buyer-login', id.value);
    existing.lastLoginAt = new Date();
    await existing.save();

    if(growthCode && !existing.permitTrainingUntil)await GrowthAttributionService.capture(String(existing._id),growthCode,false);
    return { requiresRegistration: false, accessToken: this.signToken(existing), identity: this.identityOf(existing) };
  }

  /**
   * Step 1 of registration: generate + send a one-time code to an identifier
   * that does NOT yet have an account. Rejects identifiers that already have
   * an account (they must sign in with their password) — this both prevents
   * OTP spam to real users and stops the registration path from being used
   * as a password-less login bypass.
   *
   * Throws if the send gateway rejects the send (caller must surface the
   * failure — no silent fallback).
   */
  static async requestRegistrationOtp(rawIdentifier: string, entertainer = false): Promise<{ channel: 'sms' | 'email'; identifier: string }> {
    const id = classifyIdentifier(rawIdentifier);

    const existing = await this.findByIdentifier(id);
    if (existing) {
      throw new Error('This account already exists. Please sign in with your password.');
    }

    await OtpService.issue(entertainer ? 'entertainer' : 'buyer', id, 'We could not send your verification code right now. Please try again.');
    return { channel: id.channel, identifier: id.value };
  }

  /**
   * Step 2 of registration: verify the code, create the buyer account with
   * the chosen password and verified handle, and issue an access token. The
   * OTP proves the caller controls the identifier; the password secures all
   * subsequent sign-ins.
   */
  static async registerWithOtp(
    rawIdentifier: string,
    code: string,
    password: string,
    name?: string,
    growthCode?: string
  ): Promise<{ accessToken: string; identity: BuyerIdentity }> {
    const id = classifyIdentifier(rawIdentifier);
    if (!password || password.length < MIN_PASSWORD_LENGTH) {
      throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
    }

    // Guard against a race / double-submit where the account was created
    // between requestRegistrationOtp and here.
    const existing = await this.findByIdentifier(id);
    if (existing) {
      throw new Error('This account already exists. Please sign in instead.');
    }

    // Verify the code, THEN create — and only mark the code consumed once the
    // account actually exists. If Buyer.create throws (e.g. a duplicate-key
    // race), the code stays valid so the buyer can simply retry rather than
    // being told it "expired".
    const buyer = await OtpService.withVerified('buyer', id, code, async (session) => {
      const [created] = await Buyer.create([{
        ...(id.channel === 'sms' ? { phone: id.value, phoneVerifiedAt: new Date() } : { email: id.value, emailVerifiedAt: new Date() }),
        password,
        ...(name ? { name } : {}),
        lastLoginAt: new Date(),
      }], { session });
      if (!created) throw new Error('Buyer creation returned no account');
      if(growthCode)await GrowthAttributionService.capture(String(created._id),growthCode,true,session);
      return created;
    });

    return { accessToken: this.signToken(buyer), identity: this.identityOf(buyer) };
  }

  static async registerEntertainer(input: unknown) {
    const fields = parse(signup, input);
    let email: Identifier, phone: Identifier;
    try {
      email = classifyIdentifier(fields.email);
      phone = classifyIdentifier(fields.phone);
    } catch {
      throw new HttpError(400, 'Enter a valid email and mobile number');
    }
    if (email.channel !== 'email' || phone.channel !== 'sms') throw new HttpError(400, 'Enter a valid email and mobile number');
    if (await Buyer.exists({$or:[{phone:phone.value},{email:email.value}]})) throw new HttpError(409, 'Email or mobile number already registered.');
    const performer = await OtpService.withVerifiedContacts('entertainer', [
      {id:email,code:fields.emailCode},{id:phone,code:fields.phoneCode}
    ], async session => {
      const now = new Date();
      const [account] = await Buyer.create([{
        accountRole:'entertainer', name:fields.name, city:fields.city, password:fields.password,
        email:email.value, phone:phone.value, emailVerifiedAt:now, phoneVerifiedAt:now, lastLoginAt:now,
        performer:{country:fields.country,categories:fields.categories}
      }],{session});
      if (!account) throw new Error('Account creation failed');
      return account;
    });
    return {accessToken:this.signToken(performer),identity:this.identityOf(performer)};
  }

  /**
   * Step 1 of password reset: send a one-time code to an identifier that
   * DOES have an account. The mirror image of requestRegistrationOtp — that
   * one rejects existing accounts, this one requires one. Reuses the same
   * shared OtpService plumbing (audience 'buyer').
   *
   * Throws if the identifier has no account (consistent with how login
   * already surfaces account existence via requiresRegistration) or if the
   * send gateway rejects the send (caller must surface the failure — no
   * silent fallback).
   */
  static async requestPasswordResetOtp(rawIdentifier: string, entertainer = false): Promise<{ channel: 'sms' | 'email'; identifier: string }> {
    const id = classifyIdentifier(rawIdentifier);

    const existing = await this.findByIdentifier(id);
    if (!existing || (entertainer && existing.accountRole !== 'entertainer')) {
      throw new Error("We couldn't find an account for this identifier. Please sign up instead.");
    }

    await OtpService.issue('buyer', id, 'We could not send your reset code right now. Please try again.');
    return { channel: id.channel, identifier: id.value };
  }

  /**
   * Step 2 of password reset: verify the code, set the new password (the
   * model's pre-save hook re-hashes it), and issue a fresh access token so
   * the buyer is signed straight in. Proving identifier ownership via the
   * OTP is what authorises the password change.
   */
  static async resetPassword(
    rawIdentifier: string,
    code: string,
    newPassword: string, entertainer = false
  ): Promise<{ accessToken: string; identity: BuyerIdentity }> {
    const id = classifyIdentifier(rawIdentifier);
    if (!newPassword || newPassword.length < MIN_PASSWORD_LENGTH) {
      throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
    }

    const buyer = await this.findByIdentifier(id).select('+password');
    if (!buyer || (entertainer && buyer.accountRole !== 'entertainer')) {
      throw new Error("We couldn't find an account for this identifier. Please sign up instead.");
    }

    // Verify first, apply the new password inside the guarded action, and only
    // consume the code once the save has landed (see OtpService.withVerified).
    await OtpService.withVerified('buyer', id, code, async (session) => {
      buyer.password = newPassword;
      buyer.lastLoginAt = new Date();
      await buyer.save({ session });
    });

    return { accessToken: this.signToken(buyer), identity: this.identityOf(buyer) };
  }
}
