/**
 * ============================================================================
 *  Equipment Rental Platform - REST API
 * ============================================================================
 *  A single-file Express server that powers the Equipment Rental Platform.
 *
 *  Stack   : Node.js + Express 5 + MongoDB (official driver) + JWT + Stripe
 *  Roles   : customer (renter) | owner | admin
 *  Author  : Equipment Rental Platform
 * ============================================================================
 */

import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import dns from 'node:dns';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import Stripe from 'stripe';
import cron from 'node-cron';
import nodemailer from 'nodemailer';
import { MongoClient, ObjectId } from 'mongodb';

/* ==========================================================================
 * 1. Configuration (all secrets are read from environment variables)
 * ========================================================================== */

const NODE_ENV = process.env.NODE_ENV || 'development';
const PORT = Number(process.env.PORT) || 5000;
const DB_NAME = process.env.DB_NAME || 'equipment_rental_platform';
const JWT_SECRET = process.env.JWT_SECRET;
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '7d';
const STRIPE_CURRENCY = (process.env.STRIPE_CURRENCY || 'usd').toLowerCase();
const DEFAULT_AVATAR = 'https://ui-avatars.com/api/?background=0f172a&color=fff&name=';

if (!JWT_SECRET) {
  throw new Error('JWT_SECRET is missing. Add it to your environment variables.');
}

const MONGODB_URI =
  (process.env.MONGODB_URI || '').trim() ||
  (process.env.BETTER_AUTH_DB_URI || '').trim() ||
  `mongodb+srv://${encodeURIComponent(process.env.DB_USER || '')}:${encodeURIComponent(
    process.env.DB_PASSWORD || '',
  )}@${process.env.DB_CLUSTER || 'cluster0.wczjfqe.mongodb.net'}/?retryWrites=true&w=majority`;

// Some local/CI resolvers refuse SRV queries. Allow an explicit DNS override.
if ((process.env.DNS_SERVERS || '').trim()) {
  const servers = process.env.DNS_SERVERS.split(',')
    .map((server) => server.trim())
    .filter(Boolean);
  if (servers.length) {
    try {
      dns.setServers(servers);
    } catch (error) {
      console.warn('[dns] Unable to apply custom DNS servers:', error.message);
    }
  }
}

const ALLOWED_ORIGINS = (process.env.CLIENT_URLS || process.env.CLIENT_URL || 'http://localhost:3000')
  .split(',')
  .map((origin) => origin.trim().replace(/\/$/, ''))
  .filter(Boolean);

const CLIENT_URL = (
  process.env.CLIENT_URL ||
  ALLOWED_ORIGINS[0] ||
  'http://localhost:3000'
).replace(/\/$/, '');
const PAYMENT_SUCCESS_PATH = process.env.PAYMENT_SUCCESS_PATH || '/payment/success';
const PAYMENT_CANCEL_PATH = process.env.PAYMENT_CANCEL_PATH || '/payment/cancel';

const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || 'admin@equipmentrental.com').toLowerCase();
const ADMIN_NAME = process.env.ADMIN_NAME || 'Platform Admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'Admin@123';
const SEED_DEMO_DATA = process.env.SEED_DEMO_DATA === 'true';

// Google OAuth (server-side sign-in flow behind GET /api/auth/google).
const GOOGLE_CLIENT_ID = (process.env.GOOGLE_CLIENT_ID || '').trim();
const GOOGLE_CLIENT_SECRET = (process.env.GOOGLE_CLIENT_SECRET || '').trim();
// Optional override for the callback URL when the public host differs from the request host.
const GOOGLE_REDIRECT_URI = (process.env.GOOGLE_REDIRECT_URI || '').trim();

// Shared catalogue metadata used by validation and the public category endpoint.
const EQUIPMENT_CATEGORIES = [
  'Construction Equipment',
  'Photography Equipment',
  'Vehicles & Transportation',
  'Agriculture Equipment',
  'Electronics',
  'Event Equipment',
];

const RENTAL_TYPES = ['daily', 'weekly', 'monthly'];
const USER_ROLES = ['customer', 'owner', 'admin'];
const BOOKING_STATUSES = ['pending', 'confirmed', 'ongoing', 'completed', 'cancelled'];
const PAYMENT_STATUSES = ['pending', 'paid', 'failed', 'refunded'];

const DAY_MS = 24 * 60 * 60 * 1000;
// Platform service fee charged on top of the rental subtotal. The client shows
// the same rate in its quote, but the server always recalculates the amount.
const SERVICE_FEE_RATE = 0.06;

/* ==========================================================================
 * 2. Database
 * ========================================================================== */

const mongoClient = new MongoClient(MONGODB_URI, {
  serverSelectionTimeoutMS: 20000,
  maxPoolSize: 15,
});

let db;
let users;
let equipment;
let bookings;
let payments;
let favorites;
let reviews;

async function connectDatabase() {
  await mongoClient.connect();
  db = mongoClient.db(DB_NAME);
  users = db.collection('users');
  equipment = db.collection('equipment');
  bookings = db.collection('bookings');
  payments = db.collection('payments');
  favorites = db.collection('favorites');
  reviews = db.collection('reviews');

  await db.command({ ping: 1 });
  await ensureIndexes();
  console.log(`[db] Connected to MongoDB database "${DB_NAME}"`);
}

async function ensureIndexes() {
  await Promise.all([
    users.createIndex({ email: 1 }, { unique: true }),
    users.createIndex({ role: 1 }),

    equipment.createIndex({ status: 1, createdAt: -1 }),
    equipment.createIndex({ category: 1, rentalPrice: 1 }),
    equipment.createIndex({ ownerEmail: 1, createdAt: -1 }),
    equipment.createIndex({ name: 'text', location: 'text', brand: 'text' }),

    bookings.createIndex({ customerEmail: 1, createdAt: -1 }),
    bookings.createIndex({ ownerEmail: 1, createdAt: -1 }),
    bookings.createIndex({ equipmentId: 1, bookingStatus: 1 }),
    bookings.createIndex({ bookingStatus: 1, endDate: 1 }),

    payments.createIndex({ stripeSessionId: 1 }, { unique: true, sparse: true }),
    payments.createIndex({ customerEmail: 1, createdAt: -1 }),
    payments.createIndex({ ownerEmail: 1, paidAt: -1 }),
    payments.createIndex({ paymentStatus: 1 }),

    favorites.createIndex({ customerEmail: 1, equipmentId: 1 }, { unique: true }),

    reviews.createIndex({ createdAt: -1 }),
  ]);
}

/* ==========================================================================
 * 3. Shared helpers
 * ========================================================================== */

class ApiError extends Error {
  constructor(status, message, details = null) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

const asyncHandler = (handler) => (req, res, next) =>
  Promise.resolve(handler(req, res, next)).catch(next);

const sendSuccess = (res, data = null, message = 'OK', status = 200, extra = {}) =>
  res.status(status).json({ success: true, message, data, ...extra });

const escapeRegex = (value = '') => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const isValidEmail = (email = '') => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(email).trim());

// Assignment rule: at least one uppercase, one lowercase and 6+ characters.
const PASSWORD_REGEX = /^(?=.*[a-z])(?=.*[A-Z]).{6,}$/;

const toObjectId = (value) => {
  if (value instanceof ObjectId) return value;
  if (typeof value === 'string' && /^[a-f\d]{24}$/i.test(value)) return new ObjectId(value);
  return null;
};

const parsePagination = (query, defaultLimit = 12) => {
  const page = Math.max(Number.parseInt(query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(Number.parseInt(query.limit, 10) || defaultLimit, 1), 100);
  return { page, limit, skip: (page - 1) * limit };
};

const paginationMeta = (page, limit, total) => ({
  page,
  limit,
  total,
  totalPages: Math.max(Math.ceil(total / limit), 1),
  hasNextPage: page * limit < total,
  hasPrevPage: page > 1,
});

const sanitizeUser = (user) => {
  if (!user) return null;
  const { password, _id, ...rest } = user;
  return { _id: _id?.toString(), id: _id?.toString(), ...rest };
};

const sanitizeDocument = (document) => {
  if (!document) return null;
  const { _id, ...rest } = document;
  return { _id: _id?.toString(), id: _id?.toString(), ...rest };
};

const buildSafeRegex = (term) => new RegExp(escapeRegex(String(term).trim()), 'i');

const normalizeRole = (role) => (role === 'renter' ? 'customer' : role);

const signToken = (user) =>
  jwt.sign(
    {
      id: user._id.toString(),
      email: user.email,
      role: normalizeRole(user.role),
      name: user.name,
    },
    JWT_SECRET,
    { expiresIn: JWT_EXPIRES_IN },
  );

const publicUser = (user) => ({
  name: user.name,
  email: user.email,
  photoURL: user.photoURL,
  role: normalizeRole(user.role),
});

const addDays = (date, days) => new Date(date.getTime() + days * DAY_MS);

const startOfDay = (date) => {
  const copy = new Date(date);
  copy.setUTCHours(0, 0, 0, 0);
  return copy;
};

const roundMoney = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

/** Rental duration units: daily = days, weekly = 7-day blocks, monthly = 30-day blocks. */
const calculateRentalUnits = (startDate, endDate, rentalType) => {
  const rawDays = Math.ceil((endDate.getTime() - startDate.getTime()) / DAY_MS);
  const days = Math.max(rawDays, 1);
  if (rentalType === 'weekly') return { units: Math.ceil(days / 7), days, label: 'week(s)' };
  if (rentalType === 'monthly') return { units: Math.ceil(days / 30), days, label: 'month(s)' };
  return { units: days, days, label: 'day(s)' };
};

/**
 * Number of units already reserved for an equipment item during a date range.
 * Only paid / confirmed bookings block stock, so abandoned checkouts do not
 * lock inventory forever.
 */
async function getReservedQuantity(equipmentId, startDate, endDate, excludeBookingId = null) {
  const filter = {
    equipmentId: equipmentId.toString(),
    paymentStatus: 'paid',
    bookingStatus: { $in: ['pending', 'confirmed', 'ongoing'] },
    startDate: { $lte: endDate },
    endDate: { $gte: startDate },
  };
  if (excludeBookingId) filter._id = { $ne: toObjectId(excludeBookingId) };

  const [result] = await bookings
    .aggregate([
      { $match: filter },
      { $group: { _id: null, quantity: { $sum: '$quantity' } } },
    ])
    .toArray();

  return result?.quantity || 0;
}

/** Build the last N months as { key: '2026-01', label: 'Jan', year } entries. */
function buildMonthBuckets(months = 12) {
  const buckets = [];
  const now = new Date();
  for (let index = months - 1; index >= 0; index -= 1) {
    const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - index, 1));
    buckets.push({
      key: `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`,
      label: date.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' }),
      year: date.getUTCFullYear(),
    });
  }
  return buckets;
}

function mergeMonthlySeries(buckets, rawRows, keys = ['bookings']) {
  const lookup = new Map(rawRows.map((row) => [row._id, row]));
  return buckets.map((bucket) => {
    const row = lookup.get(bucket.key) || {};
    const entry = { month: bucket.key, label: bucket.label, year: bucket.year };
    keys.forEach((key) => {
      entry[key] = row[key] ?? 0;
    });
    return entry;
  });
}

/* ==========================================================================
 * 4. Email notifications (optional - silently skipped without SMTP config)
 * ========================================================================== */

let mailTransport = null;
if (process.env.SMTP_HOST && process.env.SMTP_USER) {
  mailTransport = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT) || 587,
    secure: process.env.SMTP_SECURE === 'true',
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
  });
}

async function sendEmail({ to, subject, html }) {
  if (!mailTransport || !to) return false;
  try {
    await mailTransport.sendMail({
      from: process.env.EMAIL_FROM || 'Equipment Rental Platform <no-reply@equipmentrental.com>',
      to,
      subject,
      html,
    });
    return true;
  } catch (error) {
    console.error('[email] Failed to send notification:', error.message);
    return false;
  }
}

/* ==========================================================================
 * 5. Express app + global middleware
 * ========================================================================== */

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

app.use(
  helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  }),
);

app.use(
  cors({
    origin(origin, callback) {
      // Allow server-to-server calls (curl, Stripe, Render health checks).
      if (!origin) return callback(null, true);

      const cleanOrigin = origin.replace(/\/$/, '');
      const isAllowed =
        ALLOWED_ORIGINS.includes('*') ||
        ALLOWED_ORIGINS.includes(cleanOrigin) ||
        /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(cleanOrigin) ||
        /^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(cleanOrigin) ||
        /^https:\/\/[a-z0-9-]+\.onrender\.com$/i.test(cleanOrigin) ||
        /^https:\/\/[a-z0-9-]+\.netlify\.app$/i.test(cleanOrigin);

      if (isAllowed) return callback(null, true);
      return callback(new ApiError(403, `Origin ${cleanOrigin} is not allowed by CORS`));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  }),
);

app.use(express.json({
  limit: '2mb',
  // Keep the raw buffer so the Stripe webhook signature can be verified.
  verify: (req, res, buffer) => {
    req.rawBody = buffer;
  },
}));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

// Basic protection against credential brute-forcing.
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 100,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { success: false, message: 'Too many authentication attempts. Please try again later.' },
});

/* ==========================================================================
 * 6. Authentication & role-based authorization
 * ========================================================================== */

const verifyToken = asyncHandler(async (req, res, next) => {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';

  if (!token) {
    throw new ApiError(401, 'Access denied. Please sign in to continue.');
  }

  let decoded;
  try {
    decoded = jwt.verify(token, JWT_SECRET);
  } catch (error) {
    throw new ApiError(
      401,
      error.name === 'TokenExpiredError'
        ? 'Your session has expired. Please sign in again.'
        : 'Invalid authentication token.',
    );
  }

  const user = await users.findOne({ _id: toObjectId(decoded.id) });
  if (!user) throw new ApiError(401, 'This account no longer exists.');
  if (user.status === 'blocked') throw new ApiError(403, 'This account has been blocked by an administrator.');

  // Always resolve the role from the database so role changes take effect immediately.
  req.user = sanitizeUser(user);
  req.dbUser = user;
  req.token = token;
  next();
});

/**
 * Optional authentication: attaches req.user when a valid token is present but
 * never rejects the request. Used for pages that are public but render extra
 * information for signed-in owners/admins.
 */
const optionalAuth = asyncHandler(async (req, res, next) => {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) return next();

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const user = await users.findOne({ _id: toObjectId(decoded.id) });
    if (user && user.status !== 'blocked') {
      req.user = sanitizeUser(user);
      req.dbUser = user;
    }
  } catch (error) {
    // Ignore invalid tokens on optional routes.
  }
  return next();
});

const requireRole = (...allowedRoles) => (req, res, next) => {
  if (!req.user) return next(new ApiError(401, 'Authentication is required.'));
  const role = normalizeRole(req.user.role);
  const allowed = allowedRoles.map(normalizeRole);
  if (!allowed.includes(role)) {
    return next(
      new ApiError(403, `Access denied. This action requires ${allowed.join(' or ')} access.`),
    );
  }
  return next();
};

// Challenge 2: custom role middlewares.
const verifyRenter = requireRole('customer');
const verifyCustomer = verifyRenter;
const verifyOwner = requireRole('owner');
const verifyAdmin = requireRole('admin');

const sendAuthResponse = (res, user, message, status = 200) => {
  const token = signToken(user);
  const account = sanitizeUser(user);
  return res.status(status).json({
    success: true,
    message,
    token,
    user: account,
    data: { token, user: account },
  });
};

const validateRegistration = ({ name, email, password }) => {
  const errors = [];
  if (!name || String(name).trim().length < 2) errors.push('Name must be at least 2 characters long.');
  if (!email || !isValidEmail(email)) errors.push('A valid email address is required.');
  if (!password) {
    errors.push('Password is required.');
  } else if (!PASSWORD_REGEX.test(String(password))) {
    errors.push(
      'Password must contain at least one uppercase letter, one lowercase letter and be at least 6 characters long.',
    );
  }
  if (password && String(password).length > 100) errors.push('Password is too long.');
  return errors;
};

/**
 * POST /api/auth/register
 * Email + password registration. Public users always start as a customer.
 */
app.post(
  '/api/auth/register',
  authLimiter,
  asyncHandler(async (req, res) => {
    const { name, email, photoURL } = req.body || {};
    const password = req.body?.password;
    const errors = validateRegistration({ name, email, password });
    if (errors.length) throw new ApiError(400, errors[0], errors);

    // Owners may self-register so they can list equipment; admin is never
    // granted through public sign-up.
    const requestedRole = req.body?.role === 'owner' ? 'owner' : 'customer';

    const normalizedEmail = String(email).trim().toLowerCase();
    const existing = await users.findOne({ email: normalizedEmail });
    if (existing) throw new ApiError(409, 'An account with this email already exists. Please sign in.');

    const normalizedPhoto = String(photoURL || '').trim();
    if (normalizedPhoto && !/^https?:\/\//i.test(normalizedPhoto)) {
      throw new ApiError(400, 'Profile image must be a valid http(s) URL.');
    }

    const now = new Date();
    const document = {
      name: String(name).trim(),
      email: normalizedEmail,
      password: await bcrypt.hash(String(password), 10),
      photoURL:
        normalizedPhoto ||
        `${DEFAULT_AVATAR}${encodeURIComponent(String(name).trim().replace(/\s+/g, '+'))}`,
      role: requestedRole,
      phone: '',
      address: '',
      provider: 'credentials',
      status: 'active',
      createdAt: now,
      updatedAt: now,
    };

    const result = await users.insertOne(document);
    const user = { ...document, _id: result.insertedId };
    sendAuthResponse(res, user, 'Registration successful. Welcome aboard!', 201);
  }),
);

/**
 * POST /api/auth/login
 */
app.post(
  '/api/auth/login',
  authLimiter,
  asyncHandler(async (req, res) => {
    const { email, password } = req.body || {};
    if (!email || !password) throw new ApiError(400, 'Email and password are required.');

    const user = await users.findOne({ email: String(email).trim().toLowerCase() });
    if (!user) throw new ApiError(401, 'Invalid email or password.');
    if (!user.password) {
      throw new ApiError(401, 'This account was created with Google. Please continue with Google.');
    }

    const passwordMatches = await bcrypt.compare(String(password), user.password);
    if (!passwordMatches) throw new ApiError(401, 'Invalid email or password.');
    if (user.status === 'blocked') throw new ApiError(403, 'This account has been blocked by an administrator.');

    await users.updateOne({ _id: user._id }, { $set: { lastLoginAt: new Date() } });
    sendAuthResponse(res, user, `Welcome back, ${user.name}!`);
  }),
);

/**
 * Find or create the Google-backed user for a verified profile.
 * Shared by the POST id-token route and the GET redirect flow.
 * Google sign-ups always default to the customer role.
 */
async function upsertGoogleUser(profile) {
  const normalizedEmail = String(profile.email).trim().toLowerCase();
  let user = await users.findOne({ email: normalizedEmail });

  if (!user) {
    const now = new Date();
    const document = {
      name: profile.name || normalizedEmail.split('@')[0],
      email: normalizedEmail,
      // Google accounts never use password login, but the field stays present.
      password: null,
      photoURL:
        profile.photoURL ||
        `${DEFAULT_AVATAR}${encodeURIComponent((profile.name || normalizedEmail).replace(/\s+/g, '+'))}`,
      role: 'customer', // Google sign-ups are always customers by default.
      phone: '',
      address: '',
      provider: 'google',
      status: 'active',
      createdAt: now,
      updatedAt: now,
    };
    const result = await users.insertOne(document);
    return { ...document, _id: result.insertedId };
  }

  if (user.status === 'blocked') throw new ApiError(403, 'This account has been blocked by an administrator.');
  await users.updateOne(
    { _id: user._id },
    {
      $set: {
        lastLoginAt: new Date(),
        ...(user.photoURL ? {} : { photoURL: profile.photoURL || user.photoURL }),
        ...(user.provider ? {} : { provider: 'google' }),
      },
    },
  );
  return user;
}

/**
 * POST /api/auth/google
 * Accepts a Google ID token (preferred, verified against Google) or the profile
 * returned by the client-side social login bridge.
 */
app.post(
  '/api/auth/google',
  authLimiter,
  asyncHandler(async (req, res) => {
    const { idToken, email, name, photoURL } = req.body || {};
    let profile = null;

    if (idToken) {
      let payload;
      try {
        const response = await fetch(
          `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`,
        );
        payload = await response.json();
        if (!response.ok || payload.error_description) throw new Error(payload.error_description || 'Invalid token');
      } catch (error) {
        throw new ApiError(401, `Google sign-in could not be verified: ${error.message}`);
      }

      if (GOOGLE_CLIENT_ID && payload.aud !== GOOGLE_CLIENT_ID) {
        throw new ApiError(401, 'Google token audience does not match this application.');
      }
      if (String(payload.email_verified) !== 'true') {
        throw new ApiError(401, 'Google account email is not verified.');
      }
      profile = {
        email: payload.email,
        name: payload.name || payload.email?.split('@')[0],
        photoURL: payload.picture,
      };
    } else {
      if (!email || !isValidEmail(email)) throw new ApiError(400, 'A valid Google email is required.');
      profile = {
        email: String(email).trim().toLowerCase(),
        name: String(name || email.split('@')[0]).trim(),
        photoURL: photoURL || '',
      };
    }

    const user = await upsertGoogleUser(profile);

    sendAuthResponse(res, user, `Welcome back, ${user.name}!`);
  }),
);

/**
 * Only trust client callback URLs whose origin is explicitly allowed.
 * Keeps the OAuth flow from being abused as an open redirect.
 */
const resolveClientRedirect = (rawRedirect) => {
  const fallback = `${CLIENT_URL}/auth/callback`;
  if (!rawRedirect) return fallback;
  try {
    const url = new URL(String(rawRedirect));
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return fallback;
    if (!ALLOWED_ORIGINS.includes(url.origin.replace(/\/$/, ''))) return fallback;
    return url.toString();
  } catch {
    return fallback;
  }
};

const googleRedirectUri = (req) =>
  GOOGLE_REDIRECT_URI || `${req.protocol}://${req.get('host')}/api/auth/google/callback`;

/**
 * GET /api/auth/google?redirect=<client callback URL>
 * Starts the server-side Google OAuth flow: validates the redirect target,
 * then sends the browser to Google's consent screen with a signed state.
 */
app.get('/api/auth/google', authLimiter, (req, res) => {
  const redirect = resolveClientRedirect(req.query.redirect);

  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
    return res.redirect(
      `${redirect}?error=${encodeURIComponent(
        'Google sign-in is not configured on the server. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in the server environment.',
      )}`,
    );
  }

  const state = jwt.sign({ r: redirect }, JWT_SECRET, { expiresIn: '10m' });
  const params = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: googleRedirectUri(req),
    response_type: 'code',
    scope: 'openid email profile',
    state,
    prompt: 'select_account',
  });
  return res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params}`);
});

/**
 * GET /api/auth/google/callback
 * Google returns here with ?code=...&state=.... We exchange the code for
 * tokens, look up (or create) the user, sign our own JWT and hand it to the
 * client's /auth/callback page as ?token=... (or ?error=... on failure).
 */
app.get(
  '/api/auth/google/callback',
  authLimiter,
  asyncHandler(async (req, res) => {
    let redirect = resolveClientRedirect(null);
    try {
      const state = String(req.query.state || '');
      if (state) {
        const decoded = jwt.verify(state, JWT_SECRET);
        if (decoded?.r) redirect = resolveClientRedirect(decoded.r);
      }
    } catch {
      // Tampered or expired state falls back to the default client callback.
    }

    const fail = (message) =>
      res.redirect(`${redirect}?error=${encodeURIComponent(String(message))}`);

    try {
      if (req.query.error) {
        return fail(
          req.query.error_description || req.query.error || 'Google sign-in was cancelled.',
        );
      }

      const code = req.query.code;
      if (!code) return fail('Google did not return an authorization code.');

      const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code: String(code),
          client_id: GOOGLE_CLIENT_ID,
          client_secret: GOOGLE_CLIENT_SECRET,
          redirect_uri: googleRedirectUri(req),
          grant_type: 'authorization_code',
        }),
      });
      const tokens = await tokenResponse.json();
      if (!tokenResponse.ok) {
        throw new ApiError(
          502,
          tokens.error_description || tokens.error || 'Google token exchange failed.',
        );
      }

      // Read the profile from Google (userinfo first, id_token as fallback).
      let profile = null;
      if (tokens.access_token) {
        const profileResponse = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
          headers: { Authorization: `Bearer ${tokens.access_token}` },
        });
        const payload = await profileResponse.json();
        if (profileResponse.ok && payload?.email) profile = payload;
      }
      if (!profile && tokens.id_token) {
        const verifyResponse = await fetch(
          `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(tokens.id_token)}`,
        );
        const payload = await verifyResponse.json();
        if (verifyResponse.ok && payload?.email) profile = payload;
      }
      if (!profile) throw new ApiError(502, 'Could not read your Google profile.');
      if (String(profile.email_verified) !== 'true') {
        throw new ApiError(401, 'Google account email is not verified.');
      }

      const user = await upsertGoogleUser({
        email: profile.email,
        name: profile.name || String(profile.email).split('@')[0],
        photoURL: profile.picture,
      });

      return res.redirect(`${redirect}?token=${encodeURIComponent(signToken(user))}`);
    } catch (error) {
      const message =
        error instanceof ApiError ? error.message : 'Google sign-in failed. Please try again.';
      return fail(message);
    }
  }),
);

/**
 * GET /api/auth/me - used by the client to rehydrate the session on reload.
 */
app.get(
  '/api/auth/me',
  verifyToken,
  asyncHandler(async (req, res) => {
    sendSuccess(res, sanitizeUser(req.dbUser), 'Authenticated user');
  }),
);

/* ==========================================================================
 * 7. Profile & user management
 * ========================================================================== */

/**
 * GET /api/users/profile - every authenticated role can read their own profile.
 */
app.get(
  '/api/users/profile',
  verifyToken,
  asyncHandler(async (req, res) => {
    const [favoriteCount, bookingCount] = await Promise.all([
      favorites.countDocuments({ customerEmail: req.user.email }),
      bookings.countDocuments({
        $or: [{ customerEmail: req.user.email }, { ownerEmail: req.user.email }],
      }),
    ]);

    sendSuccess(res, {
      ...sanitizeUser(req.dbUser),
      stats: { favorites: favoriteCount, bookings: bookingCount },
    });
  }),
);

/**
 * PATCH /api/users/profile - update name, photo, phone, address and optionally password.
 */
app.patch(
  '/api/users/profile',
  verifyToken,
  asyncHandler(async (req, res) => {
    const { name, photoURL, phone, address, currentPassword, newPassword } = req.body || {};
    const updates = { updatedAt: new Date() };

    if (name !== undefined) {
      if (String(name).trim().length < 2) throw new ApiError(400, 'Name must be at least 2 characters long.');
      updates.name = String(name).trim();
    }
    if (photoURL !== undefined) {
      if (photoURL && !/^https?:\/\//i.test(String(photoURL))) {
        throw new ApiError(400, 'Profile image must be a valid http(s) URL.');
      }
      updates.photoURL = String(photoURL || '').trim();
    }
    if (phone !== undefined) updates.phone = String(phone || '').trim().slice(0, 30);
    if (address !== undefined) updates.address = String(address || '').trim().slice(0, 250);

    if (newPassword) {
      if (!PASSWORD_REGEX.test(String(newPassword))) {
        throw new ApiError(
          400,
          'New password must contain at least one uppercase letter, one lowercase letter and be at least 6 characters long.',
        );
      }
      if (req.dbUser.password) {
        if (!currentPassword) throw new ApiError(400, 'Current password is required to change your password.');
        const matches = await bcrypt.compare(String(currentPassword), req.dbUser.password);
        if (!matches) throw new ApiError(401, 'Current password is incorrect.');
      }
      updates.password = await bcrypt.hash(String(newPassword), 10);
    }

    await users.updateOne({ _id: req.dbUser._id }, { $set: updates });
    const updated = await users.findOne({ _id: req.dbUser._id });

    sendSuccess(
      res,
      { ...sanitizeUser(updated), token: signToken(updated) },
      'Profile updated successfully',
    );
  }),
);

/**
 * GET /api/users - admin only, supports search, role filter and pagination.
 */
app.get(
  '/api/users',
  verifyToken,
  verifyAdmin,
  asyncHandler(async (req, res) => {
    const { search = '', role = '', status = '' } = req.query;
    const { page, limit, skip } = parsePagination(req.query, 10);
    const filter = {};

    if (search.trim()) {
      const regex = buildSafeRegex(search);
      filter.$or = [{ name: regex }, { email: regex }, { phone: regex }];
    }
    if (role && USER_ROLES.includes(normalizeRole(role))) {
      filter.role = normalizeRole(role);
    }
    if (status && ['active', 'blocked'].includes(status)) {
      filter.status = status;
    }

    const [items, total, roleRows] = await Promise.all([
      users
        .find(filter, { projection: { password: 0 } })
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .toArray(),
      users.countDocuments(filter),
      users.aggregate([{ $group: { _id: '$role', count: { $sum: 1 } } }]).toArray(),
    ]);

    const roleCounts = roleRows.reduce((accumulator, row) => {
      accumulator[normalizeRole(row._id)] = row.count;
      return accumulator;
    }, {});

    res.json({
      success: true,
      message: 'Users loaded',
      data: items.map(sanitizeUser),
      pagination: paginationMeta(page, limit, total),
      roleCounts,
    });
  }),
);

/**
 * PATCH /api/users/:id/role - admin only. Role changes are effective immediately.
 */
app.patch(
  '/api/users/:id/role',
  verifyToken,
  verifyAdmin,
  asyncHandler(async (req, res) => {
    const userId = toObjectId(req.params.id);
    if (!userId) throw new ApiError(400, 'Invalid user id.');

    const role = normalizeRole(req.body?.role);
    if (!USER_ROLES.includes(role)) {
      throw new ApiError(400, `Role must be one of: ${USER_ROLES.join(', ')}.`);
    }
    if (req.user._id === userId.toString() && role !== 'admin') {
      throw new ApiError(400, 'You cannot change your own administrator role.');
    }

    const result = await users.findOneAndUpdate(
      { _id: userId },
      { $set: { role, updatedAt: new Date() } },
      { returnDocument: 'after', projection: { password: 0 } },
    );
    if (!result) throw new ApiError(404, 'User not found.');

    sendSuccess(res, sanitizeUser(result), `Role updated to ${role}.`);
  }),
);

/**
 * PATCH /api/users/:id/status - block or reactivate an account.
 */
app.patch(
  '/api/users/:id/status',
  verifyToken,
  verifyAdmin,
  asyncHandler(async (req, res) => {
    const userId = toObjectId(req.params.id);
    if (!userId) throw new ApiError(400, 'Invalid user id.');

    const status = req.body?.status;
    if (!['active', 'blocked'].includes(status)) {
      throw new ApiError(400, 'Status must be either active or blocked.');
    }
    if (req.user._id === userId.toString()) {
      throw new ApiError(400, 'You cannot change the status of your own account.');
    }

    const result = await users.findOneAndUpdate(
      { _id: userId },
      { $set: { status, updatedAt: new Date() } },
      { returnDocument: 'after', projection: { password: 0 } },
    );
    if (!result) throw new ApiError(404, 'User not found.');

    sendSuccess(res, sanitizeUser(result), `User ${status === 'blocked' ? 'blocked' : 'reactivated'}.`);
  }),
);

/**
 * DELETE /api/users/:id - admin only.
 */
app.delete(
  '/api/users/:id',
  verifyToken,
  verifyAdmin,
  asyncHandler(async (req, res) => {
    const userId = toObjectId(req.params.id);
    if (!userId) throw new ApiError(400, 'Invalid user id.');
    if (req.user._id === userId.toString()) throw new ApiError(400, 'You cannot delete your own account.');

    const user = await users.findOne({ _id: userId });
    if (!user) throw new ApiError(404, 'User not found.');

    await Promise.all([
      users.deleteOne({ _id: userId }),
      favorites.deleteMany({ customerEmail: user.email }),
    ]);

    sendSuccess(res, { deletedId: userId.toString() }, 'User deleted successfully');
  }),
);

/* ==========================================================================
 * 8. Equipment browsing (public)
 * ========================================================================== */

const EQUIPMENT_SORT_OPTIONS = {
  price_asc: { rentalPrice: 1 },
  price_desc: { rentalPrice: -1 },
  newest: { createdAt: -1 },
  oldest: { createdAt: 1 },
  name_asc: { name: 1 },
  name_desc: { name: -1 },
  rating: { rating: -1, createdAt: -1 },
  rating_desc: { rating: -1, createdAt: -1 },
};

const resolveEquipmentSort = (sort) => {
  const key = String(sort || 'newest')
    .trim()
    .toLowerCase()
    .replace(/-/g, '_');
  return EQUIPMENT_SORT_OPTIONS[key] || EQUIPMENT_SORT_OPTIONS.newest;
};

const presentEquipment = (document) => {
  if (!document) return null;
  return {
    ...sanitizeDocument(document),
    isAvailable: Number(document.availableQuantity) > 0,
    owner: {
      name: document.ownerName,
      email: document.ownerEmail,
      photoURL: document.ownerPhoto || '',
    },
  };
};

/**
 * Challenge 1: every filter below is applied by MongoDB, not by the browser.
 * Supports search (name, location, category, brand, description), category,
 * rental type, price range, availability, owner and sorting.
 */
function buildEquipmentFilter(query) {
  const filter = { status: 'approved' };
  const search = String(query.search || query.q || '').trim();

  if (search) {
    const regex = buildSafeRegex(search);
    filter.$or = [
      { name: regex },
      { location: regex },
      { category: regex },
      { brand: regex },
      { description: regex },
    ];
  }

  if (query.category && query.category !== 'all') {
    filter.category = String(query.category).trim();
  }

  if (query.rentalType && query.rentalType !== 'all') {
    const rentalType = String(query.rentalType).trim().toLowerCase();
    if (!RENTAL_TYPES.includes(rentalType)) {
      throw new ApiError(400, `Rental type must be one of: ${RENTAL_TYPES.join(', ')}.`);
    }
    filter.rentalType = rentalType;
  }

  const minPrice = Number(query.minPrice);
  const maxPrice = Number(query.maxPrice);
  if (Number.isFinite(minPrice) || Number.isFinite(maxPrice)) {
    filter.rentalPrice = {};
    if (Number.isFinite(minPrice)) filter.rentalPrice.$gte = minPrice;
    if (Number.isFinite(maxPrice)) filter.rentalPrice.$lte = maxPrice;
  }

  const available = String(query.available ?? query.availability ?? '').toLowerCase();
  if (available === 'true' || available === 'available' || available === 'in_stock') {
    filter.availableQuantity = { $gt: 0 };
  } else if (available === 'false' || available === 'unavailable' || available === 'out_of_stock') {
    filter.availableQuantity = { $lte: 0 };
  }

  if (query.owner) filter.ownerEmail = String(query.owner).trim().toLowerCase();
  if (query.excludeId) {
    const excluded = toObjectId(query.excludeId);
    if (excluded) filter._id = { $ne: excluded };
  }

  return filter;
}

/**
 * GET /api/equipment
 * Public catalogue with search, filters, sorting and pagination.
 */
app.get(
  '/api/equipment',
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query, 9);
    const filter = buildEquipmentFilter(req.query);

    const [items, total, priceRows] = await Promise.all([
      equipment.find(filter).sort(resolveEquipmentSort(req.query.sort)).skip(skip).limit(limit).toArray(),
      equipment.countDocuments(filter),
      equipment
        .aggregate([
          { $match: { status: 'approved' } },
          {
            $group: {
              _id: null,
              min: { $min: '$rentalPrice' },
              max: { $max: '$rentalPrice' },
            },
          },
        ])
        .toArray(),
    ]);

    res.json({
      success: true,
      message: 'Equipment loaded',
      data: items.map(presentEquipment),
      pagination: paginationMeta(page, limit, total),
      filters: {
        categories: EQUIPMENT_CATEGORIES,
        rentalTypes: RENTAL_TYPES,
        priceRange: {
          min: priceRows[0]?.min ?? 0,
          max: priceRows[0]?.max ?? 0,
        },
      },
    });
  }),
);

/**
 * GET /api/equipment/featured - six approved items for the home page.
 */
app.get(
  '/api/equipment/featured',
  asyncHandler(async (req, res) => {
    const requested = Number.parseInt(req.query.limit, 10) || 6;
    const limit = Math.min(Math.max(requested, 1), 12);

    const items = await equipment
      .find({ status: 'approved' })
      .sort({ createdAt: -1 })
      .limit(limit)
      .toArray();

    sendSuccess(res, items.map(presentEquipment), 'Featured equipment loaded');
  }),
);

/**
 * GET /api/equipment/categories - category cards with live counts from MongoDB.
 */
app.get(
  ['/api/equipment/categories', '/api/categories'],
  asyncHandler(async (req, res) => {
    const rows = await equipment
      .aggregate([
        { $match: { status: 'approved' } },
        {
          $group: {
            _id: '$category',
            count: { $sum: 1 },
            image: { $first: '$image' },
          },
        },
      ])
      .toArray();

    const byCategory = new Map(rows.map((row) => [row._id, row]));
    const data = EQUIPMENT_CATEGORIES.map((name) => ({
      name,
      count: byCategory.get(name)?.count || 0,
      image: byCategory.get(name)?.image || null,
    }));

    sendSuccess(res, data, 'Categories loaded');
  }),
);

/**
 * GET /api/equipment/:id - equipment details with related items.
 * Pending/rejected items are only visible to their owner or an admin.
 */
app.get(
  '/api/equipment/:id',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const equipmentId = toObjectId(req.params.id);
    if (!equipmentId) throw new ApiError(400, 'Invalid equipment id.');

    const item = await equipment.findOne({ _id: equipmentId });
    if (!item) throw new ApiError(404, 'Equipment not found.');

    const isPrivilegedViewer =
      req.user &&
      (normalizeRole(req.user.role) === 'admin' ||
        (normalizeRole(req.user.role) === 'owner' && req.user.email === item.ownerEmail));

    if (item.status !== 'approved' && !isPrivilegedViewer) {
      throw new ApiError(404, 'Equipment not found.');
    }

    const related = await equipment
      .find({ status: 'approved', category: item.category, _id: { $ne: item._id } })
      .sort({ createdAt: -1 })
      .limit(4)
      .toArray();

    sendSuccess(
      res,
      {
        ...presentEquipment(item),
        related: related.map(presentEquipment),
      },
      'Equipment details loaded',
    );
  }),
);

/* ==========================================================================
 * 9. Equipment management (owner / admin)
 * ========================================================================== */

const verifyOwnerOrAdmin = requireRole('owner', 'admin');

function parseEquipmentPayload(body = {}, { partial = false } = {}) {
  const errors = [];
  const data = {};
  const provided = (key) => body[key] !== undefined && body[key] !== null;

  // --- text fields -----------------------------------------------------
  const textRules = [
    ['name', { min: 3, max: 120, required: true }],
    ['description', { min: 20, max: 4000, required: true }],
    ['location', { min: 2, max: 150, required: true }],
    ['brand', { min: 0, max: 80, required: false }],
    ['model', { min: 0, max: 80, required: false }],
    ['condition', { min: 0, max: 50, required: false }],
    ['terms', { min: 0, max: 4000, required: false }],
  ];

  textRules.forEach(([key, rule]) => {
    if (!provided(key)) {
      if (rule.required && !partial) errors.push(`${key} is required.`);
      return;
    }
    const value = String(body[key]).trim();
    if (rule.required && !value) errors.push(`${key} is required.`);
    else if (value && value.length < rule.min) errors.push(`${key} must be at least ${rule.min} characters.`);
    if (value.length > rule.max) errors.push(`${key} must be at most ${rule.max} characters.`);
    data[key] = value;
  });

  // --- category --------------------------------------------------------
  if (provided('category')) {
    const category = String(body.category).trim();
    if (!EQUIPMENT_CATEGORIES.includes(category)) {
      errors.push(`Category must be one of: ${EQUIPMENT_CATEGORIES.join(', ')}.`);
    } else {
      data.category = category;
    }
  } else if (!partial) {
    errors.push('category is required.');
  }

  // --- rental type -----------------------------------------------------
  if (provided('rentalType')) {
    const rentalType = String(body.rentalType).trim().toLowerCase();
    if (!RENTAL_TYPES.includes(rentalType)) {
      errors.push(`Rental type must be one of: ${RENTAL_TYPES.join(', ')}.`);
    } else {
      data.rentalType = rentalType;
    }
  } else if (!partial) {
    errors.push('rentalType is required.');
  }

  // --- numbers ---------------------------------------------------------
  if (provided('rentalPrice')) {
    const rentalPrice = Number(body.rentalPrice);
    if (!Number.isFinite(rentalPrice) || rentalPrice <= 0) errors.push('Rental price must be a positive number.');
    else if (rentalPrice > 1000000) errors.push('Rental price is unrealistically high.');
    else data.rentalPrice = roundMoney(rentalPrice);
  } else if (!partial) {
    errors.push('rentalPrice is required.');
  }

  if (provided('availableQuantity')) {
    const quantity = Number(body.availableQuantity);
    if (!Number.isInteger(quantity) || quantity < 0) {
      errors.push('Available quantity must be a whole number of 0 or more.');
    } else {
      data.availableQuantity = quantity;
    }
  } else if (!partial) {
    errors.push('availableQuantity is required.');
  }

  // --- image -----------------------------------------------------------
  if (provided('image')) {
    const image = String(body.image).trim();
    if (!/^https?:\/\/.+/i.test(image)) errors.push('Equipment image must be a valid http(s) URL.');
    data.image = image;
  } else if (!partial) {
    errors.push('image is required.');
  }

  if (errors.length) throw new ApiError(400, errors[0], errors);

  if (!partial) {
    if (!data.condition) data.condition = 'Good';
    if (!data.brand) data.brand = 'Generic';
    if (!data.model) data.model = 'Standard';
    if (!data.terms) {
      data.terms =
        'The renter agrees to return the equipment in the same condition it was received. Late returns may incur additional daily charges. Any damage caused during the rental period is the responsibility of the renter.';
    }
  }

  return data;
}

/**
 * POST /api/equipment - owners list new equipment (pending admin approval).
 */
app.post(
  '/api/equipment',
  verifyToken,
  verifyOwner,
  asyncHandler(async (req, res) => {
    const payload = parseEquipmentPayload(req.body);
    const now = new Date();

    const document = {
      ...payload,
      status: 'pending',
      ownerEmail: req.user.email,
      ownerName: req.user.name,
      ownerPhoto: req.user.photoURL || '',
      totalRentals: 0,
      rating: 0,
      createdAt: now,
      updatedAt: now,
    };

    const result = await equipment.insertOne(document);
    sendSuccess(
      res,
      presentEquipment({ ...document, _id: result.insertedId }),
      'Equipment submitted for approval',
      201,
    );
  }),
);

/**
 * GET /api/equipment/owner/my - owner's own inventory with status stats.
 */
app.get(
  '/api/equipment/owner/my',
  verifyToken,
  verifyOwner,
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query, 10);
    const filter = { ownerEmail: req.user.email };
    const search = String(req.query.search || '').trim();
    const status = String(req.query.status || '').trim().toLowerCase();

    if (search) {
      const regex = buildSafeRegex(search);
      filter.$or = [{ name: regex }, { category: regex }, { location: regex }];
    }
    if (['pending', 'approved', 'rejected'].includes(status)) filter.status = status;

    const [items, total, statusRows] = await Promise.all([
      equipment.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
      equipment.countDocuments(filter),
      equipment
        .aggregate([
          { $match: { ownerEmail: req.user.email } },
          { $group: { _id: '$status', count: { $sum: 1 } } },
        ])
        .toArray(),
    ]);

    const stats = { total: 0, pending: 0, approved: 0, rejected: 0 };
    statusRows.forEach((row) => {
      stats[row._id] = row.count;
      stats.total += row.count;
    });

    res.json({
      success: true,
      message: 'Your equipment loaded',
      data: items.map(presentEquipment),
      pagination: paginationMeta(page, limit, total),
      stats,
    });
  }),
);

/**
 * PATCH /api/equipment/:id - owner (own item) or admin.
 */
app.patch(
  '/api/equipment/:id',
  verifyToken,
  verifyOwnerOrAdmin,
  asyncHandler(async (req, res) => {
    const equipmentId = toObjectId(req.params.id);
    if (!equipmentId) throw new ApiError(400, 'Invalid equipment id.');

    const item = await equipment.findOne({ _id: equipmentId });
    if (!item) throw new ApiError(404, 'Equipment not found.');

    if (normalizeRole(req.user.role) === 'owner' && item.ownerEmail !== req.user.email) {
      throw new ApiError(403, 'You can only update your own equipment.');
    }

    const updates = parseEquipmentPayload(req.body, { partial: true });
    if (!Object.keys(updates).length) throw new ApiError(400, 'No valid fields were provided.');
    updates.updatedAt = new Date();

    const updated = await equipment.findOneAndUpdate(
      { _id: equipmentId },
      { $set: updates },
      { returnDocument: 'after' },
    );

    sendSuccess(res, presentEquipment(updated), 'Equipment updated successfully');
  }),
);

/**
 * DELETE /api/equipment/:id - owner (own item) or admin.
 * Items with live paid rentals cannot be deleted.
 */
app.delete(
  '/api/equipment/:id',
  verifyToken,
  verifyOwnerOrAdmin,
  asyncHandler(async (req, res) => {
    const equipmentId = toObjectId(req.params.id);
    if (!equipmentId) throw new ApiError(400, 'Invalid equipment id.');

    const item = await equipment.findOne({ _id: equipmentId });
    if (!item) throw new ApiError(404, 'Equipment not found.');

    if (normalizeRole(req.user.role) === 'owner' && item.ownerEmail !== req.user.email) {
      throw new ApiError(403, 'You can only delete your own equipment.');
    }

    const activeRentals = await bookings.countDocuments({
      equipmentId: equipmentId.toString(),
      paymentStatus: 'paid',
      bookingStatus: { $in: ['pending', 'confirmed', 'ongoing'] },
    });
    if (normalizeRole(req.user.role) === 'owner' && activeRentals > 0) {
      throw new ApiError(409, 'This equipment has active paid rentals and cannot be deleted yet.');
    }

    await Promise.all([
      equipment.deleteOne({ _id: equipmentId }),
      favorites.deleteMany({ equipmentId: equipmentId.toString() }),
    ]);

    sendSuccess(res, { deletedId: equipmentId.toString() }, 'Equipment deleted successfully');
  }),
);

/**
 * PATCH /api/equipment/:id/status - admin approval workflow (pending/approved/rejected).
 */
app.patch(
  '/api/equipment/:id/status',
  verifyToken,
  verifyAdmin,
  asyncHandler(async (req, res) => {
    const equipmentId = toObjectId(req.params.id);
    if (!equipmentId) throw new ApiError(400, 'Invalid equipment id.');

    const status = String(req.body?.status || '').toLowerCase();
    if (!['pending', 'approved', 'rejected'].includes(status)) {
      throw new ApiError(400, 'Status must be pending, approved or rejected.');
    }

    const updated = await equipment.findOneAndUpdate(
      { _id: equipmentId },
      {
        $set: {
          status,
          updatedAt: new Date(),
          reviewedBy: req.user.email,
          reviewedAt: new Date(),
        },
      },
      { returnDocument: 'after' },
    );
    if (!updated) throw new ApiError(404, 'Equipment not found.');

    sendSuccess(res, presentEquipment(updated), `Equipment ${status}.`);
  }),
);

/**
 * GET /api/equipment/admin/all - admin view of every equipment item.
 */
app.get(
  '/api/equipment/admin/all',
  verifyToken,
  verifyAdmin,
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query, 10);
    const filter = {};
    const search = String(req.query.search || '').trim();
    const status = String(req.query.status || '').trim().toLowerCase();

    if (search) {
      const regex = buildSafeRegex(search);
      filter.$or = [
        { name: regex },
        { ownerEmail: regex },
        { ownerName: regex },
        { category: regex },
        { location: regex },
      ];
    }
    if (['pending', 'approved', 'rejected'].includes(status)) filter.status = status;

    const [items, total, statusRows] = await Promise.all([
      equipment.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
      equipment.countDocuments(filter),
      equipment.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]).toArray(),
    ]);

    const stats = { total: 0, pending: 0, approved: 0, rejected: 0 };
    statusRows.forEach((row) => {
      stats[row._id] = row.count;
      stats.total += row.count;
    });

    res.json({
      success: true,
      message: 'All equipment loaded',
      data: items.map(presentEquipment),
      pagination: paginationMeta(page, limit, total),
      stats,
    });
  }),
);

/* ==========================================================================
 * 10. Favorites (customer)
 * ========================================================================== */

/**
 * GET /api/favorites - customer's saved equipment with full equipment details.
 */
app.get(
  '/api/favorites',
  verifyToken,
  verifyCustomer,
  asyncHandler(async (req, res) => {
    const rows = await favorites.find({ customerEmail: req.user.email }).sort({ createdAt: -1 }).toArray();
    const equipmentIds = rows.map((row) => toObjectId(row.equipmentId)).filter(Boolean);
    const items = equipmentIds.length
      ? await equipment.find({ _id: { $in: equipmentIds } }).toArray()
      : [];
    const byId = new Map(items.map((item) => [item._id.toString(), item]));

    const data = rows
      .filter((row) => byId.has(row.equipmentId))
      .map((row) => ({
        ...sanitizeDocument(row),
        equipment: presentEquipment(byId.get(row.equipmentId)),
      }));

    sendSuccess(res, data, 'Favorites loaded');
  }),
);

/**
 * POST /api/favorites - add an approved equipment item to favorites.
 */
app.post(
  '/api/favorites',
  verifyToken,
  verifyCustomer,
  asyncHandler(async (req, res) => {
    const equipmentId = toObjectId(req.body?.equipmentId);
    if (!equipmentId) throw new ApiError(400, 'A valid equipment id is required.');

    const item = await equipment.findOne({ _id: equipmentId });
    if (!item) throw new ApiError(404, 'Equipment not found.');

    const existing = await favorites.findOne({
      customerEmail: req.user.email,
      equipmentId: equipmentId.toString(),
    });
    if (existing) {
      return sendSuccess(res, sanitizeDocument(existing), 'Equipment is already in your favorites');
    }

    const document = {
      customerEmail: req.user.email,
      equipmentId: equipmentId.toString(),
      createdAt: new Date(),
    };
    const result = await favorites.insertOne(document);

    return sendSuccess(
      res,
      sanitizeDocument({ ...document, _id: result.insertedId }),
      'Added to favorites',
      201,
    );
  }),
);

/**
 * DELETE /api/favorites/:equipmentId - remove an item from favorites.
 */
app.delete(
  '/api/favorites/:equipmentId',
  verifyToken,
  verifyCustomer,
  asyncHandler(async (req, res) => {
    const equipmentId = toObjectId(req.params.equipmentId);
    if (!equipmentId) throw new ApiError(400, 'Invalid equipment id.');

    const result = await favorites.deleteOne({
      customerEmail: req.user.email,
      equipmentId: equipmentId.toString(),
    });
    if (!result.deletedCount) throw new ApiError(404, 'This equipment is not in your favorites.');

    sendSuccess(res, { equipmentId: equipmentId.toString() }, 'Removed from favorites');
  }),
);

/**
 * GET /api/favorites/check/:equipmentId - quick lookup for the details page.
 */
app.get(
  '/api/favorites/check/:equipmentId',
  verifyToken,
  verifyCustomer,
  asyncHandler(async (req, res) => {
    const equipmentId = toObjectId(req.params.equipmentId);
    if (!equipmentId) throw new ApiError(400, 'Invalid equipment id.');

    const favorite = await favorites.findOne({
      customerEmail: req.user.email,
      equipmentId: equipmentId.toString(),
    });

    sendSuccess(res, { isFavorite: Boolean(favorite) }, 'Favorite status');
  }),
);

/* ==========================================================================
 * 11. Bookings / rentals
 * ========================================================================== */

const presentBooking = (document) => {
  if (!document) return null;
  return {
    ...sanitizeDocument(document),
    isPaid: document.paymentStatus === 'paid',
  };
};

async function getBookingStatusStats(filter = {}) {
  const rows = await bookings
    .aggregate([{ $match: filter }, { $group: { _id: '$bookingStatus', count: { $sum: 1 } } }])
    .toArray();

  const stats = { total: 0, pending: 0, confirmed: 0, ongoing: 0, completed: 0, cancelled: 0 };
  rows.forEach((row) => {
    stats[row._id] = row.count;
    stats.total += row.count;
  });
  return stats;
}

async function notifyBookingCompleted(booking) {
  const subject = `Rental completed - ${booking.equipmentName}`;
  const html = `
    <div style="font-family:Arial,sans-serif;line-height:1.6;color:#0f172a">
      <h2 style="margin:0 0 12px">Rental completed</h2>
      <p>Hi ${booking.customerName},</p>
      <p>Your rental of <strong>${booking.equipmentName}</strong> has been marked as completed.</p>
      <p><strong>Rental period:</strong> ${new Date(booking.startDate).toDateString()} &rarr; ${new Date(
        booking.endDate,
      ).toDateString()}<br/>
      <strong>Quantity:</strong> ${booking.quantity}<br/>
      <strong>Total paid:</strong> $${booking.totalAmount}</p>
      <p>Thank you for using the Equipment Rental Platform.</p>
    </div>`;

  const ownerHtml = `
    <div style="font-family:Arial,sans-serif;line-height:1.6;color:#0f172a">
      <h2 style="margin:0 0 12px">Rental completed</h2>
      <p>Hi ${booking.ownerName},</p>
      <p>The rental of <strong>${booking.equipmentName}</strong> to ${booking.customerName} is complete.</p>
      <p><strong>Earnings:</strong> $${booking.totalAmount}</p>
      <p>Log in to your owner dashboard to see your updated analytics.</p>
    </div>`;

  await Promise.all([
    sendEmail({ to: booking.customerEmail, subject, html }),
    sendEmail({ to: booking.ownerEmail, subject, html: ownerHtml }),
  ]);
}

/**
 * POST /api/bookings - customer creates a rental request (payment pending).
 * The server recalculates the amount and re-checks availability: client totals
 * are never trusted.
 */
app.post(
  '/api/bookings',
  verifyToken,
  verifyRenter,
  asyncHandler(async (req, res) => {
    const body = req.body || {};
    const equipmentId = toObjectId(body.equipmentId);
    if (!equipmentId) throw new ApiError(400, 'A valid equipment id is required.');

    const quantity = Number(body.quantity);
    if (!Number.isInteger(quantity) || quantity < 1) {
      throw new ApiError(400, 'Required quantity must be a whole number of at least 1.');
    }

    const startDate = new Date(body.startDate);
    const endDate = new Date(body.endDate);
    if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
      throw new ApiError(400, 'Valid rental start and end dates are required.');
    }
    if (startDate < startOfDay(new Date())) {
      throw new ApiError(400, 'Rental start date cannot be in the past.');
    }
    if (endDate < startDate) {
      throw new ApiError(400, 'Rental end date must be on or after the start date.');
    }

    const contactNumber = String(body.contactNumber || '').trim();
    if (!/^[+\d][\d\s\-()]{5,29}$/.test(contactNumber)) {
      throw new ApiError(400, 'Please provide a valid contact number.');
    }
    const deliveryAddress = String(body.deliveryAddress || '').trim();
    if (deliveryAddress.length < 5) {
      throw new ApiError(400, 'Delivery address must be at least 5 characters long.');
    }
    const notes = String(body.notes || '').trim().slice(0, 1000);

    const item = await equipment.findOne({ _id: equipmentId });
    if (!item) throw new ApiError(404, 'Equipment not found.');
    if (item.status !== 'approved') throw new ApiError(409, 'This equipment is not available for booking yet.');
    if (item.ownerEmail === req.user.email) {
      throw new ApiError(400, 'You cannot book your own equipment.');
    }

    const reserved = await getReservedQuantity(equipmentId, startDate, endDate);
    const availableNow = Number(item.availableQuantity) - reserved;
    if (quantity > availableNow) {
      throw new ApiError(
        409,
        `Only ${Math.max(availableNow, 0)} unit(s) of this equipment are available for the selected dates.`,
        { available: Math.max(availableNow, 0) },
      );
    }

    const { units, days, label } = calculateRentalUnits(startDate, endDate, item.rentalType);
    const subtotal = roundMoney(item.rentalPrice * units * quantity);
    const serviceFee = roundMoney(subtotal * SERVICE_FEE_RATE);
    const totalAmount = roundMoney(subtotal + serviceFee);
    const now = new Date();

    const document = {
      equipmentId: equipmentId.toString(),
      equipmentName: item.name,
      equipmentImage: item.image,
      equipmentCategory: item.category,
      ownerEmail: item.ownerEmail,
      ownerName: item.ownerName,
      ownerPhoto: item.ownerPhoto || '',
      customerEmail: req.user.email,
      customerName: req.user.name,
      customerPhoto: req.user.photoURL || '',
      startDate,
      endDate,
      rentalType: item.rentalType,
      unitPrice: item.rentalPrice,
      quantity,
      durationUnits: units,
      rentalDays: days,
      durationLabel: label,
      contactNumber,
      deliveryAddress,
      notes,
      subtotal,
      serviceFee,
      totalAmount,
      paymentStatus: 'pending',
      bookingStatus: 'pending',
      transactionId: null,
      paidAt: null,
      completedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    const result = await bookings.insertOne(document);
    sendSuccess(
      res,
      presentBooking({ ...document, _id: result.insertedId }),
      'Booking created. Continue to payment to confirm your rental.',
      201,
    );
  }),
);

/**
 * GET /api/bookings/my - customer's own rentals.
 */
app.get(
  '/api/bookings/my',
  verifyToken,
  verifyRenter,
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query, 10);
    const filter = { customerEmail: req.user.email };
    const status = String(req.query.status || '').trim().toLowerCase();
    const search = String(req.query.search || '').trim();

    if (BOOKING_STATUSES.includes(status)) filter.bookingStatus = status;
    if (search) filter.equipmentName = buildSafeRegex(search);

    const [items, total, stats] = await Promise.all([
      bookings.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
      bookings.countDocuments(filter),
      getBookingStatusStats({ customerEmail: req.user.email }),
    ]);

    res.json({
      success: true,
      message: 'Your rentals loaded',
      data: items.map(presentBooking),
      pagination: paginationMeta(page, limit, total),
      stats,
    });
  }),
);

/**
 * GET /api/bookings/owner - rentals placed against the owner's equipment.
 */
app.get(
  '/api/bookings/owner',
  verifyToken,
  verifyOwner,
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query, 10);
    const filter = { ownerEmail: req.user.email };
    const status = String(req.query.status || '').trim().toLowerCase();
    const paymentStatus = String(req.query.paymentStatus || '').trim().toLowerCase();
    const search = String(req.query.search || '').trim();

    if (BOOKING_STATUSES.includes(status)) filter.bookingStatus = status;
    if (PAYMENT_STATUSES.includes(paymentStatus)) filter.paymentStatus = paymentStatus;
    if (search) {
      const regex = buildSafeRegex(search);
      filter.$or = [
        { equipmentName: regex },
        { customerName: regex },
        { customerEmail: regex },
      ];
    }

    const [items, total, stats] = await Promise.all([
      bookings.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
      bookings.countDocuments(filter),
      getBookingStatusStats({ ownerEmail: req.user.email }),
    ]);

    res.json({
      success: true,
      message: 'Equipment rentals loaded',
      data: items.map(presentBooking),
      pagination: paginationMeta(page, limit, total),
      stats,
    });
  }),
);

/**
 * GET /api/bookings - admin view of all rentals.
 */
app.get(
  '/api/bookings',
  verifyToken,
  verifyAdmin,
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query, 10);
    const filter = {};
    const status = String(req.query.status || '').trim().toLowerCase();
    const paymentStatus = String(req.query.paymentStatus || '').trim().toLowerCase();
    const search = String(req.query.search || '').trim();

    if (BOOKING_STATUSES.includes(status)) filter.bookingStatus = status;
    if (PAYMENT_STATUSES.includes(paymentStatus)) filter.paymentStatus = paymentStatus;
    if (search) {
      const regex = buildSafeRegex(search);
      filter.$or = [
        { equipmentName: regex },
        { customerName: regex },
        { customerEmail: regex },
        { ownerName: regex },
        { ownerEmail: regex },
      ];
    }

    const [items, total, stats] = await Promise.all([
      bookings.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
      bookings.countDocuments(filter),
      getBookingStatusStats({}),
    ]);

    res.json({
      success: true,
      message: 'All rentals loaded',
      data: items.map(presentBooking),
      pagination: paginationMeta(page, limit, total),
      stats,
    });
  }),
);

/**
 * GET /api/bookings/:id - a participant (customer/owner) or an admin.
 */
app.get(
  '/api/bookings/:id',
  verifyToken,
  asyncHandler(async (req, res) => {
    const bookingId = toObjectId(req.params.id);
    if (!bookingId) throw new ApiError(400, 'Invalid booking id.');

    const booking = await bookings.findOne({ _id: bookingId });
    if (!booking) throw new ApiError(404, 'Booking not found.');

    const role = normalizeRole(req.user.role);
    const isParticipant = booking.customerEmail === req.user.email || booking.ownerEmail === req.user.email;
    if (role !== 'admin' && !isParticipant) {
      throw new ApiError(403, 'You are not allowed to view this booking.');
    }

    sendSuccess(res, presentBooking(booking), 'Booking loaded');
  }),
);

/**
 * PATCH /api/bookings/:id/status - owner or admin updates the booking status.
 */
app.patch(
  '/api/bookings/:id/status',
  verifyToken,
  requireRole('owner', 'admin'),
  asyncHandler(async (req, res) => {
    const bookingId = toObjectId(req.params.id);
    if (!bookingId) throw new ApiError(400, 'Invalid booking id.');

    const status = String(req.body?.status || req.body?.bookingStatus || '')
      .trim()
      .toLowerCase();
    if (!BOOKING_STATUSES.includes(status)) {
      throw new ApiError(400, `Booking status must be one of: ${BOOKING_STATUSES.join(', ')}.`);
    }

    const booking = await bookings.findOne({ _id: bookingId });
    if (!booking) throw new ApiError(404, 'Booking not found.');

    if (normalizeRole(req.user.role) === 'owner' && booking.ownerEmail !== req.user.email) {
      throw new ApiError(403, 'You can only manage bookings for your own equipment.');
    }
    if (status === 'completed' && booking.paymentStatus !== 'paid') {
      throw new ApiError(409, 'An unpaid booking cannot be marked as completed.');
    }

    const updates = { bookingStatus: status, updatedAt: new Date() };
    if (status === 'completed') updates.completedAt = new Date();
    if (status === 'cancelled') updates.cancelledAt = new Date();

    const updated = await bookings.findOneAndUpdate(
      { _id: bookingId },
      { $set: updates },
      { returnDocument: 'after' },
    );

    if (status === 'completed' && booking.bookingStatus !== 'completed') {
      await equipment.updateOne(
        { _id: toObjectId(booking.equipmentId) },
        { $inc: { totalRentals: 1 } },
      );
      await notifyBookingCompleted(updated);
    }

    sendSuccess(res, presentBooking(updated), `Booking marked as ${status}.`);
  }),
);

/* ==========================================================================
 * 12. Payments (Stripe Checkout)
 * ========================================================================== */

async function getPaymentStats(filter = {}) {
  const rows = await payments
    .aggregate([
      { $match: filter },
      { $group: { _id: '$paymentStatus', count: { $sum: 1 }, amount: { $sum: '$amount' } } },
    ])
    .toArray();

  const stats = { total: 0, pending: 0, paid: 0, failed: 0, refunded: 0, totalRevenue: 0 };
  rows.forEach((row) => {
    stats[row._id] = row.count;
    stats.total += row.count;
    if (row._id === 'paid') stats.totalRevenue = roundMoney(row.amount);
  });
  return stats;
}

async function notifyBookingPaid(booking) {
  const customerHtml = `
    <div style="font-family:Arial,sans-serif;line-height:1.6;color:#0f172a">
      <h2 style="margin:0 0 12px">Payment confirmed</h2>
      <p>Hi ${booking.customerName},</p>
      <p>Your payment for <strong>${booking.equipmentName}</strong> was successful.</p>
      <p><strong>Booking amount:</strong> $${booking.totalAmount}<br/>
      <strong>Rental period:</strong> ${new Date(booking.startDate).toDateString()} &rarr; ${new Date(
        booking.endDate,
      ).toDateString()}</p>
      <p>Your booking is now confirmed. You can view it in your dashboard.</p>
    </div>`;

  const ownerHtml = `
    <div style="font-family:Arial,sans-serif;line-height:1.6;color:#0f172a">
      <h2 style="margin:0 0 12px">New paid booking</h2>
      <p>Hi ${booking.ownerName},</p>
      <p><strong>${booking.customerName}</strong> has paid for a rental of
      <strong>${booking.equipmentName}</strong>.</p>
      <p><strong>Quantity:</strong> ${booking.quantity}<br/>
      <strong>Amount:</strong> $${booking.totalAmount}<br/>
      <strong>Contact:</strong> ${booking.contactNumber}</p>
    </div>`;

  await Promise.all([
    sendEmail({ to: booking.customerEmail, subject: `Payment confirmed - ${booking.equipmentName}`, html: customerHtml }),
    sendEmail({ to: booking.ownerEmail, subject: `New paid rental - ${booking.equipmentName}`, html: ownerHtml }),
  ]);
}

/**
 * Marks a booking as paid and records the transaction in the payments
 * collection. Safe to call more than once (verify endpoint + webhook).
 */
async function finalizeBookingPayment({ booking, sessionId, transactionId, amount, currency, provider }) {
  const now = new Date();

  const claimedBooking = await bookings.findOneAndUpdate(
    { _id: booking._id, paymentStatus: { $ne: 'paid' } },
    {
      $set: {
        paymentStatus: 'paid',
        bookingStatus: booking.bookingStatus === 'pending' ? 'confirmed' : booking.bookingStatus,
        transactionId: transactionId || sessionId,
        paidAt: now,
        updatedAt: now,
      },
    },
    { returnDocument: 'after' },
  );

  const alreadyProcessed = !claimedBooking;
  const updatedBooking = claimedBooking || (await bookings.findOne({ _id: booking._id }));

  const paymentUpdate = {
    bookingId: booking._id.toString(),
    equipmentId: booking.equipmentId,
    equipmentName: booking.equipmentName,
    customerEmail: booking.customerEmail,
    customerName: booking.customerName,
    ownerEmail: booking.ownerEmail,
    ownerName: booking.ownerName,
    amount: roundMoney(amount ?? booking.totalAmount),
    currency: String(currency || STRIPE_CURRENCY).toUpperCase(),
    paymentStatus: 'paid',
    provider: provider || (stripe ? 'stripe' : 'demo'),
    stripeSessionId: sessionId,
    transactionId: transactionId || sessionId,
    paidAt: now,
    updatedAt: now,
  };

  await payments.updateOne(
    { stripeSessionId: sessionId },
    { $set: paymentUpdate, $setOnInsert: { createdAt: now } },
    { upsert: true },
  );

  const payment = await payments.findOne({ stripeSessionId: sessionId });
  if (!alreadyProcessed) await notifyBookingPaid(updatedBooking);

  return { booking: updatedBooking, payment, alreadyProcessed };
}

/**
 * POST /api/payments/create-checkout-session
 * Creates a Stripe Checkout session for a pending booking. When Stripe keys
 * are not configured the endpoint returns a clearly-labelled demo checkout URL
 * so the platform remains testable end-to-end.
 */
app.post(
  '/api/payments/create-checkout-session',
  verifyToken,
  verifyRenter,
  asyncHandler(async (req, res) => {
    const bookingId = toObjectId(req.body?.bookingId);
    if (!bookingId) throw new ApiError(400, 'A valid booking id is required.');

    const booking = await bookings.findOne({ _id: bookingId });
    if (!booking) throw new ApiError(404, 'Booking not found.');
    if (booking.customerEmail !== req.user.email) {
      throw new ApiError(403, 'You can only pay for your own bookings.');
    }
    if (booking.paymentStatus === 'paid') throw new ApiError(409, 'This booking has already been paid.');
    if (booking.bookingStatus === 'cancelled') throw new ApiError(409, 'This booking was cancelled.');
    if (!booking.totalAmount || booking.totalAmount <= 0) {
      throw new ApiError(400, 'This booking has an invalid amount.');
    }

    // Re-check stock at payment time in case other paid bookings consumed it.
    const item = await equipment.findOne({ _id: toObjectId(booking.equipmentId) });
    if (!item || item.status !== 'approved') {
      throw new ApiError(409, 'This equipment is no longer available for booking.');
    }
    const reserved = await getReservedQuantity(
      booking.equipmentId,
      booking.startDate,
      booking.endDate,
      booking._id,
    );
    if (booking.quantity > Number(item.availableQuantity) - reserved) {
      throw new ApiError(409, 'This equipment is no longer available for the selected dates.');
    }

    const now = new Date();
    let sessionId;
    let url;
    let provider;
    let transactionId = null;

    if (stripe) {
      try {
        const session = await stripe.checkout.sessions.create({
          mode: 'payment',
          customer_email: req.user.email,
          client_reference_id: booking._id.toString(),
          line_items: [
            {
              quantity: 1,
              price_data: {
                currency: STRIPE_CURRENCY,
                unit_amount: Math.round(booking.totalAmount * 100),
                product_data: {
                  name: `${booking.equipmentName} rental`,
                  description: `${booking.quantity} unit(s) for ${booking.rentalDays} day(s)`,
                  ...(booking.equipmentImage && /^https?:\/\//i.test(booking.equipmentImage)
                    ? { images: [booking.equipmentImage] }
                    : {}),
                },
              },
            },
          ],
          metadata: {
            bookingId: booking._id.toString(),
            customerEmail: booking.customerEmail,
            ownerEmail: booking.ownerEmail,
            equipmentId: booking.equipmentId,
          },
          success_url: `${CLIENT_URL}${PAYMENT_SUCCESS_PATH}?session_id={CHECKOUT_SESSION_ID}&booking_id=${booking._id}`,
          cancel_url: `${CLIENT_URL}${PAYMENT_CANCEL_PATH}?booking_id=${booking._id}`,
        });

        sessionId = session.id;
        url = session.url;
        provider = 'stripe';
      } catch (error) {
        console.error('[stripe] Checkout creation failed:', error.message);
        throw new ApiError(502, 'Unable to start Stripe Checkout. Please try again.');
      }
    } else {
      sessionId = `demo_${booking._id}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const params = new URLSearchParams({
        session_id: sessionId,
        booking_id: booking._id.toString(),
        demo: '1',
      });
      url = `${CLIENT_URL}${PAYMENT_SUCCESS_PATH}?${params.toString()}`;
      provider = 'demo';
    }

    await payments.insertOne({
      bookingId: booking._id.toString(),
      equipmentId: booking.equipmentId,
      equipmentName: booking.equipmentName,
      customerEmail: booking.customerEmail,
      customerName: booking.customerName,
      ownerEmail: booking.ownerEmail,
      ownerName: booking.ownerName,
      amount: booking.totalAmount,
      currency: STRIPE_CURRENCY.toUpperCase(),
      paymentStatus: 'pending',
      provider,
      stripeSessionId: sessionId,
      transactionId,
      paidAt: null,
      createdAt: now,
      updatedAt: now,
    });

    sendSuccess(
      res,
      {
        url,
        sessionId,
        amount: booking.totalAmount,
        currency: STRIPE_CURRENCY.toUpperCase(),
        demo: !stripe,
      },
      stripe ? 'Stripe Checkout session created' : 'Demo checkout session created',
      201,
    );
  }),
);

/**
 * GET /api/payments/verify?session_id=...
 * Called by the client success page after Stripe redirects back.
 */
app.get(
  '/api/payments/verify',
  verifyToken,
  verifyRenter,
  asyncHandler(async (req, res) => {
    const sessionId = String(req.query.session_id || '').trim();
    if (!sessionId) throw new ApiError(400, 'A Stripe session id is required.');

    let booking = null;
    let paymentRecord = await payments.findOne({ stripeSessionId: sessionId });
    let amount = null;
    let currency = STRIPE_CURRENCY;
    let provider = 'demo';
    let transactionId = sessionId;

    if (sessionId.startsWith('demo_')) {
      if (!paymentRecord) throw new ApiError(404, 'Payment session not found.');
      if (paymentRecord.customerEmail !== req.user.email) {
        throw new ApiError(403, 'This payment session belongs to another account.');
      }
      booking = await bookings.findOne({ _id: toObjectId(paymentRecord.bookingId) });
      if (!booking) throw new ApiError(404, 'Booking not found.');
      amount = paymentRecord.amount;
    } else {
      if (!stripe) {
        throw new ApiError(400, 'Stripe is not configured on this server. Use the demo checkout instead.');
      }

      let session;
      try {
        session = await stripe.checkout.sessions.retrieve(sessionId);
      } catch (error) {
        throw new ApiError(400, 'Unable to retrieve this Stripe Checkout session.');
      }

      if (session.payment_status !== 'paid') {
        throw new ApiError(402, 'Payment has not been completed yet.');
      }

      const bookingId = session.metadata?.bookingId || session.client_reference_id;
      booking = bookingId ? await bookings.findOne({ _id: toObjectId(bookingId) }) : null;
      if (!booking) throw new ApiError(404, 'Booking not found for this payment.');
      if (booking.customerEmail !== req.user.email) {
        throw new ApiError(403, 'This payment session belongs to another account.');
      }

      amount = (session.amount_total || 0) / 100;
      currency = session.currency || STRIPE_CURRENCY;
      provider = 'stripe';
      transactionId =
        (typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id) ||
        session.id;

      if (Math.abs(amount - booking.totalAmount) > 0.01) {
        throw new ApiError(409, 'The paid amount does not match the booking total.');
      }
    }

    if (booking.bookingStatus === 'cancelled') {
      throw new ApiError(409, 'This booking was cancelled and can no longer be paid.');
    }

    if (booking.paymentStatus === 'paid') {
      const existingPayment = paymentRecord || (await payments.findOne({ stripeSessionId: sessionId }));
      return sendSuccess(
        res,
        {
          booking: presentBooking(booking),
          payment: sanitizeDocument(existingPayment),
          alreadyProcessed: true,
        },
        'Payment was already confirmed',
      );
    }

    const result = await finalizeBookingPayment({
      booking,
      sessionId,
      transactionId,
      amount,
      currency,
      provider,
    });

    return sendSuccess(
      res,
      {
        booking: presentBooking(result.booking),
        payment: sanitizeDocument(result.payment),
        alreadyProcessed: result.alreadyProcessed,
      },
      'Payment confirmed. Your booking is now active.',
    );
  }),
);

/**
 * POST /api/payments/webhook - Stripe webhook (signature verified with raw body).
 */
app.post(
  '/api/payments/webhook',
  asyncHandler(async (req, res) => {
    if (!stripe) {
      return res.status(200).json({ received: true, mode: 'demo', message: 'Stripe is not configured.' });
    }
    if (!process.env.STRIPE_WEBHOOK_SECRET) {
      throw new ApiError(400, 'STRIPE_WEBHOOK_SECRET is not configured on this server.');
    }

    const signature = req.headers['stripe-signature'];
    if (!signature) throw new ApiError(400, 'Missing Stripe signature header.');

    let event;
    try {
      event = stripe.webhooks.constructEvent(
        req.rawBody,
        signature,
        process.env.STRIPE_WEBHOOK_SECRET,
      );
    } catch (error) {
      throw new ApiError(400, `Stripe webhook signature verification failed: ${error.message}`);
    }

    if (
      event.type === 'checkout.session.completed' ||
      event.type === 'checkout.session.async_payment_succeeded'
    ) {
      const session = event.data.object;
      if (session.payment_status === 'paid') {
        const bookingId = session.metadata?.bookingId || session.client_reference_id;
        const booking = bookingId ? await bookings.findOne({ _id: toObjectId(bookingId) }) : null;

        if (booking && booking.paymentStatus !== 'paid' && booking.bookingStatus !== 'cancelled') {
          await finalizeBookingPayment({
            booking,
            sessionId: session.id,
            transactionId:
              (typeof session.payment_intent === 'string'
                ? session.payment_intent
                : session.payment_intent?.id) || session.id,
            amount: (session.amount_total || 0) / 100,
            currency: session.currency || STRIPE_CURRENCY,
            provider: 'stripe',
          });
        }
      }
    }

    if (event.type === 'checkout.session.async_payment_failed') {
      const session = event.data.object;
      await payments.updateOne(
        { stripeSessionId: session.id },
        { $set: { paymentStatus: 'failed', updatedAt: new Date() } },
      );
    }

    return res.json({ received: true });
  }),
);

/**
 * GET /api/payments/my - customer payment history.
 */
app.get(
  '/api/payments/my',
  verifyToken,
  verifyRenter,
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query, 10);
    const filter = { customerEmail: req.user.email };
    const status = String(req.query.status || '').trim().toLowerCase();
    if (PAYMENT_STATUSES.includes(status)) filter.paymentStatus = status;

    const [items, total, stats] = await Promise.all([
      payments.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
      payments.countDocuments(filter),
      getPaymentStats({ customerEmail: req.user.email }),
    ]);

    res.json({
      success: true,
      message: 'Payments loaded',
      data: items.map(sanitizeDocument),
      pagination: paginationMeta(page, limit, total),
      stats,
    });
  }),
);

/**
 * GET /api/payments/owner - payments received for the owner's equipment.
 */
app.get(
  '/api/payments/owner',
  verifyToken,
  verifyOwner,
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query, 10);
    const filter = { ownerEmail: req.user.email };
    const status = String(req.query.status || '').trim().toLowerCase();
    if (PAYMENT_STATUSES.includes(status)) filter.paymentStatus = status;

    const [items, total, stats] = await Promise.all([
      payments.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
      payments.countDocuments(filter),
      getPaymentStats({ ownerEmail: req.user.email }),
    ]);

    res.json({
      success: true,
      message: 'Owner payments loaded',
      data: items.map(sanitizeDocument),
      pagination: paginationMeta(page, limit, total),
      stats,
    });
  }),
);

/**
 * GET /api/payments - admin view of every transaction.
 */
app.get(
  '/api/payments',
  verifyToken,
  verifyAdmin,
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query, 10);
    const filter = {};
    const status = String(req.query.status || '').trim().toLowerCase();
    const search = String(req.query.search || '').trim();

    if (PAYMENT_STATUSES.includes(status)) filter.paymentStatus = status;
    if (search) {
      const regex = buildSafeRegex(search);
      filter.$or = [
        { equipmentName: regex },
        { customerName: regex },
        { customerEmail: regex },
        { ownerName: regex },
        { ownerEmail: regex },
        { transactionId: regex },
      ];
    }

    const [items, total, stats] = await Promise.all([
      payments.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
      payments.countDocuments(filter),
      getPaymentStats({}),
    ]);

    res.json({
      success: true,
      message: 'All payments loaded',
      data: items.map(sanitizeDocument),
      pagination: paginationMeta(page, limit, total),
      stats,
    });
  }),
);

/* ==========================================================================
 * 13. Dashboard analytics (admin + owner)
 * ========================================================================== */

function buildMonthlyMap() {
  const map = new Map();
  buildMonthBuckets(6).forEach((bucket) => {
    map.set(bucket.key, { month: bucket.key, label: bucket.label, year: bucket.year, bookings: 0, revenue: 0, users: 0 });
  });
  return map;
}

/**
 * GET /api/analytics/admin - platform-wide metrics for the admin dashboard.
 */
app.get(
  '/api/analytics/admin',
  verifyToken,
  verifyAdmin,
  asyncHandler(async (req, res) => {
    const now = new Date();
    const startOfMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 5, 1));

    const [totalUsers, userRoleRows, totalEquipment, equipmentStatusRows, totalBookings, bookingStats, paymentStats, newUsersThisMonth] =
      await Promise.all([
        users.countDocuments({}),
        users.aggregate([{ $group: { _id: '$role', count: { $sum: 1 } } }]).toArray(),
        equipment.countDocuments({}),
        equipment.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]).toArray(),
        bookings.countDocuments({}),
        getBookingStatusStats({}),
        getPaymentStats({}),
        users.countDocuments({ createdAt: { $gte: startOfMonth } }),
      ]);

    const [bookingMonthRows, revenueMonthRows, userMonthRows, categoryRows, topEquipmentRows, recentBookings] =
      await Promise.all([
        bookings
          .aggregate([
            { $match: { createdAt: { $gte: since } } },
            {
              $group: {
                _id: { $dateToString: { format: '%Y-%m', date: '$createdAt' } },
                bookings: { $sum: 1 },
              },
            },
          ])
          .toArray(),
        payments
          .aggregate([
            { $match: { paymentStatus: 'paid', paidAt: { $gte: since } } },
            {
              $group: {
                _id: { $dateToString: { format: '%Y-%m', date: '$paidAt' } },
                revenue: { $sum: '$amount' },
              },
            },
          ])
          .toArray(),
        users
          .aggregate([
            { $match: { createdAt: { $gte: since } } },
            {
              $group: {
                _id: { $dateToString: { format: '%Y-%m', date: '$createdAt' } },
                users: { $sum: 1 },
              },
            },
          ])
          .toArray(),
        equipment
          .aggregate([
            {
              $group: {
                _id: '$category',
                total: { $sum: 1 },
                approved: { $sum: { $cond: [{ $eq: ['$status', 'approved'] }, 1, 0] } },
              },
            },
            { $sort: { total: -1 } },
          ])
          .toArray(),
        bookings
          .aggregate([
            { $match: { paymentStatus: 'paid' } },
            {
              $group: {
                _id: '$equipmentId',
                name: { $first: '$equipmentName' },
                image: { $first: '$equipmentImage' },
                rentals: { $sum: 1 },
                revenue: { $sum: '$totalAmount' },
              },
            },
            { $sort: { revenue: -1 } },
            { $limit: 5 },
          ])
          .toArray(),
        bookings.find({}).sort({ createdAt: -1 }).limit(6).toArray(),
      ]);

    const monthlyMap = buildMonthlyMap();
    bookingMonthRows.forEach((row) => {
      const entry = monthlyMap.get(row._id);
      if (entry) entry.bookings = row.bookings;
    });
    revenueMonthRows.forEach((row) => {
      const entry = monthlyMap.get(row._id);
      if (entry) entry.revenue = roundMoney(row.revenue);
    });
    userMonthRows.forEach((row) => {
      const entry = monthlyMap.get(row._id);
      if (entry) entry.users = row.users;
    });

    const usersByRole = { customer: 0, owner: 0, admin: 0 };
    userRoleRows.forEach((row) => {
      usersByRole[normalizeRole(row._id)] = row.count;
    });

    const equipmentByStatus = { pending: 0, approved: 0, rejected: 0 };
    equipmentStatusRows.forEach((row) => {
      equipmentByStatus[row._id] = row.count;
    });

    sendSuccess(res, {
      overview: {
        totalUsers,
        newUsersThisMonth,
        totalEquipment,
        totalBookings,
        pendingApprovals: equipmentByStatus.pending,
        completedRentals: bookingStats.completed,
        totalRevenue: paymentStats.totalRevenue,
        activeRentals: bookingStats.confirmed + bookingStats.ongoing,
      },
      users: { total: totalUsers, byRole: usersByRole },
      equipment: { total: totalEquipment, byStatus: equipmentByStatus },
      bookings: { total: totalBookings, byStatus: bookingStats },
      payments: paymentStats,
      monthly: Array.from(monthlyMap.values()),
      categories: categoryRows.map((row) => ({
        category: row._id,
        total: row.total,
        approved: row.approved,
      })),
      topEquipment: topEquipmentRows.map((row) => ({
        equipmentId: row._id,
        name: row.name,
        image: row.image,
        rentals: row.rentals,
        revenue: roundMoney(row.revenue),
      })),
      recentBookings: recentBookings.map(presentBooking),
    });
  }),
);

/**
 * GET /api/analytics/owner - performance metrics for the signed-in owner.
 */
app.get(
  '/api/analytics/owner',
  verifyToken,
  verifyOwner,
  asyncHandler(async (req, res) => {
    const ownerEmail = req.user.email;
    const now = new Date();
    const startOfMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 5, 1));
    const ownerFilter = { ownerEmail };

    const [totalEquipment, equipmentStatusRows, totalBookings, bookingStats, paymentStats, thisMonthEarningsRows] =
      await Promise.all([
        equipment.countDocuments(ownerFilter),
        equipment
          .aggregate([
            { $match: ownerFilter },
            { $group: { _id: '$status', count: { $sum: 1 } } },
          ])
          .toArray(),
        bookings.countDocuments(ownerFilter),
        getBookingStatusStats(ownerFilter),
        getPaymentStats({ ownerEmail, paymentStatus: 'paid' }),
        payments
          .aggregate([
            { $match: { ownerEmail, paymentStatus: 'paid', paidAt: { $gte: startOfMonth } } },
            { $group: { _id: null, total: { $sum: '$amount' } } },
          ])
          .toArray(),
      ]);

    const [bookingMonthRows, earningMonthRows, topEquipmentRows, recentBookings] = await Promise.all([
      bookings
        .aggregate([
          { $match: { ownerEmail, createdAt: { $gte: since } } },
          {
            $group: {
              _id: { $dateToString: { format: '%Y-%m', date: '$createdAt' } },
              bookings: { $sum: 1 },
            },
          },
        ])
        .toArray(),
      payments
        .aggregate([
          { $match: { ownerEmail, paymentStatus: 'paid', paidAt: { $gte: since } } },
          {
            $group: {
              _id: { $dateToString: { format: '%Y-%m', date: '$paidAt' } },
              revenue: { $sum: '$amount' },
            },
          },
        ])
        .toArray(),
      bookings
        .aggregate([
          { $match: { ownerEmail, paymentStatus: 'paid' } },
          {
            $group: {
              _id: '$equipmentId',
              name: { $first: '$equipmentName' },
              image: { $first: '$equipmentImage' },
              rentals: { $sum: 1 },
              revenue: { $sum: '$totalAmount' },
            },
          },
          { $sort: { revenue: -1 } },
          { $limit: 5 },
        ])
        .toArray(),
      bookings.find(ownerFilter).sort({ createdAt: -1 }).limit(6).toArray(),
    ]);

    const monthlyMap = buildMonthlyMap();
    bookingMonthRows.forEach((row) => {
      const entry = monthlyMap.get(row._id);
      if (entry) entry.bookings = row.bookings;
    });
    earningMonthRows.forEach((row) => {
      const entry = monthlyMap.get(row._id);
      if (entry) entry.revenue = roundMoney(row.revenue);
    });

    const equipmentByStatus = { pending: 0, approved: 0, rejected: 0 };
    equipmentStatusRows.forEach((row) => {
      equipmentByStatus[row._id] = row.count;
    });

    const totalEarnings = paymentStats.totalRevenue;
    const paidRentals = paymentStats.paid;

    sendSuccess(res, {
      overview: {
        totalListedEquipment: totalEquipment,
        approvedEquipment: equipmentByStatus.approved,
        pendingApprovals: equipmentByStatus.pending,
        totalBookings,
        activeRentals: bookingStats.confirmed + bookingStats.ongoing,
        pendingRequests: bookingStats.pending,
        completedRentals: bookingStats.completed,
        cancelledRentals: bookingStats.cancelled,
        totalEarnings,
        thisMonthEarnings: roundMoney(thisMonthEarningsRows[0]?.total || 0),
        averageRentalValue: paidRentals ? roundMoney(totalEarnings / paidRentals) : 0,
      },
      equipment: { total: totalEquipment, byStatus: equipmentByStatus },
      bookings: { total: totalBookings, byStatus: bookingStats },
      monthly: Array.from(monthlyMap.values()),
      monthlyEarnings: Array.from(monthlyMap.values()).map((entry) => ({
        month: entry.month,
        label: entry.label,
        year: entry.year,
        earnings: entry.revenue,
      })),
      topEquipment: topEquipmentRows.map((row) => ({
        equipmentId: row._id,
        name: row.name,
        image: row.image,
        rentals: row.rentals,
        revenue: roundMoney(row.revenue),
      })),
      recentBookings: recentBookings.map(presentBooking),
    });
  }),
);

/* ==========================================================================
 * 14. Reviews
 * ========================================================================== */

const presentReview = (document) => {
  if (!document) return null;
  const { customerEmail, ...review } = sanitizeDocument(document);
  return review;
};

/**
 * GET /api/reviews - public customer testimonials for the home page.
 */
app.get(
  '/api/reviews',
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query, 6);
    const [items, total] = await Promise.all([
      reviews.find({}).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
      reviews.countDocuments({}),
    ]);

    res.json({
      success: true,
      message: 'Reviews loaded',
      data: items.map(presentReview),
      pagination: paginationMeta(page, limit, total),
    });
  }),
);

/**
 * POST /api/reviews - only customers with a completed rental may review.
 */
app.post(
  '/api/reviews',
  verifyToken,
  verifyCustomer,
  asyncHandler(async (req, res) => {
    const rating = Number(req.body?.rating);
    const comment = String(req.body?.comment || '').trim();

    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      throw new ApiError(400, 'Rating must be a whole number between 1 and 5.');
    }
    if (comment.length < 10 || comment.length > 600) {
      throw new ApiError(400, 'Review comment must be between 10 and 600 characters.');
    }

    const [completedBooking, existingReview] = await Promise.all([
      bookings.findOne({ customerEmail: req.user.email, bookingStatus: 'completed' }),
      reviews.findOne({ customerEmail: req.user.email }),
    ]);

    if (!completedBooking) {
      throw new ApiError(403, 'You can leave a review after completing at least one rental.');
    }
    if (existingReview) {
      throw new ApiError(409, 'You have already submitted a review. Thank you!');
    }

    const document = {
      customerEmail: req.user.email,
      name: req.user.name,
      photoURL: req.user.photoURL || '',
      rating,
      comment,
      equipmentName: completedBooking.equipmentName,
      createdAt: new Date(),
    };

    const result = await reviews.insertOne(document);
    sendSuccess(res, presentReview({ ...document, _id: result.insertedId }), 'Thank you for your review!', 201);
  }),
);

/**
 * DELETE /api/reviews/:id - admin moderation.
 */
app.delete(
  '/api/reviews/:id',
  verifyToken,
  verifyAdmin,
  asyncHandler(async (req, res) => {
    const reviewId = toObjectId(req.params.id);
    if (!reviewId) throw new ApiError(400, 'Invalid review id.');

    const result = await reviews.deleteOne({ _id: reviewId });
    if (!result.deletedCount) throw new ApiError(404, 'Review not found.');

    sendSuccess(res, { deletedId: reviewId.toString() }, 'Review deleted');
  }),
);

/* ==========================================================================
 * 15. Health / root routes
 * ========================================================================== */

app.get('/', (req, res) => {
  res.json({
    success: true,
    message: 'Equipment Rental Platform API is running',
    version: '1.0.0',
    environment: NODE_ENV,
  });
});

app.get(
  '/api/health',
  asyncHandler(async (req, res) => {
    await db.command({ ping: 1 });
    sendSuccess(res, {
      status: 'healthy',
      database: DB_NAME,
      uptime: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
      stripe: stripe ? 'configured' : 'demo-mode',
    });
  }),
);

/* ==========================================================================
 * Scheduled rental completion
 * ========================================================================== */

/**
 * Cron task: rentals whose end date has passed are closed automatically.
 * - Paid bookings become "completed" (and increment the equipment rental count).
 * - Unpaid bookings are cancelled so stale requests do not linger.
 */
async function completeExpiredBookings() {
  if (!bookings) return { completed: 0, cancelled: 0 };

  const cutoff = startOfDay(new Date());
  const now = new Date();
  const expired = await bookings
    .find({
      bookingStatus: { $in: ['pending', 'confirmed', 'ongoing'] },
      endDate: { $lt: cutoff },
    })
    .toArray();

  let completed = 0;
  let cancelled = 0;

  for (const booking of expired) {
    if (booking.paymentStatus === 'paid') {
      const result = await bookings.updateOne(
        { _id: booking._id, bookingStatus: { $in: ['pending', 'confirmed', 'ongoing'] } },
        { $set: { bookingStatus: 'completed', completedAt: now, updatedAt: now } },
      );

      if (result.modifiedCount) {
        completed += 1;
        await equipment.updateOne(
          { _id: toObjectId(booking.equipmentId) },
          { $inc: { totalRentals: 1 } },
        );
        await notifyBookingCompleted(booking);
      }
    } else {
      const result = await bookings.updateOne(
        { _id: booking._id, bookingStatus: { $in: ['pending', 'confirmed', 'ongoing'] } },
        {
          $set: {
            bookingStatus: 'cancelled',
            cancelledAt: now,
            cancellationReason: 'Rental end date passed without a completed payment.',
            updatedAt: now,
          },
        },
      );
      if (result.modifiedCount) cancelled += 1;
    }
  }

  if (completed || cancelled) {
    console.log(`[cron] Expired rentals processed: ${completed} completed, ${cancelled} cancelled`);
  }
  return { completed, cancelled };
}

function startCronJobs() {
  const schedule = process.env.CRON_SCHEDULE || '5 0 * * *';
  const timezone = process.env.CRON_TIMEZONE || 'UTC';

  if (!cron.validate(schedule)) {
    console.warn(`[cron] Invalid CRON_SCHEDULE "${schedule}". Falling back to "5 0 * * *".`);
  }

  const expression = cron.validate(schedule) ? schedule : '5 0 * * *';
  cron.schedule(
    expression,
    async () => {
      try {
        await completeExpiredBookings();
      } catch (error) {
        console.error('[cron] Failed to process expired rentals:', error);
      }
    },
    { timezone },
  );

  console.log(`[cron] Rental completion job scheduled ("${expression}", ${timezone})`);
}

/* ==========================================================================
 * Demo data seeding
 * ========================================================================== */

const DEMO_OWNER = {
  email: 'owner@equipmentrental.com',
  name: 'Demo Owner',
  password: 'Owner@123',
  photoURL: 'https://i.pravatar.cc/200?img=12',
};

const DEMO_CUSTOMER = {
  email: 'customer@equipmentrental.com',
  name: 'Demo Customer',
  password: 'Customer@123',
  photoURL: 'https://i.pravatar.cc/200?img=32',
};

const DEMO_EQUIPMENT = [
  {
    name: 'CAT 320 Hydraulic Excavator',
    description:
      'A 20-ton hydraulic excavator with GPS grade control, ideal for trenching, demolition and large site preparation. Delivered with a certified operator on request.',
    category: 'Construction Equipment',
    location: 'Austin, TX',
    rentalPrice: 350,
    rentalType: 'daily',
    availableQuantity: 3,
    condition: 'Excellent',
    brand: 'Caterpillar',
    model: '320',
    image:
      'https://images.unsplash.com/photo-1504307651254-35680f356dfd?auto=format&fit=crop&w=1200&q=80',
    rating: 4.9,
    totalRentals: 28,
  },
  {
    name: 'Bosch GBH 2-28 Rotary Hammer',
    description:
      'Professional SDS-plus rotary hammer with three operating modes, vibration control and a complete set of drill bits for concrete and masonry work.',
    category: 'Construction Equipment',
    location: 'Dallas, TX',
    rentalPrice: 45,
    rentalType: 'daily',
    availableQuantity: 6,
    condition: 'Good',
    brand: 'Bosch',
    model: 'GBH 2-28',
    image:
      'https://images.unsplash.com/photo-1572981779307-38b8cabb2407?auto=format&fit=crop&w=1200&q=80',
    rating: 4.7,
    totalRentals: 41,
  },
  {
    name: 'Bobcat S770 Skid Steer Loader',
    description:
      'Turbocharged skid steer loader with 92 HP, high-flow hydraulics and a bucket attachment. Perfect for grading, lifting and moving material around tight sites.',
    category: 'Construction Equipment',
    location: 'Houston, TX',
    rentalPrice: 1650,
    rentalType: 'weekly',
    availableQuantity: 2,
    condition: 'Excellent',
    brand: 'Bobcat',
    model: 'S770',
    image:
      'https://images.unsplash.com/photo-1581094794329-c8112a89af12?auto=format&fit=crop&w=1200&q=80',
    rating: 4.8,
    totalRentals: 16,
  },
  {
    name: 'Sony A7 III Mirrorless Camera Kit',
    description:
      'Full-frame 24MP mirrorless camera with a 28-70mm lens, two batteries, a 128GB card and a hard case. Ideal for events, portraits and commercial shoots.',
    category: 'Photography Equipment',
    location: 'Austin, TX',
    rentalPrice: 85,
    rentalType: 'daily',
    availableQuantity: 4,
    condition: 'Like New',
    brand: 'Sony',
    model: 'A7 III',
    image:
      'https://images.unsplash.com/photo-1516035069371-29a1b244cc32?auto=format&fit=crop&w=1200&q=80',
    rating: 5,
    totalRentals: 63,
  },
  {
    name: 'DJI Mavic 3 Pro Drone',
    description:
      'Triple-camera flagship drone with 4K/120fps video, 43 minutes of flight time and a rugged carry case. Includes extra batteries and propellers.',
    category: 'Photography Equipment',
    location: 'San Antonio, TX',
    rentalPrice: 550,
    rentalType: 'weekly',
    availableQuantity: 2,
    condition: 'Excellent',
    brand: 'DJI',
    model: 'Mavic 3 Pro',
    image:
      'https://images.unsplash.com/photo-1473968512647-3e447244af8f?auto=format&fit=crop&w=1200&q=80',
    rating: 4.9,
    totalRentals: 22,
  },
  {
    name: 'Canon EF 70-200mm f/2.8 Lens',
    description:
      'Professional telephoto zoom lens with image stabilisation, weather sealing and silent autofocus. Perfect for portraits, sports and wedding photography.',
    category: 'Photography Equipment',
    location: 'Dallas, TX',
    rentalPrice: 55,
    rentalType: 'daily',
    availableQuantity: 5,
    condition: 'Excellent',
    brand: 'Canon',
    model: 'EF 70-200mm',
    image:
      'https://images.unsplash.com/photo-1617005082133-548c4dd27f35?auto=format&fit=crop&w=1200&q=80',
    rating: 4.8,
    totalRentals: 37,
  },
  {
    name: 'Ford F-250 Super Duty Pickup',
    description:
      'Crew cab 4x4 pickup with a 6.7L diesel engine, tow package and bed liner. Great for hauling equipment, trailers and crew between job sites.',
    category: 'Vehicles & Transportation',
    location: 'Austin, TX',
    rentalPrice: 120,
    rentalType: 'daily',
    availableQuantity: 2,
    condition: 'Good',
    brand: 'Ford',
    model: 'F-250',
    image:
      'https://images.unsplash.com/photo-1519003722824-194d4455a60c?auto=format&fit=crop&w=1200&q=80',
    rating: 4.7,
    totalRentals: 31,
  },
  {
    name: 'John Deere 5075E Utility Tractor',
    description:
      '75 HP utility tractor with a front-end loader, 4WD and three-point hitch. Suitable for ploughing, hauling and general field maintenance.',
    category: 'Agriculture Equipment',
    location: 'Round Rock, TX',
    rentalPrice: 5200,
    rentalType: 'monthly',
    availableQuantity: 1,
    condition: 'Excellent',
    brand: 'John Deere',
    model: '5075E',
    image:
      'https://images.unsplash.com/photo-1500937386664-56d1dfef3854?auto=format&fit=crop&w=1200&q=80',
    rating: 4.9,
    totalRentals: 9,
  },
  {
    name: 'Stihl MS 271 Farm Boss Chainsaw',
    description:
      'Professional 50cc chainsaw with a 20-inch bar, anti-vibration system and safety chain. Includes chaps, a helmet and two spare chains.',
    category: 'Agriculture Equipment',
    location: 'Georgetown, TX',
    rentalPrice: 60,
    rentalType: 'daily',
    availableQuantity: 4,
    condition: 'Good',
    brand: 'Stihl',
    model: 'MS 271',
    image:
      'https://images.unsplash.com/photo-1504148455328-c376907d081c?auto=format&fit=crop&w=1200&q=80',
    rating: 4.6,
    totalRentals: 18,
  },
  {
    name: 'Yamaha EF2000iS Inverter Generator',
    description:
      'Quiet 2000W inverter generator delivering clean power for events, camping and sensitive electronics. Fuel-efficient, lightweight and easy to transport.',
    category: 'Electronics',
    location: 'Austin, TX',
    rentalPrice: 220,
    rentalType: 'weekly',
    availableQuantity: 3,
    condition: 'Excellent',
    brand: 'Yamaha',
    model: 'EF2000iS',
    image:
      'https://images.unsplash.com/photo-1581092160562-40aa08e78837?auto=format&fit=crop&w=1200&q=80',
    rating: 4.8,
    totalRentals: 26,
  },
  {
    name: 'JBL SRX828SP PA System',
    description:
      'Dual 18-inch powered subwoofer with two 12-inch tops, stands, a mixer and all cables. Perfect for weddings, parties and corporate events.',
    category: 'Event Equipment',
    location: 'Dallas, TX',
    rentalPrice: 150,
    rentalType: 'daily',
    availableQuantity: 2,
    condition: 'Excellent',
    brand: 'JBL',
    model: 'SRX828SP',
    image:
      'https://images.unsplash.com/photo-1493225457124-a3eb161ffa5f?auto=format&fit=crop&w=1200&q=80',
    rating: 4.9,
    totalRentals: 34,
  },
  {
    name: '20ft Mobile Stage Trailer',
    description:
      'Hydraulic mobile stage with canopy, LED lighting and an accessible ramp. Includes delivery within 30 miles and a professional setup crew.',
    category: 'Event Equipment',
    location: 'Houston, TX',
    rentalPrice: 400,
    rentalType: 'daily',
    availableQuantity: 1,
    condition: 'Good',
    brand: 'Stageline',
    model: 'SL-20',
    image:
      'https://images.unsplash.com/photo-1470229722913-7c0e2dbbafd3?auto=format&fit=crop&w=1200&q=80',
    rating: 4.8,
    totalRentals: 12,
  },
];

const DEMO_REVIEWS = [
  {
    name: 'Emily Carter',
    customerEmail: 'emily.carter@example.com',
    photoURL: 'https://i.pravatar.cc/150?img=47',
    rating: 5,
    comment:
      'Booked a camera kit for a weekend wedding and everything arrived spotless. The owner even included spare batteries. Will absolutely rent again.',
    equipmentName: 'Sony A7 III Mirrorless Camera Kit',
  },
  {
    name: 'Marcus Lee',
    customerEmail: 'marcus.lee@example.com',
    photoURL: 'https://i.pravatar.cc/150?img=13',
    rating: 5,
    comment:
      'The excavator was delivered exactly on time and the checkout process took less than two minutes. Transparent pricing and no surprises.',
    equipmentName: 'CAT 320 Hydraulic Excavator',
  },
  {
    name: 'Sofia Ramirez',
    customerEmail: 'sofia.ramirez@example.com',
    photoURL: 'https://i.pravatar.cc/150?img=45',
    rating: 4,
    comment:
      'Flexible weekly pricing saved us a fortune on a month-long landscaping project. Support answered every question quickly.',
    equipmentName: 'Bobcat S770 Skid Steer Loader',
  },
  {
    name: 'Daniel Kim',
    customerEmail: 'daniel.kim@example.com',
    photoURL: 'https://i.pravatar.cc/150?img=11',
    rating: 5,
    comment:
      'Secure Stripe payment, instant booking confirmation and a verified owner. This is how equipment rental should work.',
    equipmentName: 'DJI Mavic 3 Pro Drone',
  },
  {
    name: 'Aisha Patel',
    customerEmail: 'aisha.patel@example.com',
    photoURL: 'https://i.pravatar.cc/150?img=44',
    rating: 5,
    comment:
      'Rented a PA system for our community event. The owner walked us through the setup and the sound was incredible. Highly recommended.',
    equipmentName: 'JBL SRX828SP PA System',
  },
  {
    name: 'Tom Becker',
    customerEmail: 'tom.becker@example.com',
    photoURL: 'https://i.pravatar.cc/150?img=53',
    rating: 4,
    comment:
      'Great selection of event gear and fair deposit terms. The stage trailer turned our outdoor fundraiser into a proper production.',
    equipmentName: '20ft Mobile Stage Trailer',
  },
];

async function ensureDemoUser(demoUser, role, now) {
  const existing = await users.findOne({ email: demoUser.email });
  const password = await bcrypt.hash(demoUser.password, 10);

  if (existing) {
    await users.updateOne(
      { _id: existing._id },
      {
        $set: {
          name: demoUser.name,
          role,
          photoURL: demoUser.photoURL,
          password,
          provider: 'credentials',
          status: 'active',
          updatedAt: now,
        },
      },
    );
    return existing;
  }

  const document = {
    name: demoUser.name,
    email: demoUser.email,
    password,
    photoURL: demoUser.photoURL,
    role,
    phone: '',
    address: '',
    provider: 'credentials',
    status: 'active',
    createdAt: now,
    updatedAt: now,
  };
  const result = await users.insertOne(document);
  return { ...document, _id: result.insertedId };
}

async function seedDemoData({ force = false } = {}) {
  try {
    if (force) {
      await Promise.all([
        equipment.deleteMany({ seeded: true }),
        bookings.deleteMany({ seeded: true }),
        payments.deleteMany({ seeded: true }),
        reviews.deleteMany({ seeded: true }),
      ]);
      console.log('[seed] Previous demo content removed');
    }

    const now = new Date();
    await Promise.all([
      ensureDemoUser(DEMO_OWNER, 'owner', now),
      ensureDemoUser(DEMO_CUSTOMER, 'customer', now),
    ]);

    let equipmentCount = await equipment.countDocuments({});
    if (force || equipmentCount === 0) {
      const documents = DEMO_EQUIPMENT.map((item, index) => ({
        ...item,
        status: 'approved',
        ownerEmail: DEMO_OWNER.email,
        ownerName: DEMO_OWNER.name,
        ownerPhoto: DEMO_OWNER.photoURL,
        terms:
          'The renter agrees to return the equipment in the same condition it was received. Late returns may incur additional daily charges. Any damage caused during the rental period is the responsibility of the renter.',
        seeded: true,
        createdAt: new Date(now.getTime() - index * 2 * DAY_MS),
        updatedAt: now,
      }));
      await equipment.insertMany(documents);
      equipmentCount = documents.length;
      console.log(`[seed] Inserted ${documents.length} demo equipment items`);
    }

    const reviewCount = await reviews.countDocuments({});
    if (force || reviewCount === 0) {
      const documents = DEMO_REVIEWS.map((review, index) => ({
        ...review,
        seeded: true,
        createdAt: new Date(now.getTime() - (index + 1) * 3 * DAY_MS),
      }));
      await reviews.insertMany(documents);
      console.log(`[seed] Inserted ${documents.length} demo reviews`);
    }

    const bookingCount = await bookings.countDocuments({});
    if (force || bookingCount === 0) {
      const items = await equipment.find({ status: 'approved' }).sort({ createdAt: -1 }).limit(11).toArray();
      const first = items[0];
      const second = items[1] || items[0];
      const third = items[2] || items[0];

      if (first) {
        const plan = [
          { item: first, status: 'completed', paymentStatus: 'paid', startOffset: -95, endOffset: -92, quantity: 1 },
          { item: second, status: 'completed', paymentStatus: 'paid', startOffset: -40, endOffset: -36, quantity: 1 },
          { item: third, status: 'confirmed', paymentStatus: 'paid', startOffset: 6, endOffset: 9, quantity: 2 },
          { item: first, status: 'pending', paymentStatus: 'pending', startOffset: 15, endOffset: 18, quantity: 1 },
        ];

        const bookingDocuments = plan.map((entry, index) => {
          const startDate = new Date(now.getTime() + entry.startOffset * DAY_MS);
          const endDate = new Date(now.getTime() + entry.endOffset * DAY_MS);
          const { units, days, label } = calculateRentalUnits(
            startDate,
            endDate,
            entry.item.rentalType,
          );
          const createdAt = new Date(now.getTime() + (entry.startOffset - 1) * DAY_MS);
          const subtotal = roundMoney(entry.item.rentalPrice * units * entry.quantity);
          const serviceFee = roundMoney(subtotal * SERVICE_FEE_RATE);
          return {
            equipmentId: entry.item._id.toString(),
            equipmentName: entry.item.name,
            equipmentImage: entry.item.image,
            equipmentCategory: entry.item.category,
            ownerEmail: entry.item.ownerEmail,
            ownerName: entry.item.ownerName,
            ownerPhoto: entry.item.ownerPhoto,
            customerEmail: DEMO_CUSTOMER.email,
            customerName: DEMO_CUSTOMER.name,
            customerPhoto: DEMO_CUSTOMER.photoURL,
            startDate,
            endDate,
            rentalType: entry.item.rentalType,
            unitPrice: entry.item.rentalPrice,
            quantity: entry.quantity,
            durationUnits: units,
            rentalDays: days,
            durationLabel: label,
            contactNumber: '+1 512 555 0142',
            deliveryAddress: '500 Congress Ave, Austin, TX 78701',
            notes: index === 2 ? 'Please deliver after 9am.' : '',
            subtotal,
            serviceFee,
            totalAmount: roundMoney(subtotal + serviceFee),
            paymentStatus: entry.paymentStatus,
            bookingStatus: entry.status,
            transactionId: entry.paymentStatus === 'paid' ? `seed_txn_${index + 1}` : null,
            paidAt: entry.paymentStatus === 'paid' ? createdAt : null,
            completedAt: entry.status === 'completed' ? endDate : null,
            seeded: true,
            createdAt,
            updatedAt: createdAt,
          };
        });

        const result = await bookings.insertMany(bookingDocuments);
        const paymentDocuments = bookingDocuments
          .map((booking, index) => ({ booking, id: result.insertedIds[index] }))
          .filter(({ booking }) => booking.paymentStatus === 'paid')
          .map(({ booking, id }, index) => ({
            bookingId: id.toString(),
            equipmentId: booking.equipmentId,
            equipmentName: booking.equipmentName,
            customerEmail: booking.customerEmail,
            customerName: booking.customerName,
            ownerEmail: booking.ownerEmail,
            ownerName: booking.ownerName,
            amount: booking.totalAmount,
            currency: 'USD',
            paymentStatus: 'paid',
            provider: 'demo',
            stripeSessionId: `seed_cs_${id.toString()}`,
            transactionId: `seed_pi_${index + 1}`,
            paidAt: booking.paidAt,
            seeded: true,
            createdAt: booking.createdAt,
            updatedAt: booking.createdAt,
          }));

        if (paymentDocuments.length) await payments.insertMany(paymentDocuments);
        console.log(
          `[seed] Inserted ${bookingDocuments.length} demo bookings and ${paymentDocuments.length} payments`,
        );
      }
    }

    console.log(
      `[seed] Demo accounts ready: ${DEMO_OWNER.email} (owner), ${DEMO_CUSTOMER.email} (customer)`,
    );
  } catch (error) {
    console.error('[seed] Demo seeding failed:', error.message);
    if (process.argv.includes('--seed')) throw error;
  }
}

/* ==========================================================================
 * 16. 404 + global error handling
 * ========================================================================== */

app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: `Route ${req.method} ${req.originalUrl} was not found`,
  });
});

// eslint-disable-next-line no-unused-vars
app.use((error, req, res, next) => {
  if (error?.code === 11000) {
    return res.status(409).json({
      success: false,
      message: 'A record with these details already exists.',
    });
  }

  const status = error.status || error.statusCode || 500;
  if (status >= 500) {
    console.error('[error]', error);
  }
  res.status(status).json({
    success: false,
    message: error.message || 'Internal server error',
    ...(error.details ? { details: error.details } : {}),
  });
});

/* ==========================================================================
 * 17. Bootstrap
 * ========================================================================== */

async function startServer() {
  await connectDatabase();
  await ensureAdminUser();

  if (process.argv.includes('--seed')) {
    await seedDemoData({ force: true });
    await mongoClient.close();
    console.log('[seed] Demo data is ready. Exiting.');
    return;
  }

  if (SEED_DEMO_DATA) await seedDemoData();
  await completeExpiredBookings();
  startCronJobs();

  app.listen(PORT, () => {
    console.log(`[server] Equipment Rental API listening on port ${PORT} (${NODE_ENV})`);
    console.log(`[server] Health check: http://localhost:${PORT}/api/health`);
    console.log(`[server] Stripe: ${stripe ? 'live checkout enabled' : 'demo mode (no STRIPE_SECRET_KEY)'}`);
  });
}

/**
 * Creates (or refreshes) the environment-defined administrator account so the
 * submitted admin credentials always work, even after a database reset.
 */
async function ensureAdminUser() {
  try {
    const now = new Date();
    const password = await bcrypt.hash(ADMIN_PASSWORD, 10);
    const existing = await users.findOne({ email: ADMIN_EMAIL });
    const baseDocument = {
      name: ADMIN_NAME,
      email: ADMIN_EMAIL,
      password,
      photoURL: `${DEFAULT_AVATAR}${encodeURIComponent(ADMIN_NAME.replace(/\s+/g, '+'))}`,
      role: 'admin',
      phone: '',
      address: '',
      provider: 'credentials',
      status: 'active',
      updatedAt: now,
    };

    if (!existing) {
      await users.insertOne({ ...baseDocument, createdAt: now });
      console.log(`[seed] Admin account created: ${ADMIN_EMAIL}`);
      return;
    }

    await users.updateOne({ _id: existing._id }, { $set: baseDocument });
    console.log(`[seed] Admin account ready: ${ADMIN_EMAIL}`);
  } catch (error) {
    console.error('[seed] Failed to ensure the admin account:', error.message);
  }
}

process.on('SIGINT', async () => {
  await mongoClient.close();
  process.exit(0);
});

process.on('SIGTERM', async () => {
  await mongoClient.close();
  process.exit(0);
});

startServer().catch((error) => {
  console.error('[startup] Failed to start server:', error);
  process.exit(1);
});
