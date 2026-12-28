import { TicketsPermission } from '@interfaces/ticketsPermission.interface';
import mongoose, { ClientSession } from 'mongoose';
import jwt, { SignOptions } from 'jsonwebtoken';
import crypto from 'crypto';
import { Vendor } from '@models/vendor.model';
import { VendorSubUser } from '@models/vendorSubUser.model';
import { TicketsUserAccess } from '@models/ticketsUserAccess.model';
import { RefreshToken } from '@models/refreshToken.model';
import { HandoffToken } from '@models/handoffToken.model';
import { TicketsRole, TICKETS_ROLE_PERMISSIONS } from '@interfaces/ticketsPermission.interface';
import { OperatorType, VerificationStatus, IVendor } from '@interfaces/vendor.interface';
import { scopePermissionsToType } from '@utils/permissions.util';
import { phoneLoginCandidates } from '@utils/phone.util';
import { classifyIdentifier, Identifier } from '@utils/identifier.util';
import { OtpService } from '@services/otp.service';
import { ServiceCategoryService } from '@services/serviceCategory.service';
import { JWT_SECRET } from '@config/jwt.config';
import { Buyer } from '@models/buyer.model';
import { SecurityRateLimitService } from '@services/securityRateLimit.service';
import { HttpError } from '@utils/httpError.util';

export class SessionAuthError extends HttpError {
  constructor(message = 'Session revoked. Please sign in again.', readonly code = 'SESSION_INVALID') {
    super(401, message);
  }
}

const JWT_EXPIRY: string = process.env['JWT_EXPIRY'] || '15m';
// Refresh tokens are opaque random strings stored in the RefreshToken collection
// (see generateRefreshToken / storeRefreshToken) — they are NOT JWTs, so there is
// no separate refresh signing secret. Only the access-token lifetime is configurable.
const JWT_REFRESH_EXPIRY: string = process.env['JWT_REFRESH_EXPIRY'] || '7d';

// Log JWT configuration at startup for debugging (never log the secret itself).
console.log('[TicketsAuth] JWT Configuration:', {
  accessTokenExpiry: JWT_EXPIRY,
  refreshTokenExpiry: JWT_REFRESH_EXPIRY,
  envJwtExpiry: process.env['JWT_EXPIRY'],
  envRefreshExpiry: process.env['JWT_REFRESH_EXPIRY'],
});

export class TicketsAuthService {
  /** Re-resolve identity and capabilities from current rows. Credential
   * versions are mandatory: pre-security tokens require a fresh sign-in. */
  static async validateSession(decoded: any): Promise<any> {
    if (decoded.userType === 'gate-operator') return decoded;
    if (!Number.isInteger(decoded.authVersion)) throw new SessionAuthError();
    if (decoded.userType === 'buyer') {
      if (!decoded.buyerId) throw new SessionAuthError();
      const buyer = await Buyer.findById(decoded.buyerId).select('authVersion phone email canHideFeedPosts accountRole');
      if (!buyer || buyer.authVersion !== decoded.authVersion) throw new SessionAuthError();
      return { ...decoded, role: buyer.accountRole, isSuperAdmin: false, permissions: buyer.canHideFeedPosts ? [TicketsPermission.HIDE_FEED_POSTS] : [], userPhone: buyer.phone, userEmail: buyer.email };
    }
    if (decoded.userType !== 'vendor' && decoded.userType !== 'sub-user') throw new SessionAuthError();
    const vendor = await Vendor.findById(decoded.vendorId).select('authVersion isActive apps operatorType isSuperAdmin');
    if (!vendor?.isActive || !vendor.apps?.tickets?.enabled) throw new SessionAuthError();
    if (decoded.userType === 'vendor') {
      if (vendor.authVersion !== decoded.authVersion) throw new SessionAuthError();
      return { ...decoded, isSuperAdmin: !!vendor.isSuperAdmin, role: TicketsRole.OWNER,
        permissions: scopePermissionsToType(TICKETS_ROLE_PERMISSIONS[TicketsRole.OWNER], vendor.operatorType) };
    }
    const subUser = await VendorSubUser.findById(decoded.userId).select('authVersion vendorId isActive');
    if (!subUser?.isActive || String(subUser.vendorId) !== String(vendor._id) || subUser.authVersion !== decoded.authVersion) throw new SessionAuthError();
    const access = await TicketsUserAccess.findOne({ userId: subUser._id, isActive: true });
    if (!access) throw new SessionAuthError();
    return { ...decoded, isSuperAdmin: false, role: access.role,
      permissions: scopePermissionsToType(access.permissions as any, vendor.operatorType) };
  }

  static async verifyAndResolveSession(token: string, allowPermitTraining = false): Promise<any> {
    let decoded;
    try { decoded = this.verifyToken(token, allowPermitTraining); }
    catch (error: any) {
      if (error instanceof SessionAuthError) throw error;
      throw new SessionAuthError(error.message);
    }
    if (decoded.purpose === 'permit-training') {
      const buyer = await Buyer.findOne({
        _id: decoded.trainingId, authVersion: decoded.authVersion, permitTrainingUntil: { $gt: new Date() },
      }).select('accountRole');
      if (!buyer) throw new SessionAuthError();
      return { userType: 'buyer', buyerId: String(buyer._id), role: buyer.accountRole, permitTraining: true };
    }
    return this.validateSession(decoded);
  }
  /**
   * The single contact channel an organizer verifies at signup. Email wins when
   * both are supplied — the other (if given) is still stored, just unverified.
   * Both requestRegistrationOtp() and register() derive the OTP destination this
   * way so a code issued in step 1 keys on the same value verified in step 2.
   */
  private static signupIdentifier(email?: string, phoneNumber?: string): Identifier {
    if (!email && !phoneNumber) {
      throw new Error('An email address or phone number is required');
    }
    return classifyIdentifier((email ?? phoneNumber)!);
  }

  /**
   * Step 1 of self-service organizer signup: send a one-time code to the
   * email/phone the organizer is signing up with. Rejects an identifier that
   * already has an organizer account (they must sign in instead) BEFORE burning
   * a gateway credit — the same duplicate guard register() applies.
   *
   * Uses the shared OtpService with audience 'vendor', so a buyer's codes for
   * the same phone/email are never touched. Throws if the send gateway rejects
   * the send (caller must surface it — no silent fallback).
   */
  static async requestRegistrationOtp(params: {
    email?: string;
    phoneNumber?: string;
  }): Promise<{ channel: 'sms' | 'email'; identifier: string }> {
    const { email, phoneNumber } = params;
    const id = this.signupIdentifier(email, phoneNumber);

    if (email && await Vendor.findOne({ email })) {
      throw new Error('An account with this email already exists. Please sign in instead.');
    }
    if (phoneNumber && await Vendor.findOne({ phoneNumber })) {
      throw new Error('An account with this phone number already exists. Please sign in instead.');
    }

    await OtpService.issue('vendor', id, 'We could not send your verification code right now. Please try again.');
    return { channel: id.channel, identifier: id.value };
  }

  /**
   * Step 2 of self-service organizer signup: verify the code, then create a
   * Vendor in the PENDING verification state with Tickets access enabled (the
   * model defaults). A pending organizer can log in and build DRAFT events
   * immediately, but EventService.publishEvent refuses to go live until an admin
   * verifies the account. Returns the same token + user shape as login() so the
   * dashboard can sign the new owner straight in.
   *
   * The OTP proves the organizer controls the contact channel they signed up
   * with — no account is ever created without a verified code (verification is
   * strictly required; there is no unverified fallback).
   */
  static async register(params: {
    businessName: string;
    email?: string;
    phoneNumber?: string;
    password: string;
    businessType?: string;
    primaryContact?: string;
    code: string;
  }) {
    const { businessName, email, phoneNumber, password, businessType, primaryContact, code } = params;

    const id = this.signupIdentifier(email, phoneNumber);
    if (!password || password.length < 6) {
      throw new Error('Password must be at least 6 characters long');
    }

    // Reject duplicates up-front so the caller gets a clean message instead
    // of a Mongo duplicate-key error leaking out of save().
    if (email && await Vendor.findOne({ email })) {
      throw new Error('An account with this email already exists');
    }
    if (phoneNumber && await Vendor.findOne({ phoneNumber })) {
      throw new Error('An account with this phone number already exists');
    }

    // Verify the code, create the Vendor inside the guarded action, and only
    // consume the code once the save has landed. If save throws (a duplicate-key
    // race), the code stays valid so the organizer can retry the SAME code
    // rather than being told it "expired" (see OtpService.withVerified).
    const vendor = await OtpService.withVerified('vendor', id, code, async (session) => {
      const v = new Vendor({
        businessName,
        email,
        phoneNumber,
        password,
        businessType,
        primaryContact,
        // verificationStatus, isActive, isVerified and apps.tickets.enabled all
        // fall back to the model defaults (PENDING / true / false / true).
      });
      await v.save({ session });
      return v;
    });

    const ownerPerms = scopePermissionsToType(TICKETS_ROLE_PERMISSIONS[TicketsRole.OWNER], vendor.operatorType);
    const payload = {
      authVersion: vendor.authVersion,
      vendorId: vendor._id.toString(),
      userType: 'vendor',
      app: 'tickets',
      role: TicketsRole.OWNER,
      permissions: ownerPerms,
      isSuperAdmin: false
    };
    const accessToken = jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_EXPIRY } as SignOptions);
    const refreshToken = this.generateRefreshToken();
    await this.storeRefreshToken(refreshToken, undefined, vendor._id.toString(), 'vendor', vendor.authVersion);

    return {
      accessToken,
      refreshToken,
      user: {
        _id: vendor._id,
        email: vendor.email,
        phoneNumber: vendor.phoneNumber,
        businessName: vendor.businessName,
        slug: vendor.slug,
        userType: 'vendor',
        role: TicketsRole.OWNER,
        permissions: ownerPerms,
        operatorType: vendor.operatorType,
        isSuperAdmin: false,
        verificationStatus: vendor.verificationStatus,
        isVerified: vendor.isVerified
      }
    };
  }

  /**
   * Self-service signup for an event SERVICE business (sound hire, catering,
   * decor, etc.) — a Vendor with operatorType SERVICES that sells no tickets.
   * OTP-gated exactly like register(): the code proves the signer controls the
   * contact channel before any account is created (no unverified fallback).
   * Returns the same { accessToken, refreshToken, user } shape as register()
   * so a business signs in identically to an organizer — scopePermissionsToType
   * strips the events/transport perms from the OWNER default set for SERVICES,
   * leaving MANAGE_ENQUIRIES + EDIT_BRAND (see ticketsPermission.interface.ts).
   */
  static async registerBusiness(params: {
    businessName: string;
    email?: string;
    phoneNumber?: string;
    password: string;
    serviceCategories: string[];
    startingPrice?: { amountCents: number; unit?: 'day' | 'event' | 'hour' };
    city?: string;
    code: string;
  }) {
    const { businessName, email, phoneNumber, password, serviceCategories, startingPrice, city, code } = params;

    const id = this.signupIdentifier(email, phoneNumber);
    if (!password || password.length < 6) {
      throw new Error('Password must be at least 6 characters long');
    }

    // Reject duplicates up-front, same as register().
    if (email && await Vendor.findOne({ email })) {
      throw new Error('An account with this email already exists');
    }
    if (phoneNumber && await Vendor.findOne({ phoneNumber })) {
      throw new Error('An account with this phone number already exists');
    }

    // Categories are DB-driven now (ServiceCategoryService), not a hardcoded
    // enum — check BEFORE burning the OTP code, so an invalid category never
    // consumes it (same reasoning as the duplicate-account guards above).
    if (!Array.isArray(serviceCategories) || !serviceCategories.length ||
      !(await Promise.all(serviceCategories.map((category) => ServiceCategoryService.isValidActive(category)))).every(Boolean)) {
      throw new Error('Choose a valid service category');
    }

    const vendor = await OtpService.withVerified('vendor', id, code, async (session) => {
      const v = new Vendor({
        businessName,
        email,
        phoneNumber,
        password,
        operatorType: OperatorType.SERVICES,
        serviceCategories,
        ...(startingPrice ? { startingPrice: { amountCents: startingPrice.amountCents, unit: startingPrice.unit ?? 'day' } } : {}),
        ...(city ? { address: { city } } : {}),
        // verificationStatus, isActive, isVerified and apps.tickets.enabled all
        // fall back to the model defaults (PENDING / true / false / true).
      });
      await v.save({ session });
      return v;
    });

    const ownerPerms = scopePermissionsToType(TICKETS_ROLE_PERMISSIONS[TicketsRole.OWNER], vendor.operatorType);
    const payload = {
      authVersion: vendor.authVersion,
      vendorId: vendor._id.toString(),
      userType: 'vendor',
      app: 'tickets',
      role: TicketsRole.OWNER,
      permissions: ownerPerms,
      isSuperAdmin: false
    };
    const accessToken = jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_EXPIRY } as SignOptions);
    const refreshToken = this.generateRefreshToken();
    await this.storeRefreshToken(refreshToken, undefined, vendor._id.toString(), 'vendor', vendor.authVersion);

    return {
      accessToken,
      refreshToken,
      user: {
        _id: vendor._id,
        email: vendor.email,
        phoneNumber: vendor.phoneNumber,
        businessName: vendor.businessName,
        slug: vendor.slug,
        userType: 'vendor',
        role: TicketsRole.OWNER,
        permissions: ownerPerms,
        operatorType: vendor.operatorType,
        isSuperAdmin: false,
        verificationStatus: vendor.verificationStatus,
        isVerified: vendor.isVerified
      }
    };
  }

  /**
   * Resolve the Vendor a reset identifier belongs to. Channel-precise: an email
   * matches the (lowercased) email field; a phone matches phoneNumber in any of
   * its stored formats (numbers are persisted verbatim — see phoneLoginCandidates).
   */
  private static findVendorForReset(id: Identifier, rawIdentifier: string, withPassword = false) {
    const query = id.channel === 'email'
      ? { email: id.value }
      : { phoneNumber: { $in: phoneLoginCandidates(rawIdentifier) } };
    const q = Vendor.findOne(query);
    return withPassword ? q.select('+password') : q;
  }

  /**
   * Same gate login() applies, so a reset can never revive a suspended account
   * or hand out a session for a vendor whose Tickets access is switched off.
   */
  private static assertVendorLoginable(vendor: IVendor): void {
    if (!vendor.isActive) {
      throw new Error('This organizer account is inactive. Please contact support.');
    }
    if (!vendor.apps?.tickets?.enabled) {
      throw new Error('Carrot Tickets access is not enabled for this account. Please contact support.');
    }
  }

  /**
   * Step 1 of organizer (Vendor) password reset: send a one-time code to an
   * identifier that HAS an organizer account. Mirrors the buyer reset flow via
   * the shared OtpService with audience 'vendor', so a buyer's codes for the
   * same phone/email are never touched.
   *
   * Throws if no organizer matches the identifier, if the account can't sign in
   * (inactive / Tickets disabled), or if the send gateway rejects the send
   * (caller must surface the failure — no silent fallback).
   */
  static async requestPasswordResetOtp(rawIdentifier: string): Promise<{ channel: 'sms' | 'email'; identifier: string }> {
    const id = classifyIdentifier(rawIdentifier);

    const vendor = await this.findVendorForReset(id, rawIdentifier);
    if (!vendor) {
      throw new Error("We couldn't find an organizer account for this email or phone. Please sign up instead.");
    }
    this.assertVendorLoginable(vendor);

    await OtpService.issue('vendor', id, 'We could not send your reset code right now. Please try again.');
    return { channel: id.channel, identifier: id.value };
  }

  /**
   * Step 2 of organizer password reset: verify the code, set the new password
   * (the Vendor pre-save hook re-hashes it), revoke every existing refresh
   * token for the account (a reset invalidates other sessions), and sign the
   * organizer straight in with the SAME token + user shape login/register
   * return. Proving identifier ownership via the OTP authorises the change.
   */
  static async resetPassword(rawIdentifier: string, code: string, newPassword: string) {
    const id = classifyIdentifier(rawIdentifier);
    if (!newPassword || newPassword.length < 6) {
      throw new Error('New password must be at least 6 characters long');
    }

    const vendor = await this.findVendorForReset(id, rawIdentifier, true);
    if (!vendor) {
      throw new Error("We couldn't find an organizer account for this email or phone. Please sign up instead.");
    }
    this.assertVendorLoginable(vendor);

    // Verify first, apply the new password inside the guarded action, and only
    // consume the code once the save has landed. If the save throws, the code
    // stays valid so the organizer can retry the same code (see OtpService).
    await OtpService.withVerified('vendor', id, code, async (session) => {
      vendor.password = newPassword;
      await vendor.save({ session });
    });

    // A password reset invalidates other sessions: revoke existing refresh
    // tokens BEFORE minting the fresh pair below (so the new one survives).
    await this.revokeAllUserTokens(undefined, vendor._id.toString());

    const ownerPerms = scopePermissionsToType(TICKETS_ROLE_PERMISSIONS[TicketsRole.OWNER], vendor.operatorType);
    const payload = {
      authVersion: vendor.authVersion,
      vendorId: vendor._id.toString(),
      userType: 'vendor',
      app: 'tickets',
      role: TicketsRole.OWNER,
      permissions: ownerPerms,
      isSuperAdmin: vendor.isSuperAdmin || false
    };
    const accessToken = jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_EXPIRY } as SignOptions);
    const refreshToken = this.generateRefreshToken();
    await this.storeRefreshToken(refreshToken, undefined, vendor._id.toString(), 'vendor', vendor.authVersion);

    return {
      accessToken,
      refreshToken,
      user: {
        _id: vendor._id,
        email: vendor.email,
        phoneNumber: vendor.phoneNumber,
        businessName: vendor.businessName,
        slug: vendor.slug,
        userType: 'vendor',
        role: TicketsRole.OWNER,
        permissions: ownerPerms,
        operatorType: vendor.operatorType,
        isSuperAdmin: vendor.isSuperAdmin || false,
        verificationStatus: vendor.verificationStatus,
        isVerified: vendor.isVerified
      }
    };
  }

  /**
   * Admin-only: create an operator (event/transport/both). Unlike self-signup
   * this accepts operatorType and lands the account already VERIFIED (an admin
   * vouches for it). Returns the created vendor; no token is minted.
   */
  static async adminCreateOperator(params: {
    businessName: string;
    operatorType: OperatorType;
    email?: string;
    phoneNumber?: string;
    password: string;
    businessType?: string;
    primaryContact?: string;
  }) {
    const { businessName, operatorType, email, phoneNumber, password, businessType, primaryContact } = params;
    if (!email && !phoneNumber) throw new Error('An email address or phone number is required');
    if (email && await Vendor.findOne({ email })) throw new Error('An account with this email already exists');
    if (phoneNumber && await Vendor.findOne({ phoneNumber })) throw new Error('An account with this phone number already exists');

    const vendor = new Vendor({
      businessName, operatorType, email, phoneNumber, password, businessType, primaryContact,
      verificationStatus: VerificationStatus.VERIFIED,
      isVerified: true,
      verifiedAt: new Date(),
    });
    await vendor.save();
    return vendor;
  }

  /**
   * Unified login for Carrot Tickets app
   * Automatically detects user type (Vendor or SubUser) and authenticates accordingly
   */
  static async login(identifier: string, password: string) {
    const loginIdentity = phoneLoginCandidates(identifier)[0] || identifier;
    await SecurityRateLimitService.consume('vendor-login', loginIdentity, 10, 15 * 60 * 1000);
    // Try Vendor (email or phone). Email casing/whitespace is handled by the
    // schema's lowercase+trim setters (applied to query filters too). Phone
    // numbers are stored verbatim, so match every equivalent format the number
    // could have been saved as — otherwise "076123456" vs "+26876123456" locks
    // out an organizer with the correct password.
    const phoneCandidates = phoneLoginCandidates(identifier);
    const vendor = await Vendor.findOne({
      $or: [
        { email: identifier },
        ...(phoneCandidates.length ? [{ phoneNumber: { $in: phoneCandidates } }] : [])
      ]
    }).select('+password');

    if (vendor && await vendor.comparePassword(password)) {
      await SecurityRateLimitService.clear('vendor-login', loginIdentity);
      if (!vendor.isActive) {
        throw new Error('Vendor account is inactive');
      }

      if (!vendor.apps?.tickets?.enabled) {
        throw new Error('Carrot Tickets access is not enabled for this vendor. Please contact support.');
      }

      // Generate tokens for vendor
      const ownerPerms = scopePermissionsToType(TICKETS_ROLE_PERMISSIONS[TicketsRole.OWNER], vendor.operatorType);
      const payload = {
        authVersion: vendor.authVersion,
        vendorId: vendor._id.toString(),
        userType: 'vendor',
        app: 'tickets',
        role: TicketsRole.OWNER,
        permissions: ownerPerms,
        isSuperAdmin: vendor.isSuperAdmin || false
      };
      const accessToken = jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_EXPIRY } as SignOptions);
      const refreshToken = this.generateRefreshToken();

      // Store refresh token
      await this.storeRefreshToken(refreshToken, undefined, vendor._id.toString(), 'vendor', vendor.authVersion);

      return {
        accessToken,
        refreshToken,
        user: {
          _id: vendor._id,
          email: vendor.email,
          phoneNumber: vendor.phoneNumber,
          businessName: vendor.businessName,
          slug: vendor.slug,
          userType: 'vendor',
          role: TicketsRole.OWNER,
          permissions: ownerPerms,
          operatorType: vendor.operatorType,
          isSuperAdmin: vendor.isSuperAdmin || false,
          verificationStatus: vendor.verificationStatus,
          isVerified: vendor.isVerified
        }
      };
    }

    // Try SubUser (username-based)
    const subUser = await VendorSubUser.findOne({ username: identifier }).select('+password');
    if (subUser && await subUser.comparePassword(password)) {
      await SecurityRateLimitService.clear('vendor-login', loginIdentity);
      if (!subUser.isActive) {
        throw new Error('User account is inactive');
      }

      // Check Tickets access
      const ticketsAccess = await TicketsUserAccess.findOne({
        userId: subUser._id,
        isActive: true
      });

      if (!ticketsAccess) {
        throw new Error('You do not have access to Carrot Tickets. Please contact your administrator.');
      }

      // Verify vendor has Tickets enabled
      const vendorForSubUser = await Vendor.findById(subUser.vendorId);
      if (!vendorForSubUser) {
        throw new Error('Vendor not found');
      }

      if (!vendorForSubUser.apps?.tickets?.enabled) {
        throw new Error('Carrot Tickets is not enabled for your vendor');
      }

      if (!vendorForSubUser.isActive) {
        throw new Error('Vendor account is inactive');
      }

      // Update last login
      subUser.lastLoginAt = new Date();
      await subUser.save();

      // Generate tokens for sub-user
      const subUserPerms = scopePermissionsToType(ticketsAccess.permissions as any, vendorForSubUser.operatorType);
      const payload = {
        authVersion: subUser.authVersion,
        userId: subUser._id.toString(),
        vendorId: subUser.vendorId.toString(),
        userType: 'sub-user',
        app: 'tickets',
        role: ticketsAccess.role,
        permissions: subUserPerms
      };
      const accessToken = jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_EXPIRY } as SignOptions);
      const refreshToken = this.generateRefreshToken();

      // Store refresh token
      await this.storeRefreshToken(refreshToken, subUser._id.toString(), subUser.vendorId.toString(), 'sub-user', subUser.authVersion);

      return {
        accessToken,
        refreshToken,
        user: {
          _id: subUser._id,
          vendorId: subUser.vendorId,
          fullName: subUser.fullName,
          email: subUser.email,
          phoneNumber: subUser.phoneNumber,
          userType: 'sub-user',
          role: ticketsAccess.role,
          permissions: subUserPerms,
          operatorType: vendorForSubUser.operatorType
        }
      };
    }

    // No user found
    throw new Error('Invalid credentials');
  }

  /**
   * Verify Tickets token
   */
  static verifyToken(token: string, allowPermitTraining = false): any {
    try {
      const decoded = jwt.verify(token, JWT_SECRET);

      if (typeof decoded !== 'string' && decoded.app === 'tickets' && decoded.purpose === 'permit-training') {
        if (!allowPermitTraining) {
          throw new SessionAuthError('This login is restricted to permit training.', 'SESSION_SCOPE');
        }
        return decoded;
      }
      // Verify it's a Tickets token
      if ((decoded as any).app !== 'tickets' || (decoded as any).purpose) {
        console.error('[TicketsAuth] Token verification failed: Missing or invalid app claim');
        throw new Error('Invalid token for Carrot Tickets');
      }

      return decoded;
    } catch (error: any) {
      if (error instanceof SessionAuthError) throw error;
      // Log the actual error for debugging
      console.error('[TicketsAuth] Token verification failed:', {
        error: error.message,
        name: error.name,
        expiredAt: error.expiredAt,
      });

      // Return specific error messages based on JWT error type
      if (error.name === 'TokenExpiredError') {
        throw new Error('Token has expired');
      } else if (error.name === 'JsonWebTokenError') {
        throw new Error('Invalid token signature');
      } else if (error.name === 'NotBeforeError') {
        throw new Error('Token not yet valid');
      } else if (error.message === 'Invalid token for Carrot Tickets') {
        throw error; // Re-throw our custom error
      }

      throw new Error('Invalid or expired token');
    }
  }

  /** The identity claims a vendor/sub-user token carries — copied verbatim so
   *  an exchanged social token is equivalent to a fresh login token. */
  private static identityClaims(src: any) {
    return {
      app: 'tickets' as const,
      authVersion: src.authVersion,
      userId: src.userId,
      vendorId: src.vendorId,
      userType: src.userType ?? 'vendor',
      businessName: src.businessName,
      role: src.role,
      isSuperAdmin: src.isSuperAdmin ?? false,
      permissions: src.permissions ?? [],
    };
  }

  /**
   * Mint a SHORT-LIVED, one-time handoff token from an already-authenticated
   * dashboard session, for seamless sign-in on the consumer social site
   * (different origin). It carries the vendor identity but is only valid for
   * 90s and single-use (see exchangeSocialHandoff).
   */
  static mintSocialHandoff(ticketsUser: any): string {
    if (!ticketsUser?.vendorId) throw new Error('Vendor sign-in required');
    const jti = crypto.randomBytes(16).toString('hex');
    return jwt.sign(
      { ...TicketsAuthService.identityClaims(ticketsUser), purpose: 'social-handoff', jti },
      JWT_SECRET,
      { expiresIn: '90s' } as SignOptions
    );
  }

  /**
   * Exchange a valid, unused handoff for a normal vendor access token. Rejects
   * expired/forged/replayed handoffs. Never issues anything the organizer
   * didn't already have (same identity claims).
   */
  static async exchangeSocialHandoff(handoff: string): Promise<{ accessToken: string; refreshToken: string }> {
    let decoded: any;
    try {
      decoded = jwt.verify(handoff, JWT_SECRET);
    } catch {
      throw new Error('This sign-in link has expired — please try again from your dashboard');
    }
    if (decoded.app !== 'tickets' || decoded.purpose !== 'social-handoff' || !decoded.jti || !decoded.vendorId) {
      throw new Error('Invalid sign-in link');
    }
    // Single-use: the read (MongoDB read-your-writes) catches the common
    // replay; the unique index is the concurrency backstop.
    if (await HandoffToken.findOne({ jti: decoded.jti })) {
      throw new Error('This sign-in link was already used — please try again from your dashboard');
    }
    try {
      await HandoffToken.create({ jti: decoded.jti });
    } catch (err: any) {
      if (err?.code === 11000) throw new Error('This sign-in link was already used — please try again from your dashboard');
      throw err;
    }
    // Mirror a normal vendor/sub-user login: issue BOTH a short-lived access
    // token and a persisted refresh token, so an SSO-handoff session can renew
    // itself the same way a password login can (previously it got a bare 15m
    // access token with no way to refresh — it hard-expired and stalled).
    const current = await this.validateSession(decoded);
    const claims = TicketsAuthService.identityClaims(current);
    const accessToken = jwt.sign(claims, JWT_SECRET, { expiresIn: JWT_EXPIRY } as SignOptions);
    const refreshToken = this.generateRefreshToken();
    const isSubUser = claims.userType === 'sub-user';
    await this.storeRefreshToken(
      refreshToken,
      isSubUser ? claims.userId : undefined,
      claims.vendorId,
      isSubUser ? 'sub-user' : 'vendor',
      claims.authVersion,
    );
    return { accessToken, refreshToken };
  }

  /**
   * Get current user from token
   */
  static async getMe(userId: string | undefined, vendorId: string | undefined, userType: string) {
    if (userType === 'vendor') {
      const vendor = await Vendor.findById(vendorId);
      if (!vendor) {
        throw new Error('Vendor not found');
      }

      return {
        _id: vendor._id,
        email: vendor.email,
        phoneNumber: vendor.phoneNumber,
        businessName: vendor.businessName,
        slug: vendor.slug,
        userType: 'vendor',
        role: TicketsRole.OWNER,
        permissions: scopePermissionsToType(TICKETS_ROLE_PERMISSIONS[TicketsRole.OWNER], vendor.operatorType),
        operatorType: vendor.operatorType,
        isSuperAdmin: vendor.isSuperAdmin || false,
        verificationStatus: vendor.verificationStatus,
        isVerified: vendor.isVerified
      };
    } else {
      const subUser = await VendorSubUser.findById(userId);
      if (!subUser) {
        throw new Error('User not found');
      }

      const ticketsAccess = await TicketsUserAccess.findOne({
        userId: subUser._id,
        isActive: true
      });

      if (!ticketsAccess) {
        throw new Error('Carrot Tickets access not found');
      }

      const vendorForSubUser = await Vendor.findById(subUser.vendorId);
      if (!vendorForSubUser?.isActive || !vendorForSubUser.apps?.tickets?.enabled) throw new SessionAuthError();
      const subType = vendorForSubUser.operatorType;

      return {
        _id: subUser._id,
        vendorId: subUser.vendorId,
        fullName: subUser.fullName,
        email: subUser.email,
        phoneNumber: subUser.phoneNumber,
        userType: 'sub-user',
        role: ticketsAccess.role,
        permissions: scopePermissionsToType(ticketsAccess.permissions as any, subType),
        operatorType: subType
      };
    }
  }

  /**
   * Update user profile
   */
  static async updateProfile(
    userId: string | undefined,
    vendorId: string | undefined,
    userType: string,
    updates: {
      firstName?: string;
      lastName?: string;
      email?: string;
      phoneNumber?: string;
      businessName?: string;
    }
  ) {
    if (userType === 'vendor') {
      if (!vendorId) throw new Error('Vendor ID is required');

      const vendor = await Vendor.findById(vendorId);
      if (!vendor) throw new Error('Vendor not found');

      // Update allowed fields
      if (updates.email) {
        // Check if email is already in use by another vendor
        const existingVendor = await Vendor.findOne({ email: updates.email, _id: { $ne: vendorId } });
        if (existingVendor) throw new Error('Email is already in use');
        vendor.email = updates.email;
      }
      if (updates.phoneNumber) {
        // Check if phone is already in use by another vendor
        const existingVendor = await Vendor.findOne({ phoneNumber: updates.phoneNumber, _id: { $ne: vendorId } });
        if (existingVendor) throw new Error('Phone number is already in use');
        vendor.phoneNumber = updates.phoneNumber;
      }
      if (updates.businessName) vendor.businessName = updates.businessName;

      await vendor.save();

      return {
        _id: vendor._id,
        email: vendor.email,
        phoneNumber: vendor.phoneNumber,
        businessName: vendor.businessName,
        slug: vendor.slug,
        userType: 'vendor'
      };
    } else {
      if (!userId) throw new Error('User ID is required');

      const subUser = await VendorSubUser.findById(userId);
      if (!subUser) throw new Error('User not found');

      // Update allowed fields (subUser has fullName, not firstName/lastName)
      if (updates.email) subUser.email = updates.email;
      if (updates.phoneNumber) subUser.phoneNumber = updates.phoneNumber;

      await subUser.save();

      const ticketsAccess = await TicketsUserAccess.findOne({
        userId: subUser._id,
        isActive: true
      });

      return {
        _id: subUser._id,
        vendorId: subUser.vendorId,
        fullName: subUser.fullName,
        email: subUser.email,
        phoneNumber: subUser.phoneNumber,
        userType: 'sub-user',
        role: ticketsAccess?.role
      };
    }
  }

  /**
   * Change user password
   */
  static async changePassword(
    userId: string | undefined,
    vendorId: string | undefined,
    userType: string,
    currentPassword: string,
    newPassword: string
  ) {
    if (!currentPassword || !newPassword) {
      throw new Error('Current password and new password are required');
    }

    if (newPassword.length < 6) {
      throw new Error('New password must be at least 6 characters long');
    }

    if (userType === 'vendor') {
      if (!vendorId) throw new Error('Vendor ID is required');

      const vendor = await Vendor.findById(vendorId).select('+password');
      if (!vendor) throw new Error('Vendor not found');

      // Verify current password
      const isValidPassword = await vendor.comparePassword(currentPassword);
      if (!isValidPassword) throw new Error('Current password is incorrect');

      // Update password
      vendor.password = newPassword;
      await vendor.save();

      return { message: 'Password changed successfully' };
    } else {
      if (!userId) throw new Error('User ID is required');

      const subUser = await VendorSubUser.findById(userId).select('+password');
      if (!subUser) throw new Error('User not found');

      // Verify current password
      const isValidPassword = await subUser.comparePassword(currentPassword);
      if (!isValidPassword) throw new Error('Current password is incorrect');

      // Update password
      subUser.password = newPassword;
      await subUser.save();

      return { message: 'Password changed successfully' };
    }
  }

  /**
   * Generate refresh token
   */
  private static generateRefreshToken(): string {
    return crypto.randomBytes(64).toString('hex');
  }

  /**
   * Calculate expiry date from string (e.g., '7d', '24h', '15m')
   */
  private static calculateExpiryDate(expiryString: string): Date {
    const now = new Date();
    const match = expiryString.match(/^(\d+)([smhd])$/);

    if (!match) {
      throw new Error('Invalid expiry format');
    }

    const value = parseInt(match[1]!);
    const unit = match[2]!;

    switch (unit) {
      case 's': return new Date(now.getTime() + value * 1000);
      case 'm': return new Date(now.getTime() + value * 60 * 1000);
      case 'h': return new Date(now.getTime() + value * 60 * 60 * 1000);
      case 'd': return new Date(now.getTime() + value * 24 * 60 * 60 * 1000);
      default: throw new Error('Invalid time unit');
    }
  }

  /**
   * Store refresh token in database
   */
  private static async storeRefreshToken(
    refreshToken: string,
    userId: string | undefined,
    vendorId: string | undefined,
    userType: 'vendor' | 'sub-user',
    authVersion: number,
    deviceInfo?: string,
    session?: ClientSession
  ): Promise<void> {
    const expiresAt = this.calculateExpiryDate(JWT_REFRESH_EXPIRY);

    await RefreshToken.create([{
      token: refreshToken,
      authVersion,
      userId,
      vendorId,
      userType,
      expiresAt,
      deviceInfo,
      isRevoked: false
    }], { session });
  }

  /**
   * Refresh access token using refresh token
   */
  static async refreshAccessToken(refreshTokenString: string): Promise<{ accessToken: string; refreshToken: string }> {
    if (typeof refreshTokenString !== 'string' || !refreshTokenString) {
      throw new HttpError(400, 'Refresh token must be a non-empty string.');
    }
    let result!: { accessToken: string; refreshToken: string };
    await mongoose.connection.transaction(async (session) => {
      // Claim and rotate together; a dependency failure leaves the old token usable.
      const refreshTokenDoc = await RefreshToken.findOneAndUpdate({
        token: refreshTokenString,
        isRevoked: false,
        expiresAt: { $gt: new Date() }
      }, { $set: { isRevoked: true } }, { new: true, session });

      if (!refreshTokenDoc || !Number.isInteger(refreshTokenDoc.authVersion)) {
        throw new SessionAuthError('Invalid or expired refresh token');
      }

      // Get user data based on user type
      let payload: any;

      if (refreshTokenDoc.userType === 'vendor') {
        const vendor = await Vendor.findById(refreshTokenDoc.vendorId).session(session);
        if (!vendor || !vendor.isActive || !vendor.apps?.tickets?.enabled || vendor.authVersion !== refreshTokenDoc.authVersion) {
          throw new SessionAuthError('Vendor account not found or inactive');
        }

        payload = {
          authVersion: vendor.authVersion,
          vendorId: vendor._id.toString(),
          userType: 'vendor',
          app: 'tickets',
          role: TicketsRole.OWNER,
          permissions: scopePermissionsToType(TICKETS_ROLE_PERMISSIONS[TicketsRole.OWNER], vendor.operatorType),
          isSuperAdmin: vendor.isSuperAdmin || false
        };
      } else {
        const subUser = await VendorSubUser.findById(refreshTokenDoc.userId).session(session);
        if (!subUser || !subUser.isActive || subUser.authVersion !== refreshTokenDoc.authVersion) {
          throw new SessionAuthError('User account not found or inactive');
        }

        const ticketsAccess = await TicketsUserAccess.findOne({
          userId: subUser._id,
          isActive: true
        }).session(session);

        if (!ticketsAccess) {
          throw new SessionAuthError('Carrot Tickets access not found');
        }

        const vendorForSubUser = await Vendor.findById(subUser.vendorId).session(session);
        if (!vendorForSubUser?.isActive || !vendorForSubUser.apps?.tickets?.enabled) throw new SessionAuthError();
        const subType = vendorForSubUser.operatorType;

        payload = {
          authVersion: subUser.authVersion,
          userId: subUser._id.toString(),
          vendorId: subUser.vendorId.toString(),
          userType: 'sub-user',
          app: 'tickets',
          role: ticketsAccess.role,
          permissions: scopePermissionsToType(ticketsAccess.permissions as any, subType)
        };
      }

      // Generate new access token
      const accessToken = jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_EXPIRY } as SignOptions);

      // Generate new refresh token (rotation)
      const newRefreshToken = this.generateRefreshToken();

      // The old token was claimed atomically above; concurrent replay fails.

      // Store new refresh token
      await this.storeRefreshToken(
        newRefreshToken,
        refreshTokenDoc.userId,
        refreshTokenDoc.vendorId,
        refreshTokenDoc.userType,
        refreshTokenDoc.authVersion,
        undefined,
        session,
      );

      result = { accessToken, refreshToken: newRefreshToken };
    });
    return result;
  }

  /** Organizer logout also invalidates the separate public-site SSO session.
   * A single atomic version change revokes access, refresh and handoff tokens
   * across organizer devices. Other account types retain refresh-only logout. */
  static async logout(accessToken?: string, refreshToken?: string): Promise<void> {
    if (refreshToken !== undefined && (typeof refreshToken !== 'string' || !refreshToken)) {
      throw new HttpError(400, 'Refresh token must be a non-empty string.');
    }
    // Refresh credentials also permit logout after the access token expires.
    const stored = refreshToken ? await RefreshToken.findOne({ token: refreshToken, isRevoked: false, expiresAt: { $gt: new Date() } }) : null;
    const identity = stored || (accessToken ? await this.verifyAndResolveSession(accessToken) : null);
    if (!identity) throw new SessionAuthError('A valid session is required to log out.');
    if (identity.userType === 'vendor') {
      await Vendor.updateOne(
        { _id: identity.vendorId, authVersion: identity.authVersion },
        { $inc: { authVersion: 1 } },
      );
    } else if (refreshToken) {
      await this.revokeRefreshToken(refreshToken);
    }
  }

  /**
   * Revoke refresh token (for logout)
   */
  static async revokeRefreshToken(refreshTokenString: string): Promise<void> {
    await RefreshToken.updateOne(
      { token: refreshTokenString },
      { isRevoked: true }
    );
  }

  /**
   * Revoke all refresh tokens for a user (for security purposes)
   */
  static async revokeAllUserTokens(userId: string | undefined, vendorId: string | undefined): Promise<void> {
    const query: any = { isRevoked: false };

    if (userId) {
      query.userId = userId;
    }
    if (vendorId) {
      query.vendorId = vendorId;
    }

    await RefreshToken.updateMany(query, { isRevoked: true });
  }
}
