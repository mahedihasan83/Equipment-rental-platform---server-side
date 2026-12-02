# Equipment Rental Platform — Server API

A production-ready REST API for a full-stack equipment rental marketplace. Equipment owners list
their gear, customers search, book and pay for rentals, and administrators manage users, listings,
bookings and revenue from a single secure backend.

Built with **Node.js, Express 5, MongoDB, JWT, Stripe and node-cron**.

> **Live API URL:** `https://equipment-rental-api.onrender.com` _(replace with your deployed Render URL)_
>
> **Client repository:** `https://github.com/your-username/equipment-rental-platform-client` _(replace)_
>
> **Server repository:** `https://github.com/your-username/equipment-rental-platform-server` _(replace)_

---

## Table of contents

1. [Purpose](#purpose)
2. [Key features](#key-features)
3. [Demo credentials](#demo-credentials)
4. [Tech stack & npm packages](#tech-stack--npm-packages)
5. [Project structure](#project-structure)
6. [Local setup](#local-setup)
7. [Environment variables](#environment-variables)
8. [API reference](#api-reference)
9. [Client integration guide](#client-integration-guide)
10. [Security implementation](#security-implementation)
11. [Deployment guide](#deployment-guide)
12. [Scheduled jobs & email notifications](#scheduled-jobs--email-notifications)
13. [Assignment requirement coverage](#assignment-requirement-coverage)
14. [Troubleshooting](#troubleshooting)

---

## Purpose

Renting equipment is often slow and opaque: owners advertise on social media, renters have no way to
verify availability, and payments happen in cash. The **Equipment Rental Platform** solves that with
a transparent marketplace where:

- **Owners** publish equipment with pricing, stock, rental terms and photos.
- **Customers (renters)** search and filter real inventory, save favorites, book for specific dates and
  pay securely through Stripe Checkout.
- **Admins** approve listings, manage users and monitor platform-wide revenue and booking activity.

This repository contains the **server-side API only**; the Next.js App Router client consumes it.

---

## Key features

### Public
- Approved-only equipment catalogue with **server-side search, category/rental-type/price/availability
  filters, sorting and pagination**.
- Featured equipment (6 items), category cards with live counts and related equipment.
- Customer reviews/testimonials.
- Equipment details with owner information and rental terms.

### Authentication & authorization
- Email + password registration with the required password policy
  (uppercase + lowercase + 6 characters).
- **JWT access tokens** (`Bearer` header, 7-day expiry by default).
- **Google sign-in** with new accounts defaulting to the `customer` role.
- Role-based access control with `verifyToken`, `verifyRenter`, `verifyOwner`, `verifyAdmin`
  middlewares. Roles are always resolved from MongoDB, so changes apply immediately.
- Session rehydration endpoint (`GET /api/auth/me`) so signed-in users never bounce back to login on reload.

### Customer
- Book equipment for a date range with quantity, contact number, delivery address and notes.
- Server-side price calculation and **overlapping-booking availability validation**.
- Stripe Checkout payment, payment verification and payment history.
- Favorites (add / list / check / remove).
- My Rentals with booking and payment status, pagination and status counters.
- Profile editing (name, photo, phone, address, password).

### Owner
- Add, update and delete equipment (new listings start as `pending`).
- My Equipment with status statistics and search.
- My Equipment Rental table with customer, duration, quantity, amount, payment and booking status.
- Owner analytics: listed equipment, active/completed rentals, total & monthly earnings,
  average rental value, top equipment.
- Owner payment/transaction history.

### Admin
- User management: list/search, change role, block/reactivate, delete.
- Equipment approval workflow: pending / approved / rejected, plus full CRUD.
- All rentals and all payments with filters, search and totals.
- Platform analytics: users, equipment, bookings, pending approvals, completed rentals, total revenue,
  monthly bookings/revenue/new users, category distribution and top equipment.
- Review moderation.

### Technical
- Server-side validation for every write endpoint, safe regex search, ObjectId guards.
- Stripe webhook with signature verification and idempotent payment finalization.
- `node-cron` job that completes expired paid rentals and cancels stale unpaid bookings.
- Optional email notifications (SMTP) for payment confirmation and rental completion.
- Helmet security headers, CORS allowlist, auth rate limiting, JSON 404/error handlers.
- Idempotent demo seeder with 12 equipment items, 6 reviews and analytics-ready bookings.

---

## Demo credentials

These accounts are created automatically on startup when `SEED_DEMO_DATA=true` (the default in
`.env.example` for the demonstration build):

| Role | Email | Password |
| --- | --- | --- |
| **Admin** | `admin@equipmentrental.com` | `Admin@123` |
| **Owner** | `owner@equipmentrental.com` | `Owner@123` |
| **Customer** | `customer@equipmentrental.com` | `Customer@123` |

The admin account is controlled by `ADMIN_NAME`, `ADMIN_EMAIL` and `ADMIN_PASSWORD` environment
variables and is refreshed at boot. Demo owner/customer passwords are also refreshed when seeding runs.

---

## Tech stack & npm packages

| Area | Technology |
| --- | --- |
| Runtime | Node.js 20+ (ES Modules) |
| Framework | Express 5 |
| Database | MongoDB Atlas (official `mongodb` driver) |
| Auth | `jsonwebtoken`, `bcryptjs` |
| Payments | `stripe` (Checkout Sessions + webhooks) |
| Scheduling | `node-cron` |
| Email | `nodemailer` |
| Security | `helmet`, `express-rate-limit`, `cors` |
| Configuration | `dotenv` |

Dependencies installed (`package.json`):

```
express, mongodb, cors, dotenv, jsonwebtoken, bcryptjs, stripe,
node-cron, nodemailer, helmet, express-rate-limit
```

No ORM is used — queries are written directly with the MongoDB driver for transparent aggregation
pipelines (analytics) and precise index control.

---

## Project structure

```
Equipment Rental Platform-server/
├── index.js            # Entire Express application (API, middleware, cron, seeder)
├── package.json
├── package-lock.json
├── .env                # Local secrets (git-ignored)
├── .env.example        # Documented environment template
├── .gitignore
├── render.yaml         # Optional Render blueprint
└── README.md
```

The complete backend intentionally lives in `index.js` as required by the project brief.

---

## Local setup

### 1. Prerequisites

- Node.js **20 or newer**
- A MongoDB Atlas cluster (or local MongoDB with a `MONGODB_URI`)
- Optional: Stripe test keys, SMTP credentials

### 2. Install

```bash
git clone <your-server-repository-url>
cd "Equipment Rental Platform-server"
npm install
```

### 3. Configure environment

```bash
cp .env.example .env
```

Edit `.env` and set at minimum:

```env
DB_USER=your_atlas_user
DB_PASSWORD=your_atlas_password
DB_NAME=equipment_rental_platform
JWT_SECRET=a_long_random_string
CLIENT_URL=http://localhost:3000
CLIENT_URLS=http://localhost:3000
```

Generate a strong JWT secret:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
```

### 4. Seed demo data (optional but recommended)

```bash
npm run seed
```

This refreshes only documents marked as seeded demo content; it never deletes real user data.

### 5. Run

```bash
npm run dev     # node --watch
# or
npm start
```

The API runs at `http://localhost:5000`. Verify it with:

```bash
curl http://localhost:5000/api/health
```

---

## Environment variables

| Variable | Required | Description |
| --- | --- | --- |
| `NODE_ENV` | No | `development` or `production` |
| `PORT` | No | HTTP port (default `5000`) |
| `CLIENT_URLS` | **Yes** | Comma-separated allowed origins for CORS |
| `CLIENT_URL` | **Yes** | Public client URL used for Stripe redirects |
| `PAYMENT_SUCCESS_PATH` | No | Client success route (default `/payment/success`) |
| `PAYMENT_CANCEL_PATH` | No | Client cancel route (default `/payment/cancel`) |
| `MONGODB_URI` | No | Full connection string; overrides `DB_USER`/`DB_PASSWORD` |
| `DB_USER` | **Yes*** | MongoDB username (`*` if not using `MONGODB_URI`) |
| `DB_PASSWORD` | **Yes*** | MongoDB password (`*` if not using `MONGODB_URI`) |
| `DB_NAME` | No | Database name (default `equipment_rental_platform`) |
| `JWT_SECRET` | **Yes** | Secret used to sign access tokens |
| `JWT_EXPIRES_IN` | No | Token lifetime (default `7d`) |
| `GOOGLE_CLIENT_ID` | No | Enables Google ID-token audience verification |
| `ADMIN_NAME` | No | Seeded admin display name |
| `ADMIN_EMAIL` | No | Seeded admin login email |
| `ADMIN_PASSWORD` | No | Seeded admin password (uppercase + lowercase + 6+) |
| `STRIPE_SECRET_KEY` | No | Enables real Stripe Checkout; otherwise demo mode |
| `STRIPE_WEBHOOK_SECRET` | No | Required to verify Stripe webhook signatures |
| `STRIPE_CURRENCY` | No | ISO currency (default `usd`) |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_SECURE` | No | SMTP server for notifications |
| `SMTP_USER` / `SMTP_PASS` | No | SMTP credentials |
| `EMAIL_FROM` | No | From address for notifications |
| `SEED_DEMO_DATA` | No | `true` seeds/refreshes demo content at boot |
| `CRON_SCHEDULE` | No | Cron expression (default `5 0 * * *`) |
| `CRON_TIMEZONE` | No | Cron timezone (default `UTC`) |
| `DNS_SERVERS` | No | Custom DNS servers, useful when local SRV lookups fail |

**Secrets are never committed.** `.env` is listed in `.gitignore`; only `.env.example` is tracked.

---

## API reference

Base URL (local): `http://localhost:5000`

All responses follow this shape:

```json
{ "success": true, "message": "...", "data": {} }
```

Lists add a `pagination` object:

```json
{
  "success": true,
  "message": "...",
  "data": [],
  "pagination": { "page": 1, "limit": 9, "total": 12, "totalPages": 2, "hasNextPage": true, "hasPrevPage": false }
}
```

Authenticated routes require:

```http
Authorization: Bearer <jwt-token>
```

### Authentication

| Method | Endpoint | Access | Description |
| --- | --- | --- | --- |
| POST | `/api/auth/register` | Public | Register with `name`, `email`, `photoURL`, `password` |
| POST | `/api/auth/login` | Public | Login with `email`, `password` |
| POST | `/api/auth/google` | Public | Google login with `idToken` (preferred) or `email`/`name`/`photoURL` |
| GET | `/api/auth/me` | Authenticated | Rehydrate the session on page reload |

<details>
<summary><strong>Register request / response</strong></summary>

```http
POST /api/auth/register
Content-Type: application/json

{
  "name": "Jane Doe",
  "email": "jane@example.com",
  "password": "Secret123",
  "photoURL": "https://example.com/avatar.jpg"
}
```

```json
{
  "success": true,
  "message": "Registration successful. Welcome aboard!",
  "token": "eyJhbGciOi...",
  "user": {
    "_id": "665f...",
    "name": "Jane Doe",
    "email": "jane@example.com",
    "role": "customer",
    "photoURL": "https://example.com/avatar.jpg"
  },
  "data": { "token": "eyJhbGciOi...", "user": { "...": "..." } }
}
```

Password errors return HTTP 400 with a descriptive message such as
`Password must contain at least one uppercase letter, one lowercase letter and be at least 6 characters long.`

</details>

### Users & profile

| Method | Endpoint | Access | Description |
| --- | --- | --- | --- |
| GET | `/api/users/profile` | Authenticated | Own profile + favorite/booking counters |
| PATCH | `/api/users/profile` | Authenticated | Update `name`, `photoURL`, `phone`, `address`, `currentPassword`, `newPassword` |
| GET | `/api/users` | Admin | List users (`search`, `role`, `status`, `page`, `limit`) |
| PATCH | `/api/users/:id/role` | Admin | Change role to `customer`, `owner` or `admin` |
| PATCH | `/api/users/:id/status` | Admin | `active` or `blocked` |
| DELETE | `/api/users/:id` | Admin | Delete a user and their favorites |

### Equipment

| Method | Endpoint | Access | Description |
| --- | --- | --- | --- |
| GET | `/api/equipment` | Public | Approved catalogue with search/filter/sort/pagination |
| GET | `/api/equipment/featured?limit=6` | Public | Featured approved equipment |
| GET | `/api/equipment/categories` | Public | Six categories with live counts (`/api/categories` alias) |
| GET | `/api/equipment/:id` | Public* | Details + related equipment (`*` pending items need owner/admin token) |
| POST | `/api/equipment` | Owner | Create a listing (status `pending`) |
| GET | `/api/equipment/owner/my` | Owner | Own listings + status stats |
| PATCH | `/api/equipment/:id` | Owner / Admin | Update listing fields |
| DELETE | `/api/equipment/:id` | Owner / Admin | Delete (blocked while paid rentals are active) |
| PATCH | `/api/equipment/:id/status` | Admin | Approve / reject / reset to pending |
| GET | `/api/equipment/admin/all` | Admin | All listings and status totals |

**Query parameters for `GET /api/equipment`**

| Param | Example | Description |
| --- | --- | --- |
| `search` | `excavator` | Matches name, location, category, brand and description |
| `category` | `Construction Equipment` | Exact category filter |
| `rentalType` | `daily` / `weekly` / `monthly` | Rental pricing model |
| `minPrice` / `maxPrice` | `50` / `500` | Rental price range |
| `available` | `true` | Only items with stock |
| `sort` | `price_asc`, `price_desc`, `newest`, `oldest`, `name_asc`, `name_desc`, `rating` | Sorting (hyphenated aliases such as `price-asc` are accepted) |
| `page` / `limit` | `1` / `9` | Pagination (limit capped at 100) |

**Create equipment body**

```json
{
  "name": "CAT 320 Hydraulic Excavator",
  "description": "20-ton excavator for trenching and site preparation.",
  "category": "Construction Equipment",
  "location": "Austin, TX",
  "rentalPrice": 350,
  "rentalType": "daily",
  "availableQuantity": 3,
  "condition": "Excellent",
  "brand": "Caterpillar",
  "model": "320",
  "image": "https://images.unsplash.com/photo-...",
  "terms": "Renter returns the equipment in the same condition."
}
```

### Favorites (customer)

| Method | Endpoint | Description |
| --- | --- | --- |
| GET | `/api/favorites` | Saved equipment with full details |
| POST | `/api/favorites` | Add `{ "equipmentId": "..." }` |
| DELETE | `/api/favorites/:equipmentId` | Remove from favorites |
| GET | `/api/favorites/check/:equipmentId` | `{ "isFavorite": true }` |

### Bookings

| Method | Endpoint | Access | Description |
| --- | --- | --- | --- |
| POST | `/api/bookings` | Customer | Create a rental request (payment pending) |
| GET | `/api/bookings/my` | Customer | Own rentals (`status`, `search`, `page`, `limit`) |
| GET | `/api/bookings/owner` | Owner | Rentals for own equipment + customer details |
| GET | `/api/bookings` | Admin | All rentals with filters |
| GET | `/api/bookings/:id` | Participant / Admin | Single booking |
| PATCH | `/api/bookings/:id/status` | Owner / Admin | `pending`, `confirmed`, `ongoing`, `completed`, `cancelled` |

**Create booking body**

```json
{
  "equipmentId": "665f...",
  "startDate": "2026-12-10",
  "endDate": "2026-12-12",
  "quantity": 2,
  "contactNumber": "+1 555 0134",
  "deliveryAddress": "44 Congress Ave, Austin, TX",
  "notes": "Please deliver before 8am."
}
```

The server:

1. Validates dates, quantity, contact number and address.
2. Rejects bookings for unapproved equipment or the owner's own equipment.
3. Subtracts quantities already reserved by **paid overlapping bookings** from `availableQuantity`.
4. Calculates `subtotal = rentalPrice × units × quantity`, where units are days, 7-day blocks or
   30-day blocks depending on `rentalType`, then adds the platform service fee
   (`serviceFee = subtotal × 6%`) and stores `totalAmount = subtotal + serviceFee`.
5. Stores `paymentStatus: "pending"` and `bookingStatus: "pending"`.

### Payments (Stripe)

| Method | Endpoint | Access | Description |
| --- | --- | --- | --- |
| POST | `/api/payments/create-checkout-session` | Customer | Create Stripe Checkout for `{ "bookingId": "..." }` |
| GET | `/api/payments/verify?session_id=...` | Customer | Confirm payment after redirect |
| POST | `/api/payments/webhook` | Stripe | Signature-verified webhook |
| GET | `/api/payments/my` | Customer | Own transactions + totals |
| GET | `/api/payments/owner` | Owner | Transactions for own equipment + earnings |
| GET | `/api/payments` | Admin | All transactions + revenue |

**Checkout response**

```json
{
  "success": true,
  "data": {
    "url": "https://checkout.stripe.com/c/pay/cs_test_...",
    "sessionId": "cs_test_...",
    "amount": 1950,
    "currency": "USD",
    "demo": false
  }
}
```

On success the API redirects the browser to
`{CLIENT_URL}{PAYMENT_SUCCESS_PATH}?session_id={CHECKOUT_SESSION_ID}&booking_id=...`.
The success page should call `GET /api/payments/verify?session_id=...` with the customer token.
The webhook performs the same idempotent finalization if the browser never returns.

> **Demo mode:** if `STRIPE_SECRET_KEY` is empty, the API returns a demo success URL instead of a
> Stripe URL, and verification marks the booking paid. Configure Stripe keys for the real gateway.

### Analytics

| Method | Endpoint | Access | Description |
| --- | --- | --- | --- |
| GET | `/api/analytics/admin` | Admin | Platform totals, roles, statuses, monthly series, top equipment |
| GET | `/api/analytics/owner` | Owner | Listings, rentals, earnings, monthly series, top equipment |

<details>
<summary><strong>Admin analytics response (abridged)</strong></summary>

```json
{
  "success": true,
  "data": {
    "overview": {
      "totalUsers": 3,
      "newUsersThisMonth": 3,
      "totalEquipment": 12,
      "totalBookings": 4,
      "pendingApprovals": 0,
      "completedRentals": 2,
      "totalRevenue": 4530,
      "activeRentals": 1
    },
    "users": { "total": 3, "byRole": { "customer": 1, "owner": 1, "admin": 1 } },
    "equipment": { "total": 12, "byStatus": { "pending": 0, "approved": 12, "rejected": 0 } },
    "bookings": { "total": 4, "byStatus": { "pending": 1, "confirmed": 1, "ongoing": 0, "completed": 2, "cancelled": 0 } },
    "monthly": [{ "month": "2026-07", "label": "Jul", "bookings": 0, "revenue": 0, "users": 0 }],
    "categories": [{ "category": "Construction Equipment", "total": 3, "approved": 3 }],
    "topEquipment": [{ "equipmentId": "...", "name": "...", "rentals": 2, "revenue": 2430 }],
    "recentBookings": []
  }
}
```

`monthly` always contains **6 zero-filled points** (the last six months), ready for Recharts/Chart.js.
Owner analytics returns both `monthly` and `monthlyEarnings`.

</details>

### Reviews

| Method | Endpoint | Access | Description |
| --- | --- | --- | --- |
| GET | `/api/reviews` | Public | Latest reviews (`page`, `limit`) |
| POST | `/api/reviews` | Customer | Create `{ rating, comment }` after a completed rental |
| DELETE | `/api/reviews/:id` | Admin | Moderate/delete a review |

### Health

| Method | Endpoint | Description |
| --- | --- | --- |
| GET | `/` | API banner |
| GET | `/api/health` | Database ping, uptime, Stripe mode |

---

## Client integration guide

### 1. Persist the session

After login/register, store the returned `token` (for example in `localStorage` or an HTTP-only cookie
set by your Next.js route handler). On every protected request send:

```http
Authorization: Bearer <token>
```

### 2. Prevent login redirects on reload

On app start (or in a layout/provider), call `GET /api/auth/me` with the stored token. If it returns
200, hydrate the user and render the private route. Only redirect to `/login` on 401. This is exactly
why `/api/auth/me` exists.

### 3. Protect routes by role

- Customer dashboard → `customer`
- Owner dashboard → `owner`
- Admin dashboard → `admin`

The API enforces the same rules, so hiding the UI is not the only protection.

### 4. Payment flow (Stripe)

1. Customer submits the booking modal → `POST /api/bookings`.
2. Client calls `POST /api/payments/create-checkout-session` with the new `bookingId`.
3. Redirect the browser to the returned `url`.
4. On `/payment/success`, read `session_id` and call
   `GET /api/payments/verify?session_id=...` with the customer token.
5. Show a success state, then link to **My Rentals**. The booking is now
   `paymentStatus: "paid"` and `bookingStatus: "confirmed"`.
6. The Stripe webhook also finalizes the booking, so a closed browser cannot lose a payment.

### 5. Google login

- Preferred: send the Google **ID token** as `{ "idToken": "..." }` so the server verifies it with
  Google and checks the audience against `GOOGLE_CLIENT_ID`.
- If your client already authenticates with a social provider, send
  `{ "email", "name", "photoURL" }`; new accounts are created with the `customer` role.

---

## Security implementation

- **Environment variables:** database credentials, JWT secret, Stripe keys, SMTP credentials and admin
  credentials are read from `process.env`; `.env` is git-ignored.
- **Passwords:** hashed with bcrypt (10 rounds) and never returned by any endpoint.
- **JWT:** signed with `JWT_SECRET`, sent as a Bearer token, verified on every protected request.
- **RBAC:** `verifyToken`, `verifyRenter`, `verifyOwner`, `verifyAdmin` middlewares. Roles are loaded
  from the database on each request, so demotions/blocks take effect immediately.
- **Ownership checks:** owners can only update/delete their own equipment and manage their own rentals.
- **Server-side pricing:** booking totals are recalculated from the database; client amounts are ignored.
- **Availability:** paid overlapping bookings are subtracted before accepting a reservation.
- **Input validation:** password policy, email format, enums, quantities, dates, URLs and lengths.
- **Safe search:** user input is escaped before building regex queries.
- **Stripe:** raw-body signature verification; idempotent payment finalization.
- **Hardening:** Helmet, CORS allowlist, auth rate limiting, 2 MB body limit, JSON 404/error handlers,
  no stack traces in responses.
- **Blocked accounts:** login and token verification both reject blocked users.

---

## Deployment guide

### Render (recommended)

1. Push this repository to GitHub.
2. In Render, create a **Web Service** from the repository.
3. Settings:
   - **Runtime:** Node
   - **Build command:** `npm install`
   - **Start command:** `npm start`
   - **Health check path:** `/api/health`
4. Add environment variables:
   - `NODE_ENV=production`
   - `PORT=10000` (Render sets this automatically; the server reads `process.env.PORT`)
   - `MONGODB_URI` or `DB_USER` + `DB_PASSWORD` + `DB_NAME`
   - `JWT_SECRET`
   - `CLIENT_URLS` and `CLIENT_URL` (your deployed client URL)
   - `ADMIN_EMAIL`, `ADMIN_PASSWORD`
   - `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`
   - `SEED_DEMO_DATA=true` (first deploy/demo)
5. Deploy and open `/api/health` to confirm `"status": "healthy"`.

A ready-to-use `render.yaml` is included. Replace the placeholder URLs/secrets before deploying.

### MongoDB Atlas

- Create a database user with read/write access.
- Allow Render's IPs (or `0.0.0.0/0` for the assignment/demo).
- Copy the connection string into `MONGODB_URI`, or use `DB_USER`/`DB_PASSWORD`.
- The server creates all required indexes automatically on startup.

### Stripe

1. Add `STRIPE_SECRET_KEY` (test or live).
2. Create a webhook endpoint pointing to `https://<server-domain>/api/payments/webhook`.
3. Subscribe to:
   - `checkout.session.completed`
   - `checkout.session.async_payment_succeeded`
   - `checkout.session.async_payment_failed`
4. Copy the signing secret into `STRIPE_WEBHOOK_SECRET`.
5. Set `CLIENT_URL` to the deployed client so success/cancel redirects work.

### CORS

Set `CLIENT_URLS` to a comma-separated list of every deployed frontend origin, for example:

```env
CLIENT_URLS=https://equipment-rental-platform.vercel.app,https://www.your-domain.com
```

`localhost` (any port), `*.vercel.app`, `*.onrender.com` and `*.netlify.app` are also allowed to make
preview deployments painless. No CORS errors occur when the origin is listed.

### Reloads and private routes

Because authentication is token-based, a full page reload does not lose the session as long as the
client persists the token. Call `/api/auth/me` during hydration and only redirect to login on 401.
All API routes return JSON (including 404s), so client-side routing never receives an HTML error page.

---

## Scheduled jobs & email notifications

- **Cron schedule:** `CRON_SCHEDULE` (default daily at `00:05` in `CRON_TIMEZONE`).
- Paid bookings whose end date has passed → `completed`; the equipment `totalRentals` counter is
  incremented and completion emails are sent.
- Unpaid bookings whose end date has passed → `cancelled` with a reason.
- The job also runs once at startup, so the demo data is always consistent.
- Emails are sent only when `SMTP_HOST` and `SMTP_USER` are configured; otherwise notifications are
  skipped silently (the API keeps working).

---

## Assignment requirement coverage

| Requirement | Implementation |
| --- | --- |
| Email/password registration + validation | `POST /api/auth/register` with uppercase/lowercase/6+ rule |
| JWT authentication | `jsonwebtoken`, Bearer tokens, `/api/auth/me` |
| Google login, default customer role | `POST /api/auth/google` |
| RBAC with middleware | `verifyToken`, `verifyRenter`, `verifyOwner`, `verifyAdmin` |
| Approved equipment on home page | `/api/equipment/featured?limit=6` |
| Server-side search/filter/sort (Challenge 1) | `GET /api/equipment` with MongoDB filters |
| JWT verification & role middleware (Challenge 2) | Middlewares + database-resolved roles |
| Admin/owner analytics (Challenge 3) | `/api/analytics/admin`, `/api/analytics/owner` |
| Equipment details, owner info, terms | `GET /api/equipment/:id` |
| Favorites | `/api/favorites` CRUD |
| Booking modal fields + total calculation | `POST /api/bookings` |
| Availability check | Overlapping paid booking aggregation |
| Stripe payment + payment record | Checkout session, verify, webhook, `payments` collection |
| Customer dashboard data | `/api/bookings/my`, `/api/favorites`, `/api/users/profile` |
| Owner dashboard data | `/api/equipment/owner/my`, `/api/bookings/owner`, `/api/analytics/owner` |
| Admin users/equipment/rentals | `/api/users`, `/api/equipment/admin/all`, `/api/bookings`, `/api/payments` |
| Pagination (optional) | Equipment, users, bookings, payments, reviews |
| Cron booking status update (optional) | `node-cron` completion job |
| Email notifications (optional) | `nodemailer` on payment and completion |
| Env-secured MongoDB credentials | `DB_USER`/`DB_PASSWORD`/`MONGODB_URI` from `.env` |
| Loading/error pages | Client-side requirement; API always returns JSON errors |

---

## Troubleshooting

**CORS error in the browser**
Add the exact client origin to `CLIENT_URLS` and restart the server. Origins must include the scheme
and no trailing slash.

**404 on API calls**
Confirm the base URL ends with the API domain and that routes start with `/api`. The server returns a
JSON 404 with the attempted method and path, which helps spot typos.

**MongoDB `querySrv ECONNREFUSED` locally**
Some local DNS resolvers refuse SRV lookups. Set `DNS_SERVERS=8.8.8.8,1.1.1.1` or use a full
`mongodb://` seed-list connection string in `MONGODB_URI`. On Render/Railway the default resolver
usually works, so leave `DNS_SERVERS` empty there.

**Render 504 / cold starts**
Free instances sleep. Upgrade the instance or ping `/api/health` periodically. The server itself has
no long-running startup work beyond seeding and one cron pass.

**Stripe redirects to the wrong page**
Set `CLIENT_URL` to the deployed client and make sure the client has the `PAYMENT_SUCCESS_PATH` route.
Both `session_id` and `booking_id` are appended automatically.

**Admin login fails**
The admin account is refreshed from `ADMIN_EMAIL`/`ADMIN_PASSWORD` at every boot. Change the environment
variables and redeploy/restart.

---

## License

ISC — built for the Equipment Rental Platform assignment.
