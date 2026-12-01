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

const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || 'admin@equipmentrental.com').toLowerCase();
const ADMIN_NAME = process.env.ADMIN_NAME || 'Platform Admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'Admin@123';
const SEED_DEMO_DATA = process.env.SEED_DEMO_DATA === 'true';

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
const BOOKING_STATUSES = ['pending', 'confirmed', 'completed', 'cancelled'];
const PAYMENT_STATUSES = ['pending', 'paid', 'failed', 'refunded'];

const DAY_MS = 24 * 60 * 60 * 1000;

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
    bookingStatus: { $in: ['pending', 'confirmed'] },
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

app.use(express.json({ limit: '2mb' }));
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
 * 6. Health / root routes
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
 * 7. 404 + global error handling
 * ========================================================================== */

app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: `Route ${req.method} ${req.originalUrl} was not found`,
  });
});

// eslint-disable-next-line no-unused-vars
app.use((error, req, res, next) => {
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
 * 8. Bootstrap
 * ========================================================================== */

async function startServer() {
  await connectDatabase();

  if (process.argv.includes('--seed')) {
    await seedDemoData({ force: true });
    await mongoClient.close();
    console.log('[seed] Demo data is ready. Exiting.');
    return;
  }

  await ensureAdminUser();
  if (SEED_DEMO_DATA) await seedDemoData();
  await completeExpiredBookings();
  startCronJobs();

  app.listen(PORT, () => {
    console.log(`[server] Equipment Rental API listening on port ${PORT} (${NODE_ENV})`);
    console.log(`[server] Health check: http://localhost:${PORT}/api/health`);
    console.log(`[server] Stripe: ${stripe ? 'live checkout enabled' : 'demo mode (no STRIPE_SECRET_KEY)'}`);
  });
}

// Placeholders replaced by later feature sections.
async function ensureAdminUser() {}
async function seedDemoData() {}
async function completeExpiredBookings() {}
function startCronJobs() {}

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
