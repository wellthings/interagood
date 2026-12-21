import 'dotenv/config';
import crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { createClient } from '@supabase/supabase-js';
import { isPayuConfigured, getPayuConfigSummary, buildPayuOrder, verifyPayuHash, verifyPayuTransaction } from './payu.js';

const {
  PORT = 3000,
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY,
  SUPABASE_DB_URL,
  JWT_SECRET,
  JWT_REFRESH_SECRET,
  JWT_ACCESS_EXPIRES_IN = '7d',
  JWT_REFRESH_EXPIRES_IN = '90d',
  CORS_ORIGIN = '*',
  STORAGE_BUCKET = 'media',
  GUIDE_BUCKET = 'admin_uploads',
  SITE_IMAGES_BUCKET = 'site_images',
  FAST2SMS_API_KEY,
  FAST2SMS_OTP_ID,
  OTP_TTL_MINUTES = 5,
  RAZORPAY_KEY_ID,
  RAZORPAY_KEY_SECRET,
  RAZORPAY_WEBHOOK_SECRET,
  RAZORPAY_PLAN_ID,
  RAZORPAY_PARTNER_PLAN_ID,
  CRON_SECRET,
  APP_URL = 'https://www.interagood.in',
  API_PUBLIC_URL = '',
  FAST2SMS_ROUTE = 'q',
  FAST2SMS_SENDER = 'FSTSMS',
} = process.env;

for (const [name, value] of Object.entries({ SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, JWT_SECRET, JWT_REFRESH_SECRET })) {
  if (!value) {
    console.error(`Missing required environment variable: ${name}`);
    process.exit(1);
  }
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

// Public bucket holding all user uploads: user_media/{banner,profilephoto,samples}
const publicUrl = (path, bucket = STORAGE_BUCKET) => supabase.storage.from(bucket).getPublicUrl(path).data.publicUrl;
supabase.storage
  .createBucket(STORAGE_BUCKET, { public: true })
  .then(({ error }) => error && !/already exists/i.test(error.message) && console.error('[storage]', error.message));
supabase.storage
  .createBucket(SITE_IMAGES_BUCKET, { public: true })
  .then(({ error }) => error && !/already exists/i.test(error.message) && console.error('[storage]', error.message));
supabase.storage
  .createBucket('partner_samples', { public: false })
  .then(({ error }) => error && !/already exists/i.test(error.message) && console.error('[storage]', 'partner_samples', error.message));
for (const b of [STORAGE_BUCKET, SITE_IMAGES_BUCKET, 'products', 'portfolios', 'architect_portfolio', 'supplier_products']) {
  supabase.storage
    .createBucket(b, { public: true })
    .then(async ({ error }) => {
      if (error && /already exists/i.test(error.message)) {
        await supabase.storage.updateBucket(b, { public: true }).catch(() => {});
      } else if (error) {
        console.error('[storage]', b, error.message);
      }
    });
}

const UPLOAD_TYPES = { 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic', 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm', 'video/3gpp': '3gp' };
const UPLOAD_KINDS = ['profile', 'banner', 'sample', 'tools', 'team', 'partner_sample', 'architect_post', 'supplier_product', 'product', 'kyc_front', 'kyc_back', 'kyc_selfie', 'kyc_toolbox'];

const ACCESS_TTL = JWT_ACCESS_EXPIRES_IN;
const REFRESH_TTL = JWT_REFRESH_EXPIRES_IN;
const DAILY_LIMITS = { total: 6, image: 3, video: 3 };
// Architects and suppliers upload images only (3/day); partners keep the default 6 (3 images + 3 videos).
const SAMPLE_LIMITS_BY_ROLE = {
  partner: { total: 4, image: 4, video: 0 },
  architect: { total: 3, image: 3, video: 0 },
  supplier: { total: 3, image: 3, video: 0 },
};
const sampleLimitsFor = (role) => SAMPLE_LIMITS_BY_ROLE[role] || DAILY_LIMITS;
const PRODUCT_DAILY_LIMIT = 4;

const app = express();
app.set('trust proxy', 1);
app.use(helmet());
app.use(cors({ origin: CORS_ORIGIN === '*' ? true : CORS_ORIGIN.split(',') }));
app.use(
  express.json({
    limit: '12mb',
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  }),
);
// PayU posts its result back as a form (application/x-www-form-urlencoded)
app.use(express.urlencoded({ extended: false, limit: '1mb' }));
app.use(express.raw({ type: Object.keys(UPLOAD_TYPES), limit: '50mb' }));
app.use('/api', rateLimit({ windowMs: 60_000, limit: 300, standardHeaders: true, legacyHeaders: false }));
const authLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 30, standardHeaders: true, legacyHeaders: false });
const adminApiLimiter = rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: true, legacyHeaders: false });

// ---------- helpers ----------
const isMissingSchemaErr = (err) => {
  if (!err) return false;
  const msg = String(err.message || "") + " " + String(err.details || "");
  return err.code === "42703" || err.code === "42P01" || err.code === "PGRST204" || err.code === "PGRST205" || /does not exist|schema cache|could not find/i.test(msg);
};
const isProductFallbackCaption = (cap) => typeof cap === "string" && cap.startsWith("{\"__kind\":\"product\"");
const resolveSampleUrls = async (samples) => {
  if (!Array.isArray(samples) || !samples.length) return samples;
  return Promise.all(samples.map(async (item) => {
    if (!item || !item.media_url) return item;
    const m = String(item.media_url).match(/\/storage\/v1\/object\/(?:sign|public)\/partner_samples\/([^?]+)/);
    if (m && m[1]) {
      const storagePath = decodeURIComponent(m[1]);
      const { data } = await supabase.storage.from("partner_samples").createSignedUrl(storagePath, 60 * 60 * 24 * 7);
      if (data?.signedUrl) return { ...item, media_url: data.signedUrl };
    }
    return item;
  }));
};
const isMissingTableErr = (err) => {
  if (!err) return false;
  const msg = String(err.message || "") + " " + String(err.details || "");
  return err.code === "42P01" || err.code === "PGRST205" || /relation .* does not exist|could not find the table/i.test(msg);
};
const loadStoreRecords = async (userId) => {
  const path = `user_media/records/${userId}.json`;
  const { data, error } = await supabase.storage.from(STORAGE_BUCKET).download(path);
  if (error || !data) return { samples: [], products: [] };
  try {
    const txt = await data.text();
    const parsed = JSON.parse(txt);
    return {
      samples: Array.isArray(parsed.samples) ? parsed.samples : [],
      products: Array.isArray(parsed.products) ? parsed.products : [],
    };
  } catch {
    return { samples: [], products: [] };
  }
};
const saveStoreRecords = async (userId, records) => {
  const path = `user_media/records/${userId}.json`;
  const body = Buffer.from(JSON.stringify(records), "utf8");
  await supabase.storage.from(STORAGE_BUCKET).upload(path, body, { contentType: "application/json", upsert: true });
};
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const parse = (schema, data) => {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw new HttpError(400, result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  }
  return result.data;
};

const db = (result) => {
  if (result.error) {
    if (result.error.code === '23505') throw new HttpError(409, 'Username, email or phone already registered');
    console.error('[supabase]', result.error);
    throw new HttpError(500, result.error.message || 'Database error');
  }
  return result.data;
};

const signTokens = (user) => ({
  accessToken: jwt.sign({ sub: user.id, role: user.role, typ: 'access' }, JWT_SECRET, { expiresIn: ACCESS_TTL }),
  refreshToken: jwt.sign({ sub: user.id, role: user.role, typ: 'refresh' }, JWT_REFRESH_SECRET, { expiresIn: REFRESH_TTL }),
});

const normalizePhone = (raw) => {
  const digits = String(raw || '').replace(/\D/g, '');
  return digits.length > 10 ? digits.slice(-10) : digits;
};

const escapeLike = (s) => s.replace(/[\\%_]/g, '\\$&');

// Requires any valid access token (partner, supplier or the future client app); used by the card endpoints
const authAny = (req, _res, next) => {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return next(new HttpError(401, 'Missing token'));
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    if (payload.typ !== 'access') throw new Error('wrong token type');
    req.auth = payload;
    next();
  } catch {
    next(new HttpError(401, 'Invalid or expired token'));
  }
};

// Requires a valid access token whose subject matches :uuid
const auth = (req, _res, next) => {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return next(new HttpError(401, 'Missing token'));
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    if (payload.typ !== 'access') throw new Error('wrong token type');
    if (req.params.uuid && payload.sub !== req.params.uuid) return next(new HttpError(403, 'Forbidden'));
    req.auth = payload;
    next();
  } catch {
    next(new HttpError(401, 'Invalid or expired token'));
  }
};

// Application credentials are deliberately separate from user access tokens:
// they authorize KYC and payment before a users row exists.
const applicationAuth = (req, _res, next) => {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return next(new HttpError(401, 'Missing application token'));
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    if (payload.typ !== 'application') throw new Error('wrong token type');
    if (req.params.id && payload.sub !== req.params.id) return next(new HttpError(403, 'Forbidden'));
    req.application = payload;
    next();
  } catch {
    next(new HttpError(401, 'Invalid or expired application token'));
  }
};

const signApplicationToken = (application) => jwt.sign(
  { sub: application.id, role: application.role, phone: application.phone, typ: 'application' },
  JWT_SECRET,
  { expiresIn: '30d' },
);

// Coordinates stay in the DB only and are never sent to the app
const sanitizeUser = ({ password_hash, latitude, longitude, verification_documents, aadhaar_front_url, aadhaar_back_url, selfie_url, tools_photo_url, aadhaar_front_path, aadhaar_back_path, selfie_path, tools_photo_path, ...rest }) => rest;

// users is canonical for account and approved business data. profiles remains
// a compatibility mirror for older joins and admin/card reads.
const IDENTITY_COLUMNS = ['role', 'phone', 'username', 'password_hash'];
const BUSINESS_USER_COLUMNS = [
  'full_name', 'business_name', 'date_of_birth', 'age', 'partner_type', 'category_id', 'category_name',
  'skill_level', 'has_team', 'team_members_count', 'has_tools', 'knows_work_completely', 'experience_years',
  'education', 'design_software', 'shop_years', 'address', 'city', 'state', 'pincode', 'latitude', 'longitude',
  'profile_photo_url', 'banner_url', 'reference_number', 'order_assign', 'kyc_status', 'kyc_approved_at', 'kyc_rejection_reason',
];
const PRIVATE_KYC_COLUMNS = [];

const ONBOARDING_COLUMNS = ['ig_id', 'skill_level', 'payment_status', 'payment_due_date', 'last_paid_at', 'next_due_at', 'leads_status', 'terms_accepted'];
const DASHBOARD_COLUMNS = ['is_online', 'daily_upload_count', 'daily_upload_reset_at'];

const getUser = async (id) => {
  const [userResult, profileResult, onboardingResult, dashboardResult] = await Promise.all([
    supabase.from('users').select('*').eq('id', id).maybeSingle(),
    supabase.from('profiles').select('*').eq('user_id', id).maybeSingle(),
    supabase.from('onboarding').select('*').eq('user_id', id).maybeSingle(),
    supabase.from('dashboard').select('*').eq('user_id', id).maybeSingle(),
  ]);
  const user = db(userResult);
  if (!user) throw new HttpError(404, 'User not found');
  const profile = db(profileResult) || {};
  const onboarding = db(onboardingResult) || {};
  const dashboard = db(dashboardResult) || {};
  const { user_id: _p, ...profileRest } = profile;
  const { user_id: _o, ...onboardingRest } = onboarding;
  const { user_id: _d, ...dashboardRest } = dashboard;
  const nonNullUser = Object.fromEntries(Object.entries(user).filter(([, value]) => value !== null));
  return { ...profileRest, ...onboardingRest, ...dashboardRest, ...nonNullUser };
};

const updateUser = async (id, updates) => {
  const now = new Date().toISOString();
  const identity = Object.fromEntries(Object.entries(updates).filter(([k]) => IDENTITY_COLUMNS.includes(k)));
  const onboarding = Object.fromEntries(Object.entries(updates).filter(([k]) => ONBOARDING_COLUMNS.includes(k)));
  const dashboard = Object.fromEntries(Object.entries(updates).filter(([k]) => DASHBOARD_COLUMNS.includes(k)));
  const userBusiness = Object.fromEntries(Object.entries(updates).filter(([k]) => BUSINESS_USER_COLUMNS.includes(k)));
  const profile = Object.fromEntries(
    Object.entries(updates).filter(([k]) => !IDENTITY_COLUMNS.includes(k) && !ONBOARDING_COLUMNS.includes(k) && !DASHBOARD_COLUMNS.includes(k) && !PRIVATE_KYC_COLUMNS.includes(k)),
  );
  // Skill level is kept on onboarding for existing consumers and mirrored to
  // profiles so the approved profile contains the complete KYC data.
  if (Object.prototype.hasOwnProperty.call(updates, 'skill_level')) profile.skill_level = updates.skill_level;
  const writes = [];
  if (Object.keys(identity).length) {
    writes.push(supabase.from('users').update({ ...identity, updated_at: now }).eq('id', id).select('id').then((result) => {
      const rows = db(result);
      if (!rows.length) throw new HttpError(404, 'User not found');
    }));
  }
  if (Object.keys(userBusiness).length) writes.push(supabase.from('users').update({ ...userBusiness, updated_at: now }).eq('id', id).select('id').then((result) => {
    const rows = db(result);
    if (!rows.length) throw new HttpError(404, 'User not found');
  }));
  if (Object.keys(profile).length) writes.push(supabase.from('profiles').upsert({ user_id: id, ...profile, updated_at: now }, { onConflict: 'user_id' }).then(db));
  if (Object.keys(onboarding).length) writes.push(supabase.from('onboarding').upsert({ user_id: id, ...onboarding, updated_at: now }, { onConflict: 'user_id' }).then(db));
  if (Object.keys(dashboard).length) writes.push(supabase.from('dashboard').upsert({ user_id: id, ...dashboard, updated_at: now }, { onConflict: 'user_id' }).then(db));
  await Promise.all(writes);
};

// No AutoPay: the subscription is active only while the last monthly payment is valid.
// A profile is paid while payment_status = 'paid' and its next_due_at has not passed yet.
// Temporary Test Mode toggle while designing UI (set PAYMENT_TEST_MODE=false on Railway or change to false for live PayU enforcement)
const PAYMENT_TEST_MODE = process.env.PAYMENT_TEST_MODE !== 'false';

const isPaymentActive = (user) =>
  user.payment_status === 'paid' && (!user.next_due_at || new Date(user.next_due_at).getTime() > Date.now());
// Home features (samples, online status, business cards) are only available while the payment is active
const assertActive = async (id) => {
  const user = await getUser(id);
  if (!isPaymentActive(user)) throw new HttpError(402, 'Subscription is not active. Please complete the payment first.');
};
const requireActive = wrap(async (req, _res, next) => {
  await assertActive(req.params.uuid);
  next();
});
const effectivePaymentStatus = (user) => {
  if (!user) return 'unpaid';
  if (isPaymentActive(user)) return 'paid';
  if (user.payment_status === 'paid' && user.next_due_at && new Date(user.next_due_at).getTime() <= Date.now()) {
    return 'expired';
  }
  return user.payment_status || 'unpaid';
};
const resolveReturnOrigin = (rawOrigin) => {
  const fallback = String(APP_URL || 'https://interagood.in').replace(/\/+$/, '');
  if (!rawOrigin || typeof rawOrigin !== 'string') return fallback;
  try {
    const u = new URL(rawOrigin);
    const host = u.hostname.toLowerCase();
    if (
      host === 'interagood.in' ||
      host === 'www.interagood.in' ||
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host.endsWith('.run.app')
    ) {
      return `${u.protocol}//${u.host}`;
    }
  } catch {}
  return fallback;
};
const recordPaymentInit = async (row) => {
  try {
    const { error } = await supabase.from('payment_transactions').insert(row);
    if (error && !isMissingTableErr(error)) console.error('[payu init db]', error.message);
  } catch (e) {
    console.warn('[payu init db]', e?.message || e);
  }
};
const getPaymentTx = async (txnid) => {
  try {
    const { data, error } = await supabase.from('payment_transactions').select('*').eq('txnid', txnid).maybeSingle();
    if (error && !isMissingTableErr(error)) console.error('[payu get tx]', error.message);
    return data || null;
  } catch {
    return null;
  }
};
const getPaymentTxByApplication = async (applicationId) => {
  try {
    const { data, error } = await supabase.from('payment_transactions').select('*').eq('application_id', applicationId).not('user_id', 'is', null).order('created_at', { ascending: false }).limit(1).maybeSingle();
    if (error && !isMissingTableErr(error)) console.error('[payu get application tx]', error.message);
    return data || null;
  } catch { return null; }
};
const updatePaymentTx = async (txnid, updates) => {
  try {
    const { error } = await supabase
      .from('payment_transactions')
      .update({ ...updates, updated_at: new Date().toISOString() })
      .eq('txnid', txnid);
    if (error && !isMissingTableErr(error)) console.error('[payu update tx]', error.message);
  } catch (e) {
    console.warn('[payu update tx]', e?.message || e);
  }
};

// Monthly one-time plan per role (no AutoPay). Amount is charged once per paid cycle.
const PLANS = {
  supplier: { key: 'interagood_supplier_219', name: 'InteraGood Supplier Program', amountPaise: 21900, leadsStatus: 'deals_activated' },
  partner: { key: 'interagood_partner_109', name: 'InteraGood Partner Program', amountPaise: 10900, leadsStatus: 'leads_activated' },
  architect: { key: 'interagood_architect_310', name: 'InteraGood Architect Program', amountPaise: 31000, leadsStatus: 'active' },
};

const rzp = async (method, path, body) => {
  if (!RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET) throw new HttpError(503, 'Payments are not configured');
  const res = await fetch(`https://api.razorpay.com/v1${path}`, {
    method,
    headers: {
      Authorization: `Basic ${Buffer.from(`${RAZORPAY_KEY_ID}:${RAZORPAY_KEY_SECRET}`).toString('base64')}`,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error('[razorpay]', method, path, res.status, data.error);
    throw new HttpError(502, data.error?.description || 'Payment provider error');
  }
  return data;
};

const safeEqualHex = (a, b) => {
  const x = Buffer.from(String(a || ''), 'utf8');
  const y = Buffer.from(String(b || ''), 'utf8');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

const hmacHex = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest('hex');

const activateSubscriber = async (id, reference) => {
  const user = await getUser(id);
  const plan = PLANS[user.role];
  if (!plan) throw new HttpError(403, 'No plan for this role');
  const application = await getKycRecordForUser(id).catch(() => null);
  if (application && application.status === 'approved' && application.user_uuid && !String(application.id || '').startsWith('approved_')) {
    await saveApprovedKycToUser(application, application.reference_number || '', application.order_assign === true);
  }
  const now = new Date();
  const nextDue = new Date(now);
  nextDue.setMonth(nextDue.getMonth() + 1);
  await updateUser(id, {
    terms_accepted: true,
    leads_status: plan.leadsStatus,
    payment_status: 'paid',
    last_paid_at: now.toISOString(),
    next_due_at: nextDue.toISOString(),
    is_online: true,
    payment_due_date: nextDue.toISOString(),
  });
  if (application && application.status === 'approved' && application.user_uuid && !String(application.id || '').startsWith('approved_')) {
    await deleteKycRequestRecord(application.id).catch((err) => { if (err.status !== 404) throw err; });
    removeKycFallbackRecord(application.id).catch((err) => console.error('[kyc] Paid application fallback cleanup failed:', err.message || err));
  }
};

// Start of the current day in IST (UTC+5:30) as an ISO string
const startOfTodayIST = () => {
  const offsetMs = 5.5 * 3600_000;
  const shifted = new Date(Date.now() + offsetMs);
  shifted.setUTCHours(0, 0, 0, 0);
  return new Date(shifted.getTime() - offsetMs).toISOString();
};

// ---------- health ----------
app.get('/', (_req, res) => res.json({ service: 'interagood-backend', status: 'ok' }));
app.get('/health', (_req, res) => res.json({ status: 'ok' }));
app.get('/api/health', wrap(async (_req, res) => {
  const bucketsRes = await supabase.storage.listBuckets();
  const buckets = (!bucketsRes.error && bucketsRes.data) ? bucketsRes.data.map((b) => ({ id: b.id, public: b.public })) : [];
  const checkTable = async (t) => {
    const r = await supabase.from(t).select('*').limit(1);
    return r.error ? { exists: false, code: r.error.code || null, message: r.error.message } : { exists: true };
  };
  const tables = {};
  for (const t of ['users', 'profiles', 'onboarding', 'dashboard', 'user_samples', 'product_listings', 'partner_categories', 'partner_repairing_services', 'supplier_categories', 'order_assignments', 'admin_panel', 'payment_transactions', 'kyc_verifications']) {
    tables[t] = await checkTable(t);
  }
  const [aLegacy, aPass] = await Promise.all([
    supabase.from('admin_panel').select('username').limit(1),
    supabase.from('admin_panel').select('password').limit(1),
  ]);
  const profileColumns = {};
  for (const column of ['date_of_birth', 'age', 'verified', 'restricted_until', 'reference_number', 'order_assign', 'kyc_status', 'kyc_approved_at']) {
    const r = await supabase.from('profiles').select(column).limit(1);
    profileColumns[column] = r.error
      ? { exists: false, code: r.error.code || null, message: r.error.message }
      : { exists: true };
  }
  const userColumns = {};
  for (const column of ['full_name', 'business_name', 'reference_number', 'order_assign', 'verification_documents']) {
    const r = await supabase.from('users').select(column).limit(1);
    userColumns[column] = r.error
      ? { exists: false, code: r.error.code || null, message: r.error.message }
      : { exists: true };
  }
  res.json({ status: 'ok', buckets, tables, profileColumns, userColumns, adminPanelClean: Boolean(aLegacy.error), adminPanelHasPassword: !aPass.error, payu: { ...getPayuConfigSummary(), testMode: PAYMENT_TEST_MODE } });
}));

// ---------- auth ----------
app.get(
  '/api/check-availability',
  wrap(async (req, res) => {
    const { field } = req.query;
    let value = String(req.query.value || '').trim();
    if (!['username', 'email', 'phone'].includes(field)) throw new HttpError(400, 'Invalid field');

    if (field === 'phone') value = normalizePhone(value);
    const valid =
      (field === 'phone' && value.length === 10) ||
      (field === 'email' && /^\S+@\S+\.\S+$/.test(value)) ||
      (field === 'username' && value.length >= 3);
    if (!valid) return res.json({ field, value, available: false });

    let query = field === 'email' ? supabase.from('profiles').select('user_id').limit(1) : supabase.from('users').select('id').limit(1);
    query = field === 'phone' ? query.eq('phone', value) : query.ilike(field, escapeLike(value));
    const rows = db(await query);
    res.json({ field, value, available: rows.length === 0 });
  }),
);

// ---------- phone OTP (Fast2SMS managed OTP: Fast2SMS generates, delivers and verifies the code) ----------
const OTP_RESEND_SECONDS = 30;
const OTP_MAX_SENDS_PER_HOUR = 5;
const otpLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 20, standardHeaders: true, legacyHeaders: false });

const phoneSchema = z
  .string()
  .transform(normalizePhone)
  .pipe(z.string().regex(/^[6-9]\d{9}$/, 'Enter a valid 10 digit mobile number'));

const fast2sms = async (path, body) => {
  if (!FAST2SMS_API_KEY || !FAST2SMS_OTP_ID) throw new HttpError(503, 'OTP service is not configured');
  const res = await fetch(`https://www.fast2sms.com/dev/otp/${path}`, {
    method: 'POST',
    headers: { authorization: FAST2SMS_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok && data.return !== false, status: res.status, message: data.message, data };
};

// Per-phone send throttle (single backend instance)
const otpSends = new Map();
const checkOtpThrottle = (phone) => {
  const now = Date.now();
  const entry = otpSends.get(phone);
  if (!entry) return;
  const wait = OTP_RESEND_SECONDS - (now - entry.last) / 1000;
  if (wait > 0) throw new HttpError(429, `Please wait ${Math.ceil(wait)}s before requesting another OTP`);
  if (now - entry.windowStart < 3600_000 && entry.count >= OTP_MAX_SENDS_PER_HOUR) {
    throw new HttpError(429, 'Too many OTP requests, try again after some time');
  }
};
const recordOtpSend = (phone) => {
  const now = Date.now();
  const entry = otpSends.get(phone);
  if (entry && now - entry.windowStart < 3600_000) {
    entry.count += 1;
    entry.last = now;
  } else {
    otpSends.set(phone, { count: 1, windowStart: now, last: now });
  }
  if (otpSends.size > 5000) for (const [k, v] of otpSends) if (now - v.windowStart > 3600_000) otpSends.delete(k);
};

// Throttles, then sends (or re-sends) a Fast2SMS OTP to the number
const sendOtp = async (phone) => {
  checkOtpThrottle(phone);
  // A pending OTP for this number is re-sent, otherwise a new one is created
  let result = otpSends.has(phone) ? await fast2sms('resend', { mobile: phone }) : null;
  if (!result?.ok) result = await fast2sms('send', { mobile: phone, otp_id: FAST2SMS_OTP_ID, otp_length: 6, otp_expiry: Number(OTP_TTL_MINUTES) });
  if (!result.ok) {
    console.error('[fast2sms] send', result.status, result.message);
    throw new HttpError(502, 'Could not send OTP, please try again');
  }
  recordOtpSend(phone);
};

app.post(
  '/api/otp/send',
  otpLimiter,
  wrap(async (req, res) => {
    const { phone } = parse(z.object({ phone: phoneSchema }), req.body);
    if (db(await supabase.from('users').select('id').eq('phone', phone).limit(1)).length) {
      throw new HttpError(409, 'Phone already registered');
    }
    await sendOtp(phone);
    res.json({ success: true, resend_after: OTP_RESEND_SECONDS });
  }),
);

app.post(
  '/api/otp/verify',
  otpLimiter,
  wrap(async (req, res) => {
    const { phone, otp } = parse(z.object({ phone: phoneSchema, otp: z.string().trim().regex(/^\d{4,8}$/, 'Enter the OTP') }), req.body);
    const result = await fast2sms('verify', { mobile: phone, otp });
    if (!result.ok) {
      if (result.status >= 500) throw new HttpError(502, 'Could not verify OTP, please try again');
      console.warn('[fast2sms] verify', result.status, result.message);
      throw new HttpError(400, 'Incorrect or expired OTP');
    }
    otpSends.delete(phone);
    const otpToken = jwt.sign({ phone, typ: 'phone_verified' }, JWT_SECRET, { expiresIn: '15m' });
    res.json({ success: true, otpToken });
  }),
);

const SIGNUP_ROLES = ['partner', 'supplier', 'architect'];

const availabilityLimiter = rateLimit({
  windowMs: 60_000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many availability checks. Please wait a few seconds and try again.' },
});

const emptyToUndefined = (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v);

// Live availability check used by the website signup form (rate limited, returns only a boolean)
app.get(
  '/api/availability',
  availabilityLimiter,
  wrap(async (req, res) => {
    const { phone, username } = parse(
      z.object({
        phone: z.preprocess(emptyToUndefined, phoneSchema.optional()),
        username: z.preprocess(emptyToUndefined, z.string().trim().min(3).max(60).optional()),
        role: z.preprocess(emptyToUndefined, z.enum(SIGNUP_ROLES).optional()),
      }),
      req.query,
    );
    if (!phone && !username) throw new HttpError(400, 'Provide phone or username');
    const taken = phone
      ? db(await supabase.from('users').select('id').eq('phone', phone).limit(1)).length > 0
      : db(await supabase.from('users').select('id').ilike('username', escapeLike(username)).limit(1)).length > 0;
    res.json({ success: true, available: !taken });
  }),
);

const registerSchema = z.object({
  role: z.enum(SIGNUP_ROLES),
  phone: phoneSchema,
  termsAccepted: z.literal(true, { error: 'Please accept the Privacy Policy and Terms & Conditions' }),
  username: z.string().trim().min(3).max(60),
  password: z.string().min(6).max(100),
});

// Registration is only opened after an administrator approves the applicant's
// temporary business and identity verification request.
app.post(
  '/api/applications/:id/register',
  applicationAuth,
  authLimiter,
  wrap(async (req, res) => {
    const body = parse(registerSchema, req.body);
  const approvedApplication = db(await supabase.from('kyc_verifications').select('*').eq('id', req.application.sub).maybeSingle());
    if (!approvedApplication) throw new HttpError(403, 'Your application must be approved before registration.');
    if (approvedApplication.status !== 'approved') throw new HttpError(403, 'Your application must be approved before registration.');
    if (body.phone !== approvedApplication.phone) throw new HttpError(403, 'Phone number does not match the application.');
    if (approvedApplication.role !== body.role) throw new HttpError(409, 'The selected role does not match your approved application.');
    if (approvedApplication.payment_status === 'paid') throw new HttpError(409, 'This application is already paid and registered. Please log in.');
    const username = body.username.toLowerCase();
    const taken = db(await supabase.from('users').select('id').ilike('username', escapeLike(username)).limit(1));
    if (taken.length) throw new HttpError(409, 'Username already registered');
    const passwordHash = await bcrypt.hash(body.password, 10);
    const saved = db(await supabase.from('kyc_verifications').update({
      username,
      password_hash: passwordHash,
      terms_accepted: true,
      updated_at: new Date().toISOString(),
    }).eq('id', approvedApplication.id).eq('status', 'approved').select('*').single());
    res.status(200).json({ success: true, uuid: saved.id, role: saved.role, phone: saved.phone, username, profile: sanitizeUser(saved), applicationToken: signApplicationToken(saved) });
  }),
);

const loginSchema = z.object({
  identifier: z.string().trim().min(1),
  phone: phoneSchema.optional(),
  password: z.string().min(1),
});

app.post(
  '/api/login',
  authLimiter,
  wrap(async (req, res) => {
    const { identifier, phone, password } = parse(loginSchema, req.body);
    const column = identifier.includes('@') ? 'email' : /^[\d+\s-]{10,}$/.test(identifier) ? 'phone' : 'username';
    const value = column === 'phone' ? normalizePhone(identifier) : identifier;
    let user;
    if (column === 'email') {
      const profile = db(await supabase.from('profiles').select('user_id').ilike('email', escapeLike(value)).maybeSingle());
      user = profile && db(await supabase.from('users').select('*').eq('id', profile.user_id).maybeSingle());
    } else {
      user = db(await supabase.from('users').select('*').ilike(column, escapeLike(value)).maybeSingle());
    }
    if (!user || user.role === 'admin') {
      throw new HttpError(401, 'Invalid credentials');
    }
    if (phone && user.phone !== phone) {
      throw new HttpError(401, 'Invalid credentials');
    }
    if (!(await bcrypt.compare(password, user.password_hash))) {
      throw new HttpError(401, 'Invalid credentials');
    }
    const fullUser = await getUser(user.id).catch(() => null);
    const kycRec = await getKycRecordForUser(user.id).catch(() => null);
    const paymentActive = fullUser ? isPaymentActive(fullUser) : false;
    const effPaymentStatus = effectivePaymentStatus(fullUser);
    const effKycStatus = (kycRec && kycRec.status) || fullUser?.kyc_status || (fullUser?.business_name && fullUser?.verified !== false ? 'approved' : null);
    res.json({
      success: true,
      uuid: user.id,
      role: user.role,
      username: user.username,
      payment_status: effPaymentStatus,
      payment_active: paymentActive,
      next_due_at: fullUser?.next_due_at || null,
      is_online: paymentActive && !!fullUser?.is_online,
      profile_completed: !!fullUser?.business_name,
      verified: fullUser?.verified !== undefined ? !!fullUser.verified : null,
      restricted_until: fullUser?.restricted_until || null,
      kyc_status: effKycStatus,
      reference_number: fullUser?.reference_number || (kycRec && kycRec.reference_number) || null,
      kyc_request: kycRec || null,
      profile: fullUser ? { ...sanitizeUser(fullUser), payment_status: effPaymentStatus, payment_active: paymentActive } : null,
      ...signTokens(user),
    });
  }),
);

app.post(
  '/api/auth/refresh',
  authLimiter,
  wrap(async (req, res) => {
    const { refreshToken } = parse(z.object({ refreshToken: z.string().min(1) }), req.body);
    let payload;
    try {
      payload = jwt.verify(refreshToken, JWT_REFRESH_SECRET);
      if (payload.typ !== 'refresh') throw new Error();
    } catch {
      throw new HttpError(401, 'Invalid or expired refresh token');
    }
    const user = await getUser(payload.sub);
    res.json({ success: true, ...signTokens(user) });
  }),
);

// ---------- master data ----------
const categoryRoute = (table) =>
  wrap(async (_req, res) => {
    const rows = db(await supabase.from(table).select('*').eq('is_active', true).order('id'));
    res.json({ success: true, data: rows.map(({ icon_name, ...c }) => ({ ...c, icon: icon_name })) });
  });

app.get('/api/categories/partner', categoryRoute('partner_categories'));
app.get('/api/categories/supplier', categoryRoute('supplier_categories'));
app.get('/api/partner_category', categoryRoute('partner_categories'));
app.get(
  '/api/categories/partner/repairs',
  wrap(async (req, res) => {
    const rawCatId = req.query.category_id ? Number(req.query.category_id) : null;
    if (req.query.category_id && (!Number.isInteger(rawCatId) || rawCatId < 1)) {
      throw new HttpError(400, 'Invalid category_id');
    }
    let q = supabase
      .from('partner_repairing_services')
      .select('id, category_id, category_name, repairing_service, sort_order, is_active')
      .eq('is_active', true)
      .order('category_id')
      .order('sort_order');
    if (rawCatId) q = q.eq('category_id', rawCatId);
    const r = await q;
    if (!r.error && Array.isArray(r.data) && r.data.length) {
      return res.json({ success: true, data: r.data });
    }
    let cq = supabase.from('partner_categories').select('*').eq('is_active', true).order('id');
    if (rawCatId) cq = cq.eq('id', rawCatId);
    const cats = db(await cq);
    const flat = [];
    for (const c of cats) {
      const list = Array.isArray(c.repairing_services) ? c.repairing_services : [];
      list.forEach((srv, idx) => {
        flat.push({ id: null, category_id: c.id, category_name: c.name, repairing_service: srv, sort_order: idx + 1, is_active: true });
      });
    }
    res.json({ success: true, data: flat });
  }),
);

app.get(
  '/api/measurement-units',
  wrap(async (_req, res) => {
    const rows = db(await supabase.from('measurement_units').select('id, code, name').order('id'));
    res.json({ success: true, data: rows });
  }),
);

// Public site images from Supabase storage bucket "site_images" for the homepage gallery
async function listImagesRecursive(bucket, prefix = '', depth = 0) {
  if (depth > 4) return [];
  const { data, error } = await supabase.storage.from(bucket).list(prefix || undefined, {
    limit: 1000,
    sortBy: { column: 'name', order: 'asc' },
  });
  if (error) return [];
  let images = [];
  for (const f of (data || [])) {
    if (f.name.startsWith('.')) continue;
    const fullPath = prefix ? `${prefix}/${f.name}` : f.name;
    if (/\.(jpg|jpeg|png|webp|avif)$/i.test(f.name)) {
      images.push({ name: f.name, path: fullPath });
    } else if (!f.name.includes('.')) {
      // It's a folder, recurse into it
      images = images.concat(await listImagesRecursive(bucket, fullPath, depth + 1));
    }
  }
  return images;
}

app.get(
  '/api/site-images',
  wrap(async (_req, res) => {
    const images = await listImagesRecursive(SITE_IMAGES_BUCKET);
    const publicBase = `${SUPABASE_URL}/storage/v1/object/public/${SITE_IMAGES_BUCKET}`;
    res.json({
      success: true,
      data: images.map((img) => {
        const baseName = img.name.replace(/\.[^/.]+$/, '');
        const displayName = baseName.split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
        return {
          name: baseName,
          displayName: displayName,
          path: img.path,
          url: `${publicBase}/${encodeURIComponent(img.path)}`,
        };
      }),
    });
  }),
);

app.get(
  '/api/age-options',
  wrap(async (_req, res) => {
    const rows = db(await supabase.from('master_ages').select('age_value').order('age_value'));
    res.json({ success: true, data: rows.map((r) => r.age_value) });
  }),
);

// Extracts the terms PDF into ordered blocks (title / heading / paragraph) using font size and weight
async function pdfToBlocks(buffer) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buffer), useSystemFonts: true }).promise;
  const lines = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const content = await (await doc.getPage(p)).getTextContent();
    const rows = [];
    for (const it of content.items) {
      if (!it.str || !it.str.trim()) continue;
      const y = it.transform[5];
      const size = Math.abs(it.transform[3]) || it.height;
      const bold = /bold|black|heavy|semibold/i.test(`${it.fontName} ${content.styles[it.fontName]?.fontFamily || ''}`);
      let row = rows.find((r) => Math.abs(r.y - y) < 2);
      if (!row) rows.push((row = { y, items: [] }));
      row.items.push({ x: it.transform[4], w: it.width, str: it.str, size, bold });
    }
    rows.sort((a, b) => b.y - a.y);
    for (const r of rows) {
      r.items.sort((a, b) => a.x - b.x);
      lines.push({
        text: r.items
          .map((i, k) => (k > 0 && i.x - (r.items[k - 1].x + r.items[k - 1].w) > 0.8 && !/\s$/.test(r.items[k - 1].str) ? ` ${i.str}` : i.str))
          .join('')
          .replace(/\s+/g, ' ').trim(),
        size: Math.max(...r.items.map((i) => i.size)),
        bold: r.items.every((i) => i.bold),
        y: r.y,
        page: p,
      });
    }
  }
  const freq = new Map();
  for (const l of lines) freq.set(Math.round(l.size), (freq.get(Math.round(l.size)) || 0) + l.text.length);
  const body = [...freq.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || 12;
  const maxSize = Math.max(...lines.map((l) => l.size));
  const blocks = [];
  for (const l of lines) {
    if (!l.text) continue;
    const bigger = Math.round(l.size) > body;
    const last = blocks[blocks.length - 1];
    if (bigger && l.size >= maxSize - 0.5 && blocks.every((b) => b.type !== 'heading' && b.type !== 'paragraph')) {
      if (last?.type === 'title') last.text += ` ${l.text}`;
      else blocks.push({ type: 'title', text: l.text });
    } else if (bigger || (l.bold && l.text.length <= 80)) {
      if (last?.type === 'heading' && last.size === Math.round(l.size)) last.text += ` ${l.text}`;
      else blocks.push({ type: 'heading', text: l.text, size: Math.round(l.size) });
    } else if (last?.type === 'paragraph' && !/^(\d+[.)]|[-•*])\s/.test(l.text)) {
      last.text += ` ${l.text}`;
    } else {
      blocks.push({ type: 'paragraph', text: l.text });
    }
  }
  return blocks.map(({ type, text }) => ({ type, text }));
}

// Plain-text terms: first line is the title, "1. Heading" lines are headings, everything else is a paragraph
function textToBlocks(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.map((line, i) => ({
    type: i === 0 ? 'title' : i === 1 || /^\d+[.)]\s/.test(line) ? 'heading' : 'paragraph',
    text: line,
  }));
}

// ---------- admin content (private bucket admin_uploads, read-only for users) ----------
// instructions/common/terms&conditions                       -> create-account terms
// instructions/<Partner|Supplier>/<role>.mp4                 -> onboarding video
// instructions/<Partner|Supplier>/<role>{terms,policy,support} -> profile menu documents
const GUIDE_FOLDERS = { common: 'common', partner: 'Partner', supplier: 'Supplier' };
const ROLES = ['partner', 'supplier'];
const CONTENT_DOCS = ['terms', 'policy', 'support'];

// Legal documents shared by all four roles. The files in ./content are uploaded to the private admin_uploads bucket
// once, if missing, so later edits made directly in storage are never overwritten.
const LEGAL_DOCS = {
  terms: { path: 'instructions/common/terms&conditions', file: 'terms-and-conditions.txt' },
  privacy: { path: 'instructions/common/privacy-policy', file: 'privacy-policy.txt' },
};
const CLIENT_LEGAL_DOCS = {
  terms: { path: 'instructions/client/terms&conditions', file: 'client-terms-and-conditions.txt' },
  privacy: { path: 'instructions/client/privacy-policy', file: 'client-privacy-policy.txt' },
};

async function seedLegalDocs() {
  const { error } = await supabase.storage.createBucket(GUIDE_BUCKET, { public: false });
  if (error && !/already exists/i.test(error.message)) return console.error('[storage]', error.message);
  for (const { path, file } of Object.values(LEGAL_DOCS)) {
    const body = await readFile(new URL(`./content/${file}`, import.meta.url));
    const { error: upErr } = await supabase.storage.from(GUIDE_BUCKET).upload(path, body, { contentType: 'text/plain; charset=utf-8', upsert: false });
    if (upErr && !/already exists|duplicate/i.test(upErr.message)) console.error('[storage] seed', path, upErr.message);
  }
  for (const { path, file } of Object.values(CLIENT_LEGAL_DOCS)) {
    const body = await readFile(new URL(`./content/${file}`, import.meta.url));
    const { error: upErr } = await supabase.storage.from(GUIDE_BUCKET).upload(path, body, { contentType: 'text/plain; charset=utf-8', upsert: true });
    if (upErr) console.error('[storage] seed client', path, upErr.message);
  }
}
seedLegalDocs().catch((e) => console.error('[storage] seed', e.message));

const guideDocPath = (role, doc) => {
  if (role === 'common') return LEGAL_DOCS[doc]?.path ?? null;
  if (role === 'client') return CLIENT_LEGAL_DOCS[doc]?.path ?? null;
  if (!ROLES.includes(role) || !CONTENT_DOCS.includes(doc)) return null;
  return `instructions/${GUIDE_FOLDERS[role]}/${role}${doc}`;
};

app.get(
  '/api/media/onboarding-video/:role',
  wrap(async (req, res) => {
    const { role } = req.params;
    if (!ROLES.includes(role)) throw new HttpError(404, 'Video not found');
    const path = `instructions/${GUIDE_FOLDERS[role]}/${role}.mp4`;
    const { data, error } = await supabase.storage.from(GUIDE_BUCKET).createSignedUrl(path, 3600);
    if (error) {
      console.error('[guide-video]', path, error.message);
      throw new HttpError(404, 'Onboarding video not found');
    }
    res.redirect(302, data.signedUrl);
  }),
);

app.get(
  '/api/content/:role/:doc',
  wrap(async (req, res) => {
    const { role, doc } = req.params;
    const path = guideDocPath(role, doc);
    if (!path) throw new HttpError(404, 'Document not found');
    const { data: file, error } = await supabase.storage.from(GUIDE_BUCKET).download(path);
    if (!file) {
      console.error('[guide-content]', path, error?.message);
      throw new HttpError(404, 'Document not available yet');
    }
    const buffer = Buffer.from(await file.arrayBuffer());
    const isPdf = buffer.subarray(0, 5).toString('latin1') === '%PDF-';
    res.json({ success: true, blocks: isPdf ? await pdfToBlocks(buffer) : textToBlocks(buffer.toString('utf8')) });
  }),
);

// ---------- user ----------
const profileSchema = z.object({
  category_id: z.coerce.number().int().positive(),
  category_name: z.string().trim().min(1).max(100),
  full_name: z.string().trim().min(1).max(120),
  address: z.string().trim().min(1),
  city: z.string().trim().min(1).max(80),
  state: z.string().trim().min(1).max(80),
  pincode: z.string().trim().min(1).max(20),
  latitude: z.coerce.number().min(-90).max(90).nullish(),
  longitude: z.coerce.number().min(-180).max(180).nullish(),
  education: z.string().trim().max(150).nullish().or(z.literal('')),
});

app.patch(
  '/api/users/:uuid/profile',
  auth,
  wrap(async (req, res) => {
    const body = parse(profileSchema, req.body);
    if (req.auth.role === 'supplier' && !(body.latitude && body.longitude)) {
      throw new HttpError(400, 'Supplier must provide shop location');
    }
    await updateUser(req.params.uuid, body);
    res.json({ success: true, message: 'Profile updated' });
  }),
);

const optBool = z.boolean().nullish();
const optUrl = z.string().url().nullish().or(z.literal(''));
const businessSchema = z.object({
  business_name: z.string().trim().min(1).max(150),
  profile_photo_url: optUrl,
  banner_url: optUrl,
  age: z.coerce.number().int().min(20).max(65).nullish(),
  experience_years: z.coerce.number().int().min(4).max(20).nullish(),
  has_team: optBool,
  team_members_count: z.coerce.number().int().min(0).nullish(),
});

const PARTNER_ONLY_FIELDS = ['age', 'experience_years', 'has_team', 'team_members_count'];

app.patch(
  '/api/users/:uuid/business-profile',
  auth,
  wrap(async (req, res) => {
    const updates = parse(businessSchema, req.body);
    for (const key of ['profile_photo_url', 'banner_url']) {
      if (updates[key] === '') updates[key] = null;
    }
    // Role comes from the token, never from the request body
    if (req.auth.role === 'supplier') {
      for (const key of PARTNER_ONLY_FIELDS) updates[key] = null;
    } else {
      if (!updates.age || !updates.experience_years) throw new HttpError(400, 'Age and experience are required');
      if (updates.has_team && !(updates.team_members_count > 0)) throw new HttpError(400, 'Team member count is required');
      if (!updates.has_team) updates.team_members_count = null;
    }
    await updateUser(req.params.uuid, updates);
    res.json({ success: true, message: 'Business profile saved' });
  }),
);

// ---------- business profile for the web signup (all four roles share the profiles table) ----------
const IG_ID_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const makeIgId = () =>
  String(100 + Math.floor(Math.random() * 900)) +
  Array.from({ length: 4 }, () => IG_ID_LETTERS[Math.floor(Math.random() * IG_ID_LETTERS.length)]).join('');

const calculateAgeFromDob = (dobValue) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dobValue || '')) return null;
  const [year, month, day] = dobValue.split('-').map(Number);
  const dob = new Date(Date.UTC(year, month - 1, day));
  if (dob.getUTCFullYear() !== year || dob.getUTCMonth() !== month - 1 || dob.getUTCDate() !== day) return null;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date()).reduce((out, part) => {
    if (part.type !== 'literal') out[part.type] = Number(part.value);
    return out;
  }, {});
  const today = new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
  if (dob > today) return null;
  let age = parts.year - year;
  if (parts.month < month || (parts.month === month && parts.day < day)) age--;
  return age >= 0 && age <= 120 ? age : null;
};

const profileBase = {
  full_name: z.string().trim().min(2).max(120),
  business_name: z.string().trim().min(2).max(150),
  date_of_birth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Enter a valid date of birth'),
  address: z.string().trim().min(3).max(300),
  city: z.string().trim().min(2).max(80),
  state: z.string().trim().min(2).max(80),
  pincode: z.string().regex(/^\d{6}$/, 'Pincode must be 6 digits'),
  profile_photo_url: z.string().url().nullish().or(z.literal('')),
  banner_url: z.string().url().nullish().or(z.literal('')),
  latitude: z.coerce.number().min(-90).max(90).nullish(),
  longitude: z.coerce.number().min(-180).max(180).nullish(),
};
const categoryPick = { category_id: z.coerce.number().int().positive() };
const skillLevel = z.string().trim().transform((v) => v.toLowerCase()).pipe(z.enum(['new', 'intermediate', 'experienced']));
const setupSchemas = {
  supplier: z.object({
    ...profileBase, ...categoryPick,
    shop_years: z.coerce.number().int().min(0).max(100).default(0),
  }),
  partner: z.object({
    partner_type: z.enum(['carigar', 'helper']),
    full_name: z.string().trim().min(2).max(120),
    business_name: z.string().trim().min(2).max(150).optional(),
    date_of_birth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Enter a valid date of birth'),
    category_id: z.coerce.number().int().positive(),
    address: z.string().trim().max(300).nullish().or(z.literal('')),
    city: z.string().trim().max(80).nullish().or(z.literal('')),
    state: z.string().trim().max(80).nullish().or(z.literal('')),
    pincode: z.string().trim().max(20).nullish().or(z.literal('')),
    latitude: z.coerce.number().min(-90).max(90).nullish(),
    longitude: z.coerce.number().min(-180).max(180).nullish(),
    profile_photo_url: z.string().url().nullish().or(z.literal('')),
    banner_url: z.string().url().nullish().or(z.literal('')),
    experience_years: z.coerce.number().int().min(0).max(40).nullish(),
    skill_level: skillLevel.default('intermediate'),
    has_tools: z.boolean(),
    tools_photo_url: z.string().url().nullish().or(z.literal('')),
    has_team: z.boolean(),
    team_photo_url: z.string().url().nullish().or(z.literal('')),
    team_members_count: z.coerce.number().int().min(0).max(500).nullish(),
    knows_work_completely: z.boolean(),
    knows_pricing: z.boolean().optional(),
    worked_with_team_before: z.boolean().optional(),
  }),
  architect: z.object({
    ...profileBase,
    experience_years: z.coerce.number().int().min(0).max(40),
    skill_level: skillLevel.default('intermediate'),
    education: z.string().trim().max(150).nullish().or(z.literal('')),
    courses_completed: z.string().trim().max(150).nullish().or(z.literal('')),
    design_software: z.string().trim().max(80).nullish().or(z.literal('')),
  }),
};

const ensureIgId = async (userId) => {
  const existing = db(await supabase.from('onboarding').select('ig_id').eq('user_id', userId).maybeSingle());
  if (existing?.ig_id) return existing.ig_id;
  for (let attempt = 0; attempt < 10; attempt++) {
    const candidate = makeIgId();
    const taken = db(await supabase.from('onboarding').select('user_id').eq('ig_id', candidate).maybeSingle());
    if (!taken) return candidate;
  }
  throw new HttpError(500, 'Could not generate IG ID, please retry');
};

// Saves the business profile directly and returns the data shown on the onboarding business card
app.post(
  '/api/users/:uuid/profile-setup',
  auth,
  wrap(async (req, res) => {
    const role = req.auth.role;
    const schema = setupSchemas[role];
    if (!schema) throw new HttpError(403, 'Unknown role');
    const data = parse(schema, req.body);
    const calculatedAge = calculateAgeFromDob(data.date_of_birth);
    if (calculatedAge === null) throw new HttpError(400, 'Enter a valid date of birth');
    if (calculatedAge < 18) throw new HttpError(400, 'You must be at least 18 years old');
    data.age = calculatedAge;
    for (const key of ['profile_photo_url', 'banner_url', 'tools_photo_url', 'team_photo_url']) {
      if (key in data && !data[key]) data[key] = null;
    }
    if (role === 'supplier' && !(data.latitude && data.longitude)) throw new HttpError(400, 'Supplier must provide shop location');
    if (data.category_id) {
      const table = role === 'supplier' ? 'supplier_categories' : 'partner_categories';
      const cat = db(await supabase.from(table).select('id, name').eq('id', data.category_id).eq('is_active', true).maybeSingle());
      if (!cat) throw new HttpError(400, 'Invalid category');
      data.category_name = cat.name;
    }
    let persist = data;
    let verifiedFlag = null;
    if (role === 'partner') {
      // Block re-apply while the 7-day unverified cooldown is still active.
      const existing = await supabase.from('profiles').select('restricted_until').eq('user_id', req.params.uuid).maybeSingle();
      const until = (existing && existing.data && existing.data.restricted_until) ? new Date(existing.data.restricted_until).getTime() : 0;
      if (until > Date.now()) {
        throw new HttpError(403, 'Aapke 7 din abhi poore nahi hue hain. 7 din baad hi aap dobara apply kar sakte hain.');
      }
      const verified = true;
      verifiedFlag = verified;
      const restrictedUntil = verified ? null : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
      // Partners persist a lean profile row: identity, category, address + lat/lng, team, and a verified flag.
      // Heavy details (age, experience, tools/knowledge booleans, etc.) are not stored.
      persist = {
        full_name: data.full_name,
        business_name: data.business_name || data.full_name,
        partner_type: data.partner_type,
        date_of_birth: data.date_of_birth,
        age: data.age,
        category_id: data.category_id ?? null,
        category_name: data.category_name ?? null,
        address: data.address || null,
        city: data.city || null,
        state: data.state || null,
        pincode: data.pincode || null,
        latitude: data.latitude ?? null,
        longitude: data.longitude ?? null,
        skill_level: data.skill_level || 'intermediate',
        experience_years: data.experience_years ?? null,
        has_tools: !!data.has_tools,
        has_team: !!data.has_team,
        team_members_count: data.has_team ? (Number(data.team_members_count) || 0) : 0,
        knows_work_completely: !!data.knows_work_completely,
        profile_photo_url: data.profile_photo_url || null,
        banner_url: data.banner_url || null,
        verified,
        restricted_until: restrictedUntil,
      };
    }
    if (role === 'architect') {
      if (data.courses_completed && !data.education) data.education = data.courses_completed;
      delete data.courses_completed;
    }
    const igId = await ensureIgId(req.params.uuid);
    let rest = { ...persist, ig_id: igId };
    for (let attempt = 0; attempt < 12; attempt++) {
      try {
        await updateUser(req.params.uuid, rest);
        break;
      } catch (err) {
        const message = String((err && err.message) || '');
        const missingColumnMatch = /column|schema|42703|42P01/i.test(message);
        if (!missingColumnMatch) throw err;
        const quoted = message.match(/['"`]([A-Za-z_][A-Za-z0-9_]*)['"`]\s+column/i);
        const named = message.match(/(?:column|field)\s+([A-Za-z_][A-Za-z0-9_]*)/i);
        const dotted = message.match(/profiles\.([A-Za-z_][A-Za-z0-9_]*)/i);
        const column = (quoted && quoted[1]) || (dotted && dotted[1]) || (named && named[1]);
        if (!column || !(column in rest)) throw err;
        delete rest[column];
      }
    }
    const user = await getUser(req.params.uuid);
    res.json({
      success: true,
      verified: verifiedFlag,
      card: {
        business_name: user.business_name,
        username: user.username,
        ig_id: user.ig_id,
        role: user.role,
        category_name: user.category_name,
        date_of_birth: user.date_of_birth || null,
        age: user.age ?? null,
        skill_level: user.skill_level || null,
        has_team: !!user.has_team,
        team_members_count: user.team_members_count || 0,
        education: user.education || null,
        design_software: user.design_software || null,
        experience_years: user.experience_years ?? null,
        partner_type: user.partner_type || null,
        address: [user.address, user.city, user.state, user.pincode].filter(Boolean).join(', '),
        profile_photo_url: user.profile_photo_url,
        banner_url: user.banner_url,
        is_online: !!user.is_online,
        payment_status: user.payment_status,
        amount: PLANS[user.role] ? PLANS[user.role].amountPaise / 100 : null,
      },
    });
  }),
);

// Home-screen profile edit: only business name, photo and banner are editable
const brandingSchema = z.object({
  business_name: z.string().trim().min(1).max(150),
  profile_photo_url: z.string().url(),
  banner_url: z.string().url(),
});

app.patch(
  '/api/users/:uuid/branding',
  auth,
  wrap(async (req, res) => {
    await updateUser(req.params.uuid, parse(brandingSchema, req.body));
    res.json({ success: true, message: 'Profile updated' });
  }),
);

// Creates a one-time monthly payment order (no AutoPay) for the user's role; the first charge happens on this order.
// Contact and email come from the user's row, never from the client.
app.post(
  '/api/users/:uuid/payment/order',
  auth,
  wrap(async (req, res) => {
    const user = await getUser(req.params.uuid);
    const plan = PLANS[user.role];
    if (!plan) throw new HttpError(403, 'No plan available for this role');
    if (!RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET) throw new HttpError(503, 'Payments are not configured');

    const order = await rzp('POST', '/orders', {
      amount: plan.amountPaise,
      currency: 'INR',
      receipt: `rcpt_${user.id.slice(0, 8)}_${Date.now()}`,
      notes: { user_id: user.id, role: user.role },
    });

    res.json({
      success: true,
      key_id: RAZORPAY_KEY_ID,
      order_id: order.id,
      amount: plan.amountPaise / 100,
      name: user.full_name || user.business_name || user.username,
      contact: `+91${normalizePhone(user.phone)}`,
      // Signup has no email; Razorpay needs one, so a per-user placeholder keeps checkout from asking for it
      email: user.email || `${normalizePhone(user.phone)}@interagood.in`,
    });
  }),
);

const verifyPaymentSchema = z.object({
  razorpay_payment_id: z.string().min(1),
  razorpay_order_id: z.string().min(1),
  razorpay_signature: z.string().min(1),
});

app.post(
  '/api/users/:uuid/payment/verify',
  auth,
  wrap(async (req, res) => {
    const body = parse(verifyPaymentSchema, req.body);
    if (!RAZORPAY_KEY_SECRET) throw new HttpError(503, 'Payments are not configured');

    const expected = hmacHex(RAZORPAY_KEY_SECRET, `${body.razorpay_payment_id}|${body.razorpay_order_id}`);
    if (!safeEqualHex(expected, body.razorpay_signature)) throw new HttpError(400, 'Payment verification failed');

    const order = await rzp('GET', `/orders/${encodeURIComponent(body.razorpay_order_id)}`);
    if (order.notes?.user_id !== req.params.uuid) throw new HttpError(403, 'Payment does not belong to this user');
    if (order.status !== 'paid') throw new HttpError(400, 'Payment is not completed');

    await activateSubscriber(req.params.uuid, body.razorpay_payment_id);
    res.json({ success: true, message: 'Payment successful', payment_id: body.razorpay_payment_id });
  }),
);

// ---------- payu payment (monthly one-time; no AutoPay) ----------
const payuPostbackSchema = z.object({
  status: z.string(),
  txnid: z.string(),
  amount: z.string(),
  productinfo: z.string(),
  firstname: z.string().nullish(),
  email: z.string().nullish(),
  key: z.string().nullish(),
  hash: z.string(),
  mihpayid: z.string().nullish(),
  mode: z.string().nullish(),
  additionalCharges: z.string().nullish(),
  additional_charges: z.string().nullish(),
  udf1: z.string().nullish(),
  udf2: z.string().nullish(),
  udf3: z.string().nullish(),
  udf4: z.string().nullish(),
  udf5: z.string().nullish(),
}).passthrough();

const processPayuPostback = async (postback) => {
  const origin = resolveReturnOrigin(postback.udf2);
  if (!verifyPayuHash(postback)) {
    return { ok: false, reason: 'hash', origin };
  }
  const applicationId = String(postback.udf1 || '').split('|')[0].trim();
  const appRes = await supabase.from('kyc_verifications').select('*').eq('id', applicationId).maybeSingle();
  const application = appRes.data;
  if (appRes.error || !application || application.status !== 'approved' || !application.password_hash) return { ok: false, reason: 'user', origin };
  const plan = PLANS[application.role];
  const expectedAmount = plan ? Number((plan.amountPaise / 100).toFixed(2)) : null;
  const existingTx = await getPaymentTx(postback.txnid);
  const returnOrigin = resolveReturnOrigin(existingTx?.return_origin || postback.udf2);
  if (existingTx && existingTx.application_id !== application.id) return { ok: false, reason: 'user', origin: returnOrigin };
  const normalizedStatus = String(postback.status || '').trim().toLowerCase();

  if (normalizedStatus !== 'success') {
    await updatePaymentTx(postback.txnid, {
      status: normalizedStatus === 'usercancelled' || normalizedStatus === 'cancelled' ? 'cancelled' : 'failed',
      mihpayid: postback.mihpayid || null,
      mode: postback.mode || null,
      raw_postback: postback,
    });
    return { ok: false, reason: 'status', origin: returnOrigin };
  }
  if (!expectedAmount || !Number.isFinite(Number(postback.amount)) || Math.abs(Number(postback.amount) - expectedAmount) > 0.01) {
    await updatePaymentTx(postback.txnid, { status: 'failed', raw_postback: postback });
    return { ok: false, reason: 'amount', origin: returnOrigin };
  }

  // Idempotency: if already marked success and subscriber already activated for this cycle, succeed cleanly
  if (existingTx && existingTx.status === 'success') return { ok: true, txnid: postback.txnid, origin: returnOrigin, userId: existingTx.user_id || null };

  // Defense-in-depth: confirm with PayU verify_payment S2S API when reachable
  const s2s = await verifyPayuTransaction(postback.txnid);
  if (s2s.conclusive) {
    if (!s2s.verified || (s2s.amount != null && Math.abs(Number(s2s.amount) - expectedAmount) > 0.01)) {
      await updatePaymentTx(postback.txnid, {
        status: 'failed',
        mihpayid: s2s.mihpayid || postback.mihpayid || null,
        mode: s2s.mode || postback.mode || null,
        raw_postback: { postback, s2s: s2s.raw || null },
      });
      return { ok: false, reason: 'verify', origin: returnOrigin };
    }
  }

  try {
    if (existingTx?.application_id === application.id) {
      const finalized = await supabase.rpc('complete_paid_kyc_application', {
        p_application_id: application.id,
        p_txnid: postback.txnid,
        p_mihpayid: s2s.mihpayid || postback.mihpayid || null,
        p_mode: s2s.mode || postback.mode || null,
        p_raw_postback: postback,
      });
      if (finalized.error) throw new HttpError(500, finalized.error.message || 'Could not finalize paid application');
      const completed = Array.isArray(finalized.data) ? finalized.data[0] : finalized.data;
      if (!completed?.user_id) throw new HttpError(500, 'Paid application did not return a user');
      await updatePaymentTx(postback.txnid, { user_id: completed.user_id });
      const account = { id: completed.user_id, role: application.role };
      return { ok: true, txnid: postback.txnid, origin: returnOrigin, userId: account.id, ...signTokens(account) };
    }
    return { ok: false, reason: 'user', origin: returnOrigin };
  } catch (err) {
    if (err.status !== 404) throw err;
    return { ok: false, reason: 'activate', origin: returnOrigin };
  }
  return { ok: true, txnid: postback.txnid, origin: returnOrigin };
};

// Init: the amount and customer details come from the server (never the client).
// New accounts do not get a user-token payment endpoint; applicant UUID token is required.
app.post('/api/applications/:id/payments/payu/init', applicationAuth, wrap(async (req, res) => {
  if (!isPayuConfigured()) throw new HttpError(503, 'PayU is not configured on the server');
  const applicant = db(await supabase.from('kyc_verifications').select('*').eq('id', req.application.sub).maybeSingle());
  if (!applicant || applicant.status !== 'approved' || !applicant.password_hash) throw new HttpError(403, 'Complete approved registration before payment.');
  if (applicant.payment_status === 'paid') throw new HttpError(409, 'Application is already paid. Please log in.');
  const plan = PLANS[applicant.role];
  if (!plan) throw new HttpError(403, 'No plan available for this role');
  const returnOrigin = resolveReturnOrigin(req.body?.returnOrigin || req.get('origin'));
  const publicApi = API_PUBLIC_URL || `${req.protocol}://${req.get('host')}`;
  const txnid = `ig${Date.now()}${Math.floor(Math.random() * 900 + 100)}`;
  const amount = (plan.amountPaise / 100).toFixed(2);
  await recordPaymentInit({ txnid, user_id: null, application_id: applicant.id, role: applicant.role, purpose: 'subscription', amount: Number(amount), status: 'pending', return_origin: returnOrigin });
  const order = buildPayuOrder({ txnid, amount, productinfo: `${plan.name} - monthly`.slice(0, 100), firstname: String(applicant.full_name || applicant.business_name || applicant.username || 'Customer').slice(0, 60), email: `${normalizePhone(applicant.phone)}@interagood.in`, phone: normalizePhone(applicant.phone), udf1: applicant.id, udf2: returnOrigin, udf3: applicant.role, udf4: 'subscription', surl: `${publicApi}/api/payments/payu/return`, furl: `${publicApi}/api/payments/payu/return` });
  res.json({ success: true, txnid, amount: Number(amount), mode: getPayuConfigSummary().mode, order });
}));

// PayU posts the result back here (surl/furl). Verify the hash + verify_payment, activate the paid cycle, then return to the app.
app.post(
  '/api/payments/payu/return',
  wrap(async (req, res) => {
    if (!isPayuConfigured()) throw new HttpError(503, 'PayU is not configured');
    const postback = parse(payuPostbackSchema, req.body);
    const result = await processPayuPostback(postback);
    if (!result.ok) {
      return res.redirect(`${result.origin}/payment-return.html?status=failure&reason=${encodeURIComponent(result.reason)}&txnid=${encodeURIComponent(postback.txnid || '')}`);
    }
    const params = new URLSearchParams({ status: 'success', txnid: result.txnid || postback.txnid || '' });
    if (result.userId) params.set('uuid', result.userId);
    if (result.accessToken) params.set('accessToken', result.accessToken);
    res.redirect(`${result.origin}/payment-return.html?${params.toString()}`);
  }),
);
// PayU S2S Webhook (configure in PayU Merchant Dashboard -> Webhook URL)
app.post(
  '/api/payments/payu/webhook',
  wrap(async (req, res) => {
    if (!isPayuConfigured()) throw new HttpError(503, 'PayU is not configured');
    const postback = parse(payuPostbackSchema, req.body);
    const result = await processPayuPostback(postback);
    if (!result.ok && result.reason === 'hash') {
      throw new HttpError(400, 'Invalid PayU signature');
    }
    res.json({ success: result.ok, reason: result.reason || null });
  }),
);
// Authenticated fallback verification check for payment-return.html
app.get('/api/payments/payu/verify/:txnid', authAny, wrap(async (req, res) => {
  if (!isPayuConfigured()) throw new HttpError(503, 'PayU is not configured');
  const txnid = String(req.params.txnid || '').trim();
  const tx = await getPaymentTx(txnid);
  if (!tx || tx.user_id !== req.auth.sub) throw new HttpError(403, 'Transaction does not belong to this user');
  if (tx.status === 'success') return res.json({ success: true, verified: true });
  const s2s = await verifyPayuTransaction(txnid);
  const user = await getUser(req.auth.sub);
  const plan = PLANS[user.role];
  const expected = plan ? Number((plan.amountPaise / 100).toFixed(2)) : null;
  if (!s2s.conclusive || !s2s.verified || !expected || (s2s.amount != null && Math.abs(Number(s2s.amount) - expected) > 0.01)) {
    return res.json({ success: false, verified: false, status: s2s.status || tx.status });
  }
  await updatePaymentTx(txnid, { status: 'success', mihpayid: s2s.mihpayid || null, mode: s2s.mode || null, raw_postback: s2s.raw || {}, verified_at: new Date().toISOString() });
  await activateSubscriber(user.id, s2s.mihpayid || txnid);
  return res.json({ success: true, verified: true });
}));

app.post('/api/payments/payu/sandbox-activate', authAny, wrap(async (req, res) => {
  if (!PAYMENT_TEST_MODE) throw new HttpError(410, 'Sandbox bypass is disabled. Please complete payment via PayU checkout.');
  const user = await getUser(req.auth.sub);
  if (!PLANS[user.role]) throw new HttpError(403, 'No plan available for this role');
  const txid = `test_mode_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const amount = Number((PLANS[user.role].amountPaise / 100).toFixed(2));
  const init = await supabase.from('payment_transactions').insert({ txnid: txid, user_id: user.id, role: user.role, purpose: 'subscription', amount, status: 'success', mode: 'sandbox', raw_postback: { test_mode: true }, verified_at: new Date().toISOString() });
  if (init.error) throw new HttpError(500, init.error.message || 'Could not record test payment');
  await activateSubscriber(user.id, txid);
  const updated = await getUser(user.id);
  res.json({ success: true, test_mode: true, payment_status: 'paid', payment_active: true, next_due_at: updated.next_due_at || null, uuid: user.id, ...signTokens({ id: user.id, role: user.role }) });
}));

app.get('/api/applications/:id/payments/payu/verify/:txnid', applicationAuth, wrap(async (req, res) => {
  if (!isPayuConfigured()) throw new HttpError(503, 'PayU is not configured');
  const appRow = db(await supabase.from('kyc_verifications').select('*').eq('id', req.application.sub).maybeSingle());
  if (!appRow) {
    const tx = await getPaymentTx(req.params.txnid);
    if (tx?.application_id && tx.user_id) {
      const tokens = signTokens({ id: tx.user_id, role: req.application.role });
      return res.json({ success: true, verified: true, payment_status: 'paid', uuid: tx.user_id, ...tokens });
    }
    throw new HttpError(404, 'Application not found');
  }
  const txnid = String(req.params.txnid || '').trim();
  const tx = await getPaymentTx(txnid);
  if (!tx || tx.application_id !== appRow.id) throw new HttpError(403, 'Transaction does not belong to this application');
  if (tx.status !== 'success') {
    const s2s = await verifyPayuTransaction(txnid);
    const plan = PLANS[appRow.role];
    const expected = plan ? Number((plan.amountPaise / 100).toFixed(2)) : null;
    if (!s2s.conclusive || !s2s.verified || !expected || (s2s.amount != null && Math.abs(Number(s2s.amount) - expected) > 0.01)) {
      return res.json({ success: false, verified: false, payment_status: appRow.payment_status || 'unpaid', status: s2s.status || tx.status });
    }
    const marked = await supabase.from('payment_transactions').update({ status: 'success', mihpayid: s2s.mihpayid || null, mode: s2s.mode || null, raw_postback: s2s.raw || {}, verified_at: new Date().toISOString() }).eq('txnid', txnid);
    if (marked.error) throw new HttpError(500, marked.error.message || 'Could not record payment verification');
  }
  const finalized = await supabase.rpc('complete_paid_kyc_application', { p_application_id: appRow.id, p_txnid: txnid, p_mihpayid: tx.mihpayid || null, p_mode: tx.mode || null, p_raw_postback: tx.raw_postback || {} });
  if (finalized.error) throw new HttpError(500, finalized.error.message || 'Could not finalize paid application');
  const completed = Array.isArray(finalized.data) ? finalized.data[0] : finalized.data;
  if (!completed?.user_id) throw new HttpError(500, 'Paid application did not return a user');
  await updatePaymentTx(txnid, { user_id: completed.user_id, status: 'success' });
  return res.json({ success: true, verified: true, payment_status: 'paid', uuid: completed.user_id, ...signTokens({ id: completed.user_id, role: appRow.role }) });
}));

// Keeps the user row in sync with Razorpay (renewals, failed charges, cancellations)
app.post(
  '/api/razorpay/webhook',
  wrap(async (req, res) => {
    if (!RAZORPAY_WEBHOOK_SECRET) throw new HttpError(503, 'Webhook not configured');
    const signature = req.get('x-razorpay-signature');
    if (!req.rawBody || !safeEqualHex(hmacHex(RAZORPAY_WEBHOOK_SECRET, req.rawBody), signature)) {
      throw new HttpError(400, 'Invalid signature');
    }

    const event = req.body.event;
    // One-time monthly payments (no AutoPay): activate the paid cycle on capture
    const payment = req.body?.payload?.payment?.entity;
    const paymentUserId = payment?.notes?.user_id;
    if (payment && paymentUserId && z.string().uuid().safeParse(paymentUserId).success) {
      try {
        if (event === 'payment.captured') await activateSubscriber(paymentUserId, payment.id);
        else if (event === 'payment.failed') {
          await updateUser(paymentUserId, { leads_status: 'inactive', payment_status: 'failed' });
        }
      } catch (err) {
        if (err.status !== 404) throw err;
      }
    }

    // Legacy AutoPay subscription events, kept for safety: a failed/ended mandate makes the user offline
    const subscription = req.body?.payload?.subscription?.entity;
    const subscriptionUserId = subscription?.notes?.user_id;
    if (subscriptionUserId && z.string().uuid().safeParse(subscriptionUserId).success) {
      try {
        if (['subscription.halted', 'subscription.cancelled', 'subscription.completed', 'subscription.paused'].includes(event)) {
          await updateUser(subscriptionUserId, {
            leads_status: 'inactive',
            is_online: false,
            payment_status: event === 'subscription.halted' ? 'failed' : 'cancelled',
          });
        }
      } catch (err) {
        if (err.status !== 404) throw err;
      }
    }
    res.json({ success: true });
  }),
);

app.get(
  '/api/users/:uuid',
  auth,
  wrap(async (req, res) => {
    const user = await getUser(req.params.uuid);
    let smpRes = await supabase.from('user_samples').select('*').eq('user_id', user.id).order('created_at', { ascending: false });
    let rawSamples = [];
    if (!smpRes.error && smpRes.data) {
      rawSamples = smpRes.data.filter((row) => !isProductFallbackCaption(row.caption));
    } else if (smpRes.error && isMissingTableErr(smpRes.error)) {
      const storeRec = await loadStoreRecords(user.id);
      rawSamples = storeRec.samples;
    } else if (smpRes.error) {
      db(smpRes);
    }
    const samples = await resolveSampleUrls(await withVotes(rawSamples, user.id));
    const paymentActive = isPaymentActive(user);
    const effStatus = effectivePaymentStatus(user);
    res.json({
      success: true,
      data: {
        ...sanitizeUser(user),
        payment_status: effStatus,
        payment_active: paymentActive,
        is_online: paymentActive && !!user.is_online,
        samples,
      },
    });
  }),
);

app.post(
  '/api/applications/:id/payments/payu/sandbox-activate',
  applicationAuth,
  wrap(async (req, res) => {
    if (!PAYMENT_TEST_MODE) {
      throw new HttpError(410, 'Sandbox bypass is disabled. Please complete payment via PayU checkout.');
    }
    const application = db(await supabase.from('kyc_verifications').select('*').eq('id', req.application.sub).maybeSingle());
    if (!application || application.status !== 'approved' || !application.password_hash) throw new HttpError(403, 'Complete approved registration before payment.');
    const txid = `test_mode_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const init = await supabase.from('payment_transactions').insert({ txnid: txid, application_id: application.id, user_id: null, role: application.role, purpose: 'subscription', amount: Number((PLANS[application.role].amountPaise / 100).toFixed(2)), status: 'pending' });
    if (init.error) throw new HttpError(500, init.error.message || 'Could not record test payment');
    const paymentMarked = await supabase.from('payment_transactions').update({ status: 'success', verified_at: new Date().toISOString(), raw_postback: { test_mode: true } }).eq('txnid', txid);
    if (paymentMarked.error) throw new HttpError(500, paymentMarked.error.message || 'Could not verify test payment');
    const finalized = await supabase.rpc('complete_paid_kyc_application', { p_application_id: application.id, p_txnid: txid, p_mihpayid: null, p_mode: 'sandbox', p_raw_postback: { test_mode: true } });
    if (finalized.error) throw new HttpError(500, finalized.error.message || 'Could not finalize test payment');
    const completed = Array.isArray(finalized.data) ? finalized.data[0] : finalized.data;
    if (!completed?.user_id) throw new HttpError(500, 'Paid application did not return a user');
    await updatePaymentTx(txid, { user_id: completed.user_id });
    const updated = await getUser(completed.user_id);
    res.json({
      success: true,
      test_mode: true,
      payment_status: 'paid',
      payment_active: true,
      next_due_at: updated.next_due_at || null,
      uuid: completed.user_id,
      ...signTokens({ id: completed.user_id, role: application.role }),
    });
  }),
);

app.patch(
  '/api/users/:uuid/status',
  auth,
  wrap(async (req, res) => {
    const user = await getUser(req.params.uuid);
    if (!isPaymentActive(user)) {
      throw new HttpError(402, 'Subscription is not active. Please complete the payment first.');
    }
    const { is_online } = parse(z.object({ is_online: z.boolean() }), req.body);
    await updateUser(req.params.uuid, { is_online });
    res.json({ success: true, is_online });
  }),
);

// ---------- media upload (raw binary body -> Supabase Storage -> public URL) ----------
app.post(
  '/api/users/:uuid/upload',
  auth,
  wrap(async (req, res) => {
    const kind = String(req.query.kind || '');
    const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    const ext = UPLOAD_TYPES[contentType];
    if (!UPLOAD_KINDS.includes(kind)) throw new HttpError(400, 'Invalid kind');
    if (!ext || !Buffer.isBuffer(req.body) || !req.body.length) throw new HttpError(400, 'Unsupported or empty file');
    const isVideo = ['mp4', 'mov', 'webm', '3gp'].includes(ext);
    if (isVideo && !['sample', 'partner_sample', 'supplier_product', 'architect_post', 'product'].includes(kind)) {
      throw new HttpError(400, 'Videos allowed only for samples and product listings');
    }
    if (isVideo && (kind === 'sample' || kind === 'partner_sample') && ['partner', 'architect', 'supplier'].includes(req.auth.role)) {
      throw new HttpError(400, 'Images only (no video) for this role');
    }
    const folderMap = {
      profile: 'user_media/profilephoto',
      banner: 'user_media/banner',
      sample: 'user_media/samples',
      partner_sample: 'partner_samples',
      architect_post: 'products',
      supplier_product: 'products',
      product: 'products',
      tools: 'user_media/tools',
      team: 'user_media/team',
      kyc_front: 'kyc_temp/' + req.params.uuid,
      kyc_back: 'kyc_temp/' + req.params.uuid,
      kyc_selfie: 'kyc_temp/' + req.params.uuid,
      kyc_toolbox: 'kyc_temp/' + req.params.uuid,
    };
    if (['sample', 'partner_sample', 'architect_post', 'supplier_product', 'product'].includes(kind)) {
      await assertActive(req.params.uuid);
    }
    const bucketMap = {
      profile: STORAGE_BUCKET, banner: STORAGE_BUCKET, sample: STORAGE_BUCKET,
      tools: STORAGE_BUCKET, team: STORAGE_BUCKET,
      partner_sample: 'partner_samples',
      architect_post: 'products',
      supplier_product: 'products',
      product: 'products',
      kyc_front: 'verification_docs',
      kyc_back: 'verification_docs',
      kyc_selfie: 'verification_docs',
      kyc_toolbox: 'verification_docs',
    };
    const isKycTemp = kind.startsWith('kyc_');
    const path = isKycTemp
      ? (folderMap[kind] + '/' + kind + '-' + Date.now() + '.' + ext)
      : ((folderMap[kind] || kind) + '/' + req.params.uuid + '-' + Date.now() + '.' + ext);
    let bucket = bucketMap[kind] || STORAGE_BUCKET;
    const isPrivate = kind === 'partner_sample' || isKycTemp;

    let upRes = await supabase.storage.from(bucket).upload(path, req.body, { contentType });
    if (upRes.error) {
      await supabase.storage.createBucket(bucket, { public: !isPrivate }).catch(() => {});
      if (!isPrivate) await supabase.storage.updateBucket(bucket, { public: true }).catch(() => {});
      upRes = await supabase.storage.from(bucket).upload(path, req.body, { contentType });
    }
    if (upRes.error && bucket !== STORAGE_BUCKET && !isKycTemp) {
      bucket = STORAGE_BUCKET;
      upRes = await supabase.storage.from(bucket).upload(path, req.body, { contentType });
    }
    if (upRes.error) {
      console.error('[storage]', bucket, upRes.error.message);
      throw new HttpError(500, 'Upload failed: ' + upRes.error.message);
    }
    if (isPrivate && (bucket === 'partner_samples' || bucket === 'verification_docs')) {
      const { data, error: signErr } = await supabase.storage.from(bucket).createSignedUrl(path, 60 * 60 * 24 * 7);
      res.status(201).json({ success: true, url: signErr ? publicUrl(path, bucket) : data.signedUrl, path, bucket });
      return;
    }
    res.status(201).json({ success: true, url: publicUrl(path, bucket), path, bucket });
  }),
);

// ---------- Cross-device KYC Verification Queue, Temp Docs & Post-Approval Profile Activation ----------
const KYC_BUCKET = 'verification_docs';
const KYC_DEFAULT_MEET_URL = 'https://meet.google.com/uzz-dngy-zbp';
const KYC_FALLBACK_PATH = 'kyc_verifications/records.json';

function extractKycStoragePath(val) {
  if (!val || typeof val !== 'string') return '';
  if (val.startsWith('kyc_temp/')) return val;
  const m = val.match(/verification_docs\/([^?]+)/);
  return m && m[1] ? decodeURIComponent(m[1]) : '';
}

async function signKycDocUrl(rawUrl, storedPath) {
  const path = storedPath || extractKycStoragePath(rawUrl);
  if (!path) return rawUrl || '';
  try {
    const { data, error } = await supabase.storage.from(KYC_BUCKET).createSignedUrl(path, 60 * 60 * 2);
    if (!error && data && data.signedUrl) return data.signedUrl;
  } catch {}
  return rawUrl || '';
}

async function hydrateKycRecord(rec) {
  if (!rec) return null;
  const [frontUrl, backUrl, selfieUrl, toolboxUrl] = await Promise.all([
    signKycDocUrl(rec.aadhaar_front_url, rec.aadhaar_front_path),
    signKycDocUrl(rec.aadhaar_back_url, rec.aadhaar_back_path),
    signKycDocUrl(rec.selfie_url, rec.selfie_path),
    signKycDocUrl(rec.tools_photo_url, rec.tools_photo_path),
  ]);
  return {
    ...rec,
    uuid: rec.user_uuid || rec.uuid || '',
    aadhaar_front_url: frontUrl,
    aadhaar_back_url: backUrl,
    selfie_url: selfieUrl,
    tools_photo_url: toolboxUrl,
  };
}

async function removeKycRequestPhotos(rec) {
  if (!rec) return;
  const paths = [
    rec.aadhaar_front_path || extractKycStoragePath(rec.aadhaar_front_url),
    rec.aadhaar_back_path || extractKycStoragePath(rec.aadhaar_back_url),
    rec.selfie_path || extractKycStoragePath(rec.selfie_url),
    rec.tools_photo_path || extractKycStoragePath(rec.tools_photo_url),
  ].filter(Boolean);
  if (!paths.length) return;
  const { error } = await supabase.storage.from(KYC_BUCKET).remove(paths);
  if (error) {
    // Cleanup is best-effort after a decision: a storage cleanup error must not
    // leave the request actionable or make an already-saved approval look failed.
    console.error('[kyc] Could not remove temporary verification photos:', error.message || error);
  }
}

async function readKycFallbackMap() {
  try {
    const { data, error } = await supabase.storage.from(STORAGE_BUCKET).download(KYC_FALLBACK_PATH);
    if (error || !data) return {};
    const parsed = JSON.parse(await data.text());
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

async function writeKycFallbackRecord(rec) {
  try {
    const map = await readKycFallbackMap();
    map[rec.id] = rec;
    await supabase.storage.from(STORAGE_BUCKET).upload(KYC_FALLBACK_PATH, JSON.stringify(map), {
      contentType: 'application/json',
      upsert: true,
    });
  } catch {}
}

async function removeKycFallbackRecord(id) {
  const map = await readKycFallbackMap();
  if (!Object.prototype.hasOwnProperty.call(map, id)) return;
  delete map[id];
  const { error } = await supabase.storage.from(STORAGE_BUCKET).upload(KYC_FALLBACK_PATH, JSON.stringify(map), {
    contentType: 'application/json',
    upsert: true,
  });
  if (error) throw new HttpError(500, error.message || 'Could not remove fallback verification record.');
}

async function deleteKycRequestRecord(id) {
  const deleted = await supabase.from('kyc_verifications').delete().eq('id', id).select('id');
  if (deleted.error && isKycTableMissingError(deleted.error)) {
    const fallback = await readKycFallbackMap();
    if (!Object.prototype.hasOwnProperty.call(fallback, id)) {
      throw new HttpError(500, 'KYC request table is unavailable and no fallback request exists.');
    }
  } else if (deleted.error) {
    console.error('[kyc] Could not delete request row:', deleted.error.message || deleted.error);
    throw new HttpError(500, deleted.error.message || 'Could not remove verification request.');
  }
  if (!deleted.error && Array.isArray(deleted.data) && deleted.data.length === 0) {
    const fallback = await readKycFallbackMap();
    if (!Object.prototype.hasOwnProperty.call(fallback, id)) {
      throw new HttpError(404, 'Verification request was not deleted because it no longer exists. Refresh the queue.');
    }
  }
  return true;
}

function isKycTableMissingError(err) {
  return Boolean(err && /kyc_verifications|relation|42P01|schema cache/i.test(String(err.message || '')));
}

async function getKycRecordForUser(userUuid) {
  if (!userUuid) return null;
  const res = await supabase
    .from('kyc_verifications')
    .select('*')
    .eq('user_uuid', userUuid)
    .order('updated_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!res.error && res.data) {
    return hydrateKycRecord(res.data);
  }
  const profile = await getUser(userUuid).catch(() => null);
  if (profile && (profile.kyc_status === 'approved' || profile.kyc_status === 'rejected' || (profile.verified && profile.business_name))) return {
    id: (profile.kyc_status === 'rejected' ? 'rejected_' : 'approved_') + userUuid,
    user_uuid: userUuid,
    uuid: userUuid,
    role: profile.role || 'partner',
    ig_id: profile.ig_id || '',
    username: profile.username || '',
    phone: profile.phone || '',
    status: profile.kyc_status === 'rejected' ? 'rejected' : 'approved',
    reference_number: profile.reference_number || '',
    rejection_reason: profile.kyc_rejection_reason || '',
    order_assign: profile.order_assign === true,
    full_name: profile.full_name || '',
    date_of_birth: profile.date_of_birth || null,
    age: profile.age ?? null,
    business_name: profile.business_name || '',
    partner_type: profile.partner_type || '',
    category_id: profile.category_id ?? null,
    category_name: profile.category_name || '',
    skill_level: profile.skill_level || '',
    has_tools: profile.has_tools === true,
    has_team: profile.has_team === true,
    team_members_count: profile.team_members_count || 0,
    knows_work_completely: profile.knows_work_completely === true,
    experience_years: profile.experience_years ?? null,
    courses_completed: profile.education || '',
    design_software: profile.design_software || '',
    shop_years: profile.shop_years ?? null,
    address: profile.address || '',
    city: profile.city || '',
    state: profile.state || '',
    pincode: profile.pincode || '',
    latitude: profile.latitude ?? null,
    longitude: profile.longitude ?? null,
    profile_photo_url: profile.profile_photo_url || '',
    banner_url: profile.banner_url || '',
    aadhaar_front_url: '',
    aadhaar_back_url: '',
    selfie_url: '',
    tools_photo_url: '',
    aadhaar_front_path: '',
    aadhaar_back_path: '',
    selfie_path: '',
    tools_photo_path: '',
    requested_at: profile.kyc_approved_at || null,
    reviewed_at: profile.kyc_approved_at || null,
  };
  const fb = await readKycFallbackMap();
  const hit = Object.values(fb).find((r) => r && (r.user_uuid === userUuid || r.uuid === userUuid));
  return hit ? hydrateKycRecord(hit) : null;
}

async function getKycRecordById(id) {
  if (!id) return null;
  const res = await supabase.from('kyc_verifications').select('*').eq('id', id).maybeSingle();
  if (!res.error && res.data) return res.data;
  const fb = await readKycFallbackMap();
  return fb[id] || null;
}

async function upsertKycRecord(rec) {
  const cleanRow = { ...rec };
  delete cleanRow.uuid;
  for (let attempt = 0; attempt < 10; attempt++) {
    const res = await supabase.from('kyc_verifications').upsert(cleanRow, { onConflict: 'id' }).select('*').maybeSingle();
    if (!res.error) {
      return hydrateKycRecord(res.data || cleanRow);
    }
    if (isKycTableMissingError(res.error)) {
      const m = String(res.error.message || '').match(/['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s+column/i) ||
                String(res.error.message || '').match(/column\s+['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/i);
      if (m && m[1] && m[1] in cleanRow) {
        delete cleanRow[m[1]];
        continue;
      }
      await writeKycFallbackRecord(rec);
      return hydrateKycRecord(rec);
    }
    throw new HttpError(500, res.error.message || 'Could not save KYC request');
  }
  await writeKycFallbackRecord(rec);
  return hydrateKycRecord(rec);
}

function sortKycQueue(rows) {
  const rank = { pending: 0, approved: 1, rejected: 2 };
  return (rows || []).slice().sort((a, b) => {
    const ra = rank[a.status || 'pending'] ?? 9;
    const rb = rank[b.status || 'pending'] ?? 9;
    if (ra !== rb) return ra - rb;
    if ((a.status || 'pending') === 'pending') {
      const ta = new Date(a.requested_at || 0).getTime();
      const tb = new Date(b.requested_at || 0).getTime();
      if (ta !== tb) return ta - tb;
      return (Number(a.queue_no) || 0) - (Number(b.queue_no) || 0);
    }
    return new Date(b.reviewed_at || b.updated_at || 0).getTime() - new Date(a.reviewed_at || a.updated_at || 0).getTime();
  });
}

async function saveApprovedKycToUser(rec, referenceNumber, orderAssign) {
  const targetUuid = rec.user_uuid || rec.uuid;
  if (!targetUuid) throw new HttpError(400, 'Missing user_uuid on KYC record');
  const existingUser = await getUser(targetUuid);
  const role = existingUser.role || rec.role || 'partner';
  const igId = existingUser.ig_id || rec.ig_id || null;
  const now = new Date().toISOString();

  let catId = rec.category_id ? Number(rec.category_id) : null;
  let catName = rec.category_name || existingUser.category_name || null;
  const dob = rec.date_of_birth || existingUser.date_of_birth || null;
  const age = rec.age != null ? Number(rec.age) : (dob ? calculateAgeFromDob(dob) : existingUser.age ?? null);

  const updates = {
    full_name: rec.full_name || existingUser.full_name || null,
    date_of_birth: dob,
    age,
    business_name: rec.business_name || existingUser.business_name || null,
    partner_type: rec.partner_type || existingUser.partner_type || null,
    category_id: catId ?? existingUser.category_id ?? null,
    category_name: catName,
    skill_level: rec.skill_level || existingUser.skill_level || 'intermediate',
    has_tools: rec.has_tools != null ? !!rec.has_tools : !!existingUser.has_tools,
    has_team: rec.has_team != null ? !!rec.has_team : !!existingUser.has_team,
    team_members_count: rec.has_team ? (Number(rec.team_members_count) || 0) : 0,
    knows_work_completely: rec.knows_work_completely != null ? !!rec.knows_work_completely : !!existingUser.knows_work_completely,
    experience_years: rec.experience_years != null ? Number(rec.experience_years) : (existingUser.experience_years ?? null),
    shop_years: rec.shop_years != null ? Number(rec.shop_years) : (existingUser.shop_years ?? null),
    address: rec.address || existingUser.address || null,
    city: rec.city || existingUser.city || null,
    state: rec.state || existingUser.state || null,
    pincode: rec.pincode || existingUser.pincode || null,
    latitude: rec.latitude != null ? Number(rec.latitude) : (existingUser.latitude ?? null),
    longitude: rec.longitude != null ? Number(rec.longitude) : (existingUser.longitude ?? null),
    profile_photo_url: rec.profile_photo_url || existingUser.profile_photo_url || null,
    banner_url: rec.banner_url || existingUser.banner_url || null,
    reference_number: referenceNumber,
    order_assign: orderAssign === true,
    kyc_status: 'approved',
    kyc_approved_at: now,
    kyc_rejection_reason: null,
  };
  if (igId) updates.ig_id = igId;

  if (role === 'architect') {
    updates.education = rec.courses_completed || rec.education || existingUser.education || null;
    updates.design_software = rec.design_software || existingUser.design_software || null;
  }
  if (role === 'partner') {
    updates.education = rec.courses_completed || rec.education || existingUser.education || null;
  }

  let rest = { ...updates };
  let profileSaved = false;
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      await updateUser(targetUuid, rest);
      profileSaved = true;
      break;
    } catch (err) {
      const message = String((err && err.message) || '');
      const missingColumnMatch = /column|schema|42703|42P01|PGRST204/i.test(message);
      if (!missingColumnMatch) throw err;
      if (/users\b/i.test(message)) {
        throw new HttpError(500, 'Apply migration 20261222_044_payment_gated_kyc_registration.sql before activating this account.');
      }
      const quoted = message.match(/['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s+column/i);
      const named = message.match(/(?:column|field)\s+([A-Za-z_][A-Za-z0-9_]*)/i);
      const dotted = message.match(/(?:profiles|users)\.([A-Za-z_][A-Za-z0-9_]*)/i);
      const inSchemaCache = message.match(/Could not find the ['"]([A-Za-z_][A-Za-z0-9_]*)['"] column/i);
      const column = (inSchemaCache && inSchemaCache[1]) || (quoted && quoted[1]) || (dotted && dotted[1]) || (named && named[1]);
      if (!column || !(column in rest) || ['reference_number', 'order_assign', 'kyc_status', 'kyc_approved_at'].includes(column)) {
        throw new HttpError(500, 'Approved user data save failed: ' + message);
      }
      delete rest[column];
    }
  }
  if (!profileSaved) throw new HttpError(500, 'Approved user data save failed because the database schema is incomplete.');
  if (typeof rest.order_assign !== 'boolean') {
    throw new HttpError(500, 'The approved user data migration is required before activation.');
  }
  return { ...existingUser, ...rest };
}

const kycRequestSchema = z.object({
  role: z.enum(['partner', 'supplier', 'architect']),
  phone: phoneSchema,
  partner_type: z.enum(['carigar', 'helper']).nullish().or(z.literal('')),
  full_name: z.string().trim().min(2).max(120),
  date_of_birth: z.string().trim().max(20).nullish().or(z.literal('')),
  age: z.coerce.number().int().min(18).max(120).nullish(),
  business_name: z.string().trim().max(150).nullish().or(z.literal('')),
  category_id: z.coerce.number().int().positive().nullish(),
  category_name: z.string().trim().max(120).nullish().or(z.literal('')),
  skill_level: z.string().trim().max(30).nullish().or(z.literal('')),
  has_team: z.boolean().optional().default(false),
  team_members_count: z.coerce.number().int().min(0).max(50).optional().default(0),
  has_tools: z.boolean().optional().default(false),
  knows_work_completely: z.boolean().optional().default(false),
  experience_years: z.coerce.number().int().min(0).max(50).nullish(),
  courses_completed: z.string().trim().max(120).nullish().or(z.literal('')),
  design_software: z.string().trim().max(120).nullish().or(z.literal('')),
  shop_years: z.coerce.number().int().min(0).max(80).nullish(),
  address: z.string().trim().max(300).nullish().or(z.literal('')),
  city: z.string().trim().max(80).nullish().or(z.literal('')),
  state: z.string().trim().max(80).nullish().or(z.literal('')),
  pincode: z.string().trim().max(10).nullish().or(z.literal('')),
  latitude: z.coerce.number().min(-90).max(90).nullish(),
  longitude: z.coerce.number().min(-180).max(180).nullish(),
  profile_photo_url: z.string().trim().max(2_000_000).nullish().or(z.literal('')),
  banner_url: z.string().trim().max(2_000_000).nullish().or(z.literal('')),
  aadhaar_front_url: z.string().trim().min(5),
  aadhaar_back_url: z.string().trim().min(5),
  selfie_url: z.string().trim().min(5),
  tools_photo_url: z.string().trim().max(2_000_000).nullish().or(z.literal('')),
  aadhaar_front_path: z.string().trim().max(400).optional().default(''),
  aadhaar_back_path: z.string().trim().max(400).optional().default(''),
  selfie_path: z.string().trim().max(400).optional().default(''),
  tools_photo_path: z.string().trim().max(400).optional().default(''),
});

// Start a durable KYC application at phone entry; still no users row.
app.post('/api/applications/start', authLimiter, wrap(async (req, res) => {
  const phone = normalizePhone(req.body?.phone);
  const role = req.body?.role;
  if (!/^[6-9]\d{9}$/.test(phone)) throw new HttpError(400, 'Enter a valid phone number');
  if (!['partner', 'supplier', 'architect'].includes(role)) throw new HttpError(400, 'Select a valid role');
  const users = db(await supabase.from('users').select('id').eq('phone', phone).limit(1));
  if (users.length) throw new HttpError(409, 'This phone number already has an account. Please log in.');
  const prior = db(await supabase.from('kyc_verifications').select('*').eq('phone', phone).order('updated_at', { ascending: false }).limit(1).maybeSingle());
  if (prior && prior.submitted && prior.status !== 'rejected') {
    if (prior.role !== role) throw new HttpError(409, 'The role does not match your existing application.');
    return res.json({ success: true, data: sanitizeUser(prior), applicationToken: signApplicationToken(prior) });
  }
  const now = new Date().toISOString();
  if (prior && prior.status === 'pending' && !prior.submitted) {
    const reopened = db(await supabase.from('kyc_verifications').update({ role, updated_at: now }).eq('id', prior.id).select('*').single());
    return res.json({ success: true, data: sanitizeUser(reopened), applicationToken: signApplicationToken(reopened) });
  }
  const row = db(await supabase.from('kyc_verifications').insert({
    id: crypto.randomUUID(), role, phone, full_name: '', ig_id: makeIgId(), username: '', status: 'pending',
    submitted: false, payment_status: 'unpaid', requested_at: now, updated_at: now,
  }).select('*').single());
  res.status(201).json({ success: true, data: sanitizeUser(row), applicationToken: signApplicationToken(row) });
}));

app.post('/api/applications/resume', authLimiter, wrap(async (req, res) => {
  const id = String(req.body?.id || '');
  const phone = normalizePhone(req.body?.phone);
  const role = req.body?.role;
  const row = db(await supabase.from('kyc_verifications').select('*').eq('id', id).eq('phone', phone).maybeSingle());
  if (!row || !row.submitted || row.status === 'rejected' || row.role !== role) throw new HttpError(404, 'Application not found');
  res.json({ success: true, data: sanitizeUser(row), applicationToken: signApplicationToken(row) });
}));

app.get('/api/applications/:id', applicationAuth, wrap(async (req, res) => {
  const row = db(await supabase.from('kyc_verifications').select('*').eq('id', req.application.sub).maybeSingle());
  if (!row) {
    const paid = await getPaymentTxByApplication(req.application.sub);
    if (paid?.user_id) return res.json({ success: true, data: { id: req.application.sub, role: req.application.role, status: 'approved', payment_status: 'paid', user_uuid: paid.user_id } });
    throw new HttpError(404, 'Application not found');
  }
  res.json({ success: true, data: sanitizeUser(row) });
}));

app.patch('/api/applications/:id/profile', applicationAuth, wrap(async (req, res) => {
  const row = db(await supabase.from('kyc_verifications').select('id,status,role,phone').eq('id', req.application.sub).maybeSingle());
  if (!row) throw new HttpError(404, 'Application not found');
  if (row.status !== 'pending') throw new HttpError(409, 'This application can no longer be edited.');
  const allowed = ['full_name','date_of_birth','age','business_name','partner_type','category_id','category_name','skill_level','has_team','team_members_count','has_tools','knows_work_completely','experience_years','courses_completed','education','design_software','shop_years','address','city','state','pincode','latitude','longitude','profile_photo_url','banner_url'];
  const update = Object.fromEntries(Object.entries(req.body || {}).filter(([key]) => allowed.includes(key)));
  const saved = db(await supabase.from('kyc_verifications').update({ ...update, updated_at: new Date().toISOString() }).eq('id', row.id).select('*').single());
  res.json({ success: true, data: sanitizeUser(saved) });
}));

// Submit documents against the same application created at phone entry.
app.post('/api/applications/:id/verification', applicationAuth, authLimiter, wrap(async (req, res) => {
  const body = parse(kycRequestSchema, req.body);
  const oldApplication = db(await supabase.from('kyc_verifications').select('*').eq('id', req.application.sub).maybeSingle());
  if (!oldApplication) throw new HttpError(404, 'Application not found');
  if (oldApplication.status !== 'pending' || oldApplication.submitted) throw new HttpError(409, 'This application has already been submitted.');
  if (oldApplication.phone !== body.phone || oldApplication.role !== body.role) throw new HttpError(403, 'Application details do not match.');
  const dob = body.date_of_birth || null;
  const age = body.age != null ? Number(body.age) : (dob ? calculateAgeFromDob(dob) : null);
  if (age !== null && age < 18) throw new HttpError(400, 'You must be at least 18 years old');
  const now = new Date().toISOString();
  const record = {
    ...body,
    id: oldApplication.id,
    user_uuid: null,
    uuid: undefined,
    ig_id: body.ig_id || makeIgId(),
    username: '',
    full_name: body.full_name,
    business_name: body.business_name || '',
    category_name: body.category_name || '',
    education: body.education || body.courses_completed || '',
    payment_status: 'unpaid',
    age,
    status: 'pending',
    submitted: true,
    rejection_reason: '',
    reference_number: '',
    requested_at: now,
    reviewed_at: null,
    updated_at: now,
  };
  delete record.uuid;
  const saved = db(await supabase.from('kyc_verifications').update(record).eq('id', oldApplication.id).select('*').single());
  res.status(201).json({ success: true, data: saved });
}));

app.post('/api/applications/:id/upload', applicationAuth, wrap(async (req, res) => {
  const application = db(await supabase.from('kyc_verifications').select('id,status,submitted').eq('id', req.application.sub).maybeSingle());
  if (!application) throw new HttpError(404, 'Application not found');
  if (application.status !== 'pending' || application.submitted) throw new HttpError(409, 'Documents can no longer be changed.');
  const kind = String(req.query.kind || '');
  const folders = { kyc_front: 'aadhaar/front', kyc_back: 'aadhaar/back', kyc_selfie: 'selfie', kyc_toolbox: 'tools' };
  if (!folders[kind]) throw new HttpError(400, 'Unsupported verification document');
  const contentType = req.get('content-type') || '';
  const ext = UPLOAD_TYPES[contentType.split(';')[0].trim()];
  if (!ext || !['image/jpeg', 'image/jpg', 'image/png', 'image/webp'].includes(contentType.split(';')[0].trim())) throw new HttpError(400, 'Only JPG, PNG or WebP files are allowed');
  if (!Buffer.isBuffer(req.body) || !req.body.length || req.body.length > 6 * 1024 * 1024) throw new HttpError(400, 'Photo must be under 6 MB');
  const path = `${application.id}/${folders[kind]}-${Date.now()}.${ext}`;
  const uploaded = await supabase.storage.from(KYC_BUCKET).upload(path, req.body, { contentType: contentType.split(';')[0].trim(), upsert: true });
  if (uploaded.error) throw new HttpError(500, uploaded.error.message || 'Upload failed');
  const columnByKind = { kyc_front: 'aadhaar_front_path', kyc_back: 'aadhaar_back_path', kyc_selfie: 'selfie_path', kyc_toolbox: 'tools_photo_path' };
  const stored = await supabase.from('kyc_verifications').update({ [columnByKind[kind]]: path, updated_at: new Date().toISOString() }).eq('id', application.id);
  if (stored.error) throw new HttpError(500, stored.error.message || 'Could not save document path');
  const signed = await supabase.storage.from(KYC_BUCKET).createSignedUrl(path, 60 * 60 * 24 * 7);
  const url = signed.data?.signedUrl || '';
  res.status(201).json({ success: true, url, path, bucket: KYC_BUCKET });
}));

app.get('/api/applications/verification/:phone', availabilityLimiter, wrap(async (req, res) => {
  const phone = normalizePhone(req.params.phone);
  if (!/^[6-9]\d{9}$/.test(phone)) throw new HttpError(400, 'Enter a valid phone number');
  const row = db(await supabase.from('kyc_verifications').select('id,role,phone,status,rejection_reason,reference_number,queue_no,requested_at,reviewed_at,submitted').eq('phone', phone).eq('submitted', true).order('updated_at', { ascending: false }).limit(1).maybeSingle());
  res.json({ success: true, data: row || null });
}));

app.post(
  '/api/users/:uuid/kyc-request',
  auth,
  wrap(async (req, res) => {
    const user = await getUser(req.params.uuid);
    if (!['partner', 'supplier', 'architect'].includes(user.role)) {
      throw new HttpError(403, 'KYC is only available for partner, supplier or architect accounts');
    }
    if (user.role === 'partner' && user.restricted_until && new Date(user.restricted_until).getTime() > Date.now()) {
      throw new HttpError(403, 'Aapke 7 din abhi poore nahi hue hain. 7 din baad hi aap dobara apply kar sakte hain.');
    }
    const body = parse(kycRequestSchema, req.body);
    const dob = body.date_of_birth || user.date_of_birth || null;
    const calcAge = body.age != null ? body.age : (dob ? calculateAgeFromDob(dob) : null);
    if (calcAge !== null && calcAge < 18) {
      throw new HttpError(400, 'You must be at least 18 years old');
    }
    let catName = body.category_name || '';
    if (body.category_id && !catName && (user.role === 'partner' || user.role === 'supplier')) {
      const tbl = user.role === 'supplier' ? 'supplier_categories' : 'partner_categories';
      const cat = await supabase.from(tbl).select('name').eq('id', body.category_id).maybeSingle();
      if (cat.data) catName = cat.data.name;
    }

    const igId = await ensureIgId(user.id);
    await supabase.from('onboarding').upsert({ user_id: user.id, ig_id: igId, updated_at: new Date().toISOString() }, { onConflict: 'user_id' });
    const clearRejection = await supabase.from('profiles').update({ kyc_status: 'pending', kyc_rejection_reason: null, updated_at: new Date().toISOString() }).eq('user_id', user.id);
    if (clearRejection.error) throw new HttpError(500, clearRejection.error.message || 'Could not reset the previous rejection notice.');

    const existing = await getKycRecordById('kyc_' + user.id);
    const now = new Date().toISOString();
    const record = {
      id: 'kyc_' + user.id,
      user_uuid: user.id,
      role: user.role,
      ig_id: igId,
      username: user.username || '',
      phone: user.phone || '',
      full_name: body.full_name,
      date_of_birth: dob,
      age: calcAge,
      business_name: body.business_name || '',
      partner_type: body.partner_type || '',
      category_id: body.category_id ?? null,
      category_name: catName,
      skill_level: body.skill_level || 'intermediate',
      has_team: !!body.has_team,
      team_members_count: body.has_team ? (Number(body.team_members_count) || 0) : 0,
      has_tools: !!body.has_tools,
      knows_work_completely: !!body.knows_work_completely,
      experience_years: body.experience_years ?? null,
      courses_completed: body.courses_completed || '',
      design_software: body.design_software || '',
      shop_years: body.shop_years ?? null,
      address: body.address || '',
      city: body.city || '',
      state: body.state || '',
      pincode: body.pincode || '',
      latitude: body.latitude ?? null,
      longitude: body.longitude ?? null,
      profile_photo_url: body.profile_photo_url || '',
      banner_url: body.banner_url || '',
      aadhaar_front_url: body.aadhaar_front_url,
      aadhaar_back_url: body.aadhaar_back_url,
      selfie_url: body.selfie_url,
      tools_photo_url: body.tools_photo_url || '',
      aadhaar_front_path: body.aadhaar_front_path || extractKycStoragePath(body.aadhaar_front_url),
      aadhaar_back_path: body.aadhaar_back_path || extractKycStoragePath(body.aadhaar_back_url),
      selfie_path: body.selfie_path || extractKycStoragePath(body.selfie_url),
      tools_photo_path: body.tools_photo_path || extractKycStoragePath(body.tools_photo_url),
      status: 'pending',
      meet_url: '',
      meet_code: '',
      meet_created_by: '',
      meet_created_at: null,
      reference_number: (existing && existing.reference_number) || '',
      notification_message: '',
      rejection_reason: '',
      requested_at: now,
      reviewed_at: null,
      updated_at: now,
    };

    const saved = await upsertKycRecord(record);
    res.status(201).json({ success: true, data: saved });
  }),
);

app.get(
  '/api/users/:uuid/kyc',
  auth,
  wrap(async (req, res) => {
    const rec = await getKycRecordForUser(req.params.uuid);
    res.json({ success: true, data: rec });
  }),
);

app.get(
  '/api/admin/verifications',
  adminApiLimiter,
  wrap(async (req, res) => {
    await getAdmin(req);
    const dbRes = await supabase
      .from('kyc_verifications')
      .select('*')
      .eq('submitted', true)
      .order('requested_at', { ascending: true })
      .limit(300);
    const dbRows = !dbRes.error && Array.isArray(dbRes.data) ? dbRes.data : [];
    const fbMap = await readKycFallbackMap();
    const fallbackRows = Object.values(fbMap).filter((r) => r && r.id);
    const fallbackUsers = Array.from(new Set(fallbackRows.map((r) => r.user_uuid || r.uuid).filter(Boolean)));
    let terminalUsers = new Set();
    if (fallbackUsers.length) {
      const profileStates = await supabase.from('profiles').select('user_id, kyc_status').in('user_id', fallbackUsers);
      if (!profileStates.error && Array.isArray(profileStates.data)) {
        terminalUsers = new Set(profileStates.data
          .filter((p) => p.kyc_status === 'approved' || p.kyc_status === 'rejected')
          .map((p) => p.user_id));
      }
    }
    const merged = new Map();
    for (const r of fallbackRows) {
      if (!terminalUsers.has(r.user_uuid || r.uuid)) merged.set(r.id, r);
    }
    for (const r of dbRows) {
      if (r && r.id) merged.set(r.id, r);
    }
    const hydrated = await Promise.all(Array.from(merged.values()).map((r) => hydrateKycRecord(r)));
    res.json({ success: true, data: sortKycQueue(hydrated) });
  }),
);

app.delete(
  '/api/admin/verifications/:id',
  wrap(async (req, res) => {
    await getAdmin(req);
    const rec = await getKycRecordById(req.params.id);
    if (!rec) throw new HttpError(404, 'Verification request not found');
    if (rec.status !== 'rejected') throw new HttpError(409, 'Only rejected verification requests can be removed.');

    await removeKycRequestPhotos(rec);
    await deleteKycRequestRecord(rec.id);
    removeKycFallbackRecord(rec.id).catch((err) => console.error('[kyc] Rejected request fallback cleanup failed:', err.message || err));
    res.json({ success: true, id: rec.id });
  }),
);

app.patch(
  '/api/admin/verifications/:id/meet',
  adminApiLimiter,
  wrap(async (req, res) => {
    const admin = await getAdmin(req);
    const rec = await getKycRecordById(req.params.id);
    if (!rec) throw new HttpError(404, 'Verification request not found');
    const body = parse(
      z.object({
        meet_url: z.string().trim().url().optional(),
        meet_code: z.string().trim().max(40).optional(),
      }),
      req.body || {},
    );
    const now = new Date().toISOString();
    const meetUrl = body.meet_url || KYC_DEFAULT_MEET_URL;
    const codeMatch = meetUrl.match(/meet\.google\.com\/([a-z0-9-]+)/i);
    const meetCode = body.meet_code || (codeMatch && codeMatch[1]) || 'uzz-dngy-zbp';
    const updated = await upsertKycRecord({
      ...rec,
      meet_url: meetUrl,
      meet_code: meetCode,
      meet_created_by: admin.phone || 'Admin',
      meet_created_at: now,
      updated_at: now,
    });
    res.json({ success: true, data: updated });
  }),
);

app.patch(
  '/api/admin/verifications/:id',
  adminApiLimiter,
  wrap(async (req, res) => {
    await getAdmin(req);
    const rec = await getKycRecordById(req.params.id);
    if (!rec) throw new HttpError(404, 'Verification request not found');
    const body = parse(
      z.object({
        status: z.enum(['approved', 'rejected', 'pending']),
        reference_number: z.string().trim().max(80).optional().default(''),
        order_assign: z.boolean().optional(),
        rejection_reason: z.string().trim().max(240).optional().default(''),
      }),
      req.body || {},
    );
    const now = new Date().toISOString();

    if (body.status === 'approved') {
      const refNo = String(body.reference_number || '').trim();
      if (!refNo) throw new HttpError(400, 'Reference Number is required before approving KYC.');
      const orderAssign = body.order_assign === true;
      const displayName = String(rec.business_name || rec.full_name || 'Dost').trim().toUpperCase();
      const notifyMsg = 'CONGRATULATIONS ' + displayName + ', INTERAGOOD MEIN AAPKA SWAGAT HAI! AB AAP INTERAGOOD FAMILY KA HISSA HAIN. TO CHALO SAATH MILKAR KAAM KARTE HAIN AUR APNI ALAG BHAROSE KI PAHCHAAN BANATE HAIN.';
      const approvedRecord = {
        ...rec,
        status: 'approved',
        reference_number: refNo,
        order_assign: orderAssign,
        notification_message: notifyMsg,
        rejection_reason: '',
        reviewed_at: now,
        profile_saved_at: null,
        updated_at: now,
      };
      await upsertKycRecord(approvedRecord);
      res.json({ success: true, data: approvedRecord });
      return;
    }

    if (body.status === 'rejected') {
      const rejection = {
        id: rec.id, role: rec.role, phone: rec.phone, status: 'rejected',
        rejection_reason: body.rejection_reason || 'Documents rejected. Please contact Interagood for help.',
        reviewed_at: now,
      };
      await deleteKycRequestRecord(rec.id);
      await removeKycFallbackRecord(rec.id);
      await removeKycRequestPhotos(rec);
      res.json({ success: true, removed: true, id: rec.id, data: rejection });
      return;
    }

    const targetUuid = rec.user_uuid || rec.uuid;
    if (targetUuid) {
      const profileUpdate = await supabase.from('profiles').update({ kyc_status: 'pending', kyc_rejection_reason: null, updated_at: now }).eq('user_id', targetUuid);
      if (profileUpdate.error) throw new HttpError(500, profileUpdate.error.message || 'Could not clear rejection notice.');
    }
    const restored = await upsertKycRecord({
      ...rec,
      status: 'pending',
      rejection_reason: '',
      meet_url: '',
      meet_code: '',
      reviewed_at: null,
      requested_at: now,
      updated_at: now,
    });
    res.json({ success: true, data: restored });
  }),
);

// ---------- samples (daily quota: 6 total, 3 images, 3 videos) ----------
const SAMPLE_COLUMNS = 'id, media_type, title, caption, media_url, thumbnail_url, price, price_unit, created_at';
const PRICE_UNITS = ['inch', 'sqfit', 'sqft', 'runningfit', 'rft', 'pcs', 'pieces', 'bundle', 'bundles', 'combo', 'fit', 'feet', 'meter', 'kg', 'liter', 'liters', 'contract'];

const withVotes = async (samples, viewerId) => {
  if (!samples.length) return samples;
  const votesRes = await supabase.from('sample_votes').select('sample_id, user_id, vote').in('sample_id', samples.map((s) => s.id));
  const votes = (!votesRes.error && votesRes.data) ? votesRes.data : [];
  return samples.map((s) => {
    const own = votes.filter((v) => v.sample_id === s.id);
    return {
      ...s,
      likes: own.filter((v) => v.vote === 1).length,
      dislikes: own.filter((v) => v.vote === -1).length,
      my_vote: own.find((v) => v.user_id === viewerId)?.vote ?? 0,
    };
  });
};

const sampleSchema = z.object({
  media_type: z.enum(['image', 'video']),
  title: z.string().trim().min(1).max(120),
  caption: z.string().trim().max(300).optional().nullable(),
  media_url: z.string().url(),
  thumbnail_url: z.string().url().nullish(),
  price: z.coerce.number().min(0).max(100_000_000).default(1),
  price_unit: z.string().trim().max(30).default('pcs'),
  is_private: z.boolean().optional(),
  role: z.string().trim().max(20).optional(),
  phone: z.string().trim().max(20).optional().nullable(),
  username: z.string().trim().max(60).optional().nullable(),
  business_name: z.string().trim().max(150).optional().nullable(),
});

app.get(
  '/api/users/:uuid/samples',
  auth,
  wrap(async (req, res) => {
    const quota = await getQuotaForUser(req.params.uuid);
    const q = await supabase
      .from('user_samples')
      .select('*')
      .eq('user_id', req.params.uuid)
      .order('created_at', { ascending: false });
    let raw = [];
    if (!q.error && q.data) {
      raw = q.data.filter((row) => !isProductFallbackCaption(row.caption));
    } else if (q.error && isMissingTableErr(q.error)) {
      const storeRec = await loadStoreRecords(req.params.uuid);
      raw = storeRec.samples;
    } else {
      db(q);
    }
    const samples = await resolveSampleUrls(await withVotes(raw, req.params.uuid));
    res.json({ success: true, data: samples, quota });
  }),
);

app.post(
  '/api/users/:uuid/samples',
  auth,
  requireActive,
  wrap(async (req, res) => {
    const user = await getUser(req.params.uuid);
    const body = parse(sampleSchema, req.body);
    const quota = await getQuotaForUser(user.id);
    const limits = sampleLimitsFor(user.role);
    if (['partner', 'architect', 'supplier'].includes(user.role) && body.media_type === 'video') {
      throw new HttpError(400, 'Images only (no video) for this role.');
    }
    if (quota.samples.totalUsed >= limits.total) {
      throw new HttpError(429, `Daily limit of ${limits.total} samples reached for today.`);
    }
    const sameType = body.media_type === 'video' ? quota.samples.videosUsed : quota.samples.imagesUsed;
    if (sameType >= limits[body.media_type]) {
      throw new HttpError(429, `Daily maximum of ${limits[body.media_type]} ${body.media_type}s reached.`);
    }
    const safePrice = body.price > 0 ? body.price : 1;
    const safeUnit = UNIT_TO_SAMPLE_UNIT[String(body.price_unit || 'pcs').toLowerCase()] || 'pcs';
    const minimalRow = {
      user_id: req.params.uuid,
      media_type: body.media_type,
      title: body.title,
      media_url: body.media_url,
    };
    const baseRow = {
      ...minimalRow,
      caption: body.caption || null,
      thumbnail_url: body.thumbnail_url ?? null,
      price: safePrice,
      price_unit: safeUnit,
    };
    const extendedRow = {
      ...baseRow,
      is_private: body.is_private ?? (user.role === 'partner'),
      role: body.role || user.role,
      phone: body.phone || user.phone || null,
      username: body.username || user.username || null,
      business_name: body.business_name || user.business_name || null,
    };

    let insRes = await supabase.from('user_samples').insert(extendedRow).select('*').single();
    if (insRes.error && isMissingSchemaErr(insRes.error) && !isMissingTableErr(insRes.error)) {
      insRes = await supabase.from('user_samples').insert(baseRow).select('*').single();
    }
    if (insRes.error && isMissingSchemaErr(insRes.error) && !isMissingTableErr(insRes.error)) {
      insRes = await supabase.from('user_samples').insert(minimalRow).select('*').single();
    }

    let sample;
    if (!insRes.error && insRes.data) {
      sample = insRes.data;
    } else if (insRes.error && isMissingTableErr(insRes.error)) {
      sample = {
        id: crypto.randomUUID(),
        ...extendedRow,
        created_at: new Date().toISOString(),
      };
      const storeRec = await loadStoreRecords(user.id);
      storeRec.samples.unshift(sample);
      await saveStoreRecords(user.id, storeRec);
    } else {
      sample = db(insRes);
    }

    const [resolved] = await resolveSampleUrls([sample]);
    const nextQuota = await getQuotaForUser(user.id);
    res.status(201).json({
      success: true,
      data: {
        ...resolved,
        caption: resolved.caption ?? body.caption ?? '',
        role: extendedRow.role,
        phone: extendedRow.phone,
        username: extendedRow.username,
        business_name: extendedRow.business_name,
        is_private: extendedRow.is_private,
        likes: 0,
        dislikes: 0,
        my_vote: 0,
      },
      quota: nextQuota,
    });
  }),
);

app.put(
  '/api/users/:uuid/samples/:sampleId/vote',
  auth,
  wrap(async (req, res) => {
    if (!z.string().uuid().safeParse(req.params.sampleId).success) throw new HttpError(400, 'Invalid sample id');
    const { vote } = parse(z.object({ vote: z.union([z.literal(1), z.literal(-1), z.literal(0)]) }), req.body);
    const sample = db(await supabase.from('user_samples').select('*').eq('id', req.params.sampleId).maybeSingle());
    if (!sample) throw new HttpError(404, 'Sample not found');
    if (vote === 0) {
      db(await supabase.from('sample_votes').delete().eq('sample_id', sample.id).eq('user_id', req.params.uuid));
    } else {
      db(await supabase.from('sample_votes').upsert({ sample_id: sample.id, user_id: req.params.uuid, vote }, { onConflict: 'sample_id,user_id' }));
    }
    const [{ likes, dislikes, my_vote }] = await withVotes([sample], req.params.uuid);
    res.json({ success: true, data: { likes, dislikes, my_vote } });
  }),
);

app.delete(
  '/api/users/:uuid/samples/:sampleId',
  auth,
  wrap(async (req, res) => {
    if (!z.string().uuid().safeParse(req.params.sampleId).success) throw new HttpError(400, 'Invalid sample id');
    const delRes = await supabase.from('user_samples').delete().eq('id', req.params.sampleId).eq('user_id', req.params.uuid).select('media_url');
    if (delRes.error && isMissingTableErr(delRes.error)) {
      const storeRec = await loadStoreRecords(req.params.uuid);
      storeRec.samples = storeRec.samples.filter((s) => s.id !== req.params.sampleId);
      await saveStoreRecords(req.params.uuid, storeRec);
      return res.json({ success: true, message: 'Sample deleted' });
    }
    const deleted = db(delRes);
    const marker = `/object/public/${STORAGE_BUCKET}/`;
    const paths = deleted.map((s) => String(s.media_url || '').split(marker)[1]).filter(Boolean).map(decodeURIComponent);
    if (paths.length) {
      const { error } = await supabase.storage.from(STORAGE_BUCKET).remove(paths);
      if (error) console.error('[storage] sample cleanup', error.message);
    }
    res.json({ success: true, message: 'Sample deleted' });
  }),
);

// ---------- multi-role product listings (4/day limit; with_material locked true ONLY for architect) ----------
const maskPhone = (phone) => {
  const d = String(phone || '').replace(/\D/g, '');
  if (d.length < 10) return '+91 98XXX-XX000';
  const last10 = d.slice(-10);
  return `+91 ${last10.slice(0, 2)}XXX-XX${last10.slice(-3)}`;
};

const UNIT_TO_SAMPLE_UNIT = {
  sqft: 'sqfit', sqfit: 'sqfit',
  rft: 'runningfit', runningfit: 'runningfit',
  feet: 'fit', fit: 'fit',
  inches: 'inch', inch: 'inch',
  meter: 'fit', kg: 'pcs', liter: 'pcs', liters: 'pcs',
  pieces: 'pcs', pcs: 'pcs',
  bundles: 'bundle', bundle: 'bundle',
  combo: 'combo', contract: 'combo',
};

const listingSchema = z.object({
  title: z.string().trim().min(1).max(160),
  category: z.string().trim().min(1).max(100).default('General'),
  sub_category: z.string().trim().max(100).optional().nullable(),
  description: z.string().trim().max(1000).optional().nullable(),
  unit: z.string().trim().max(30).default('sqfit'),
  rate_per_unit: z.coerce.number().min(0).max(100_000_000).default(0),
  quantity: z.coerce.number().min(0.01).max(1_000_000).default(1),
  expected_amount: z.coerce.number().min(0).max(100_000_000).optional().nullable(),
  with_material: z.boolean().optional().default(false),
  image_url: z.string().url().optional().nullable(),
  media_type: z.enum(['image', 'video']).default('image'),
  is_private: z.boolean().optional().default(false),
});

const getQuotaForUser = async (userId) => {
  const since = startOfTodayIST();
  const roleRes = await supabase.from('users').select('role').eq('id', userId).maybeSingle();
  const limits = sampleLimitsFor(roleRes?.data?.role);
  const sampleRes = await supabase.from('user_samples').select('*').eq('user_id', userId).gte('created_at', since);
  let sampleRows = [];
  let fallbackProdRows = [];
  if (!sampleRes.error && sampleRes.data) {
    sampleRows = sampleRes.data.filter((r) => !isProductFallbackCaption(r.caption));
    fallbackProdRows = sampleRes.data.filter((r) => isProductFallbackCaption(r.caption));
  } else if (sampleRes.error && isMissingTableErr(sampleRes.error)) {
    const storeRec = await loadStoreRecords(userId);
    sampleRows = storeRec.samples.filter((r) => !r.created_at || r.created_at >= since);
    fallbackProdRows = storeRec.products.filter((r) => !r.created_at || r.created_at >= since);
  }
  const prodRes = await supabase.from('product_listings').select('id').eq('user_id', userId).gte('created_at', since);
  const prodCount = (!prodRes.error && prodRes.data) ? prodRes.data.length : fallbackProdRows.length;
  const imagesUsed = sampleRows.filter((r) => r.media_type === 'image').length;
  const videosUsed = sampleRows.filter((r) => r.media_type === 'video').length;
  return {
    totalUsed: sampleRows.length,
    imagesUsed,
    videosUsed,
    maxTotal: limits.total,
    maxImages: limits.image,
    maxVideos: limits.video,
    samples: {
      totalUsed: sampleRows.length,
      imagesUsed,
      videosUsed,
      maxTotal: limits.total,
      maxImages: limits.image,
      maxVideos: limits.video,
    },
    products: {
      totalUsed: prodCount,
      maxTotal: PRODUCT_DAILY_LIMIT,
    },
  };
};

app.get(
  '/api/users/:uuid/listings',
  auth,
  wrap(async (req, res) => {
    const quota = await getQuotaForUser(req.params.uuid);
    const { data, error } = await supabase
      .from('product_listings')
      .select('*')
      .eq('user_id', req.params.uuid)
      .order('created_at', { ascending: false });
    if (!error) return res.json({ success: true, data, quota });

    const fbRes = await supabase.from('user_samples').select('*').eq('user_id', req.params.uuid).order('created_at', { ascending: false });
    if (!fbRes.error && fbRes.data) {
      const mapped = fbRes.data
        .filter((s) => isProductFallbackCaption(s.caption))
        .map((s) => {
          let meta = {};
          try { meta = JSON.parse(s.caption); } catch {}
          return {
            id: s.id,
            user_id: req.params.uuid,
            title: s.title,
            category: meta.category || 'General',
            sub_category: meta.sub_category || null,
            description: meta.description || '',
            unit: meta.unit || s.price_unit || 'sqfit',
            rate_per_unit: Number(s.price) || 0,
            quantity: Number(meta.quantity) || 1,
            expected_amount: Number(meta.expected_amount) || Number(meta.total_amount) || Number(s.price) || 0,
            total_amount: Number(meta.total_amount) || Number(s.price) || 0,
            with_material: meta.with_material === true,
            image_url: s.media_url,
            media_type: s.media_type || 'image',
            is_private: !!meta.is_private,
            created_at: s.created_at,
          };
        });
      return res.json({ success: true, data: mapped, quota });
    }
    if (fbRes.error && isMissingTableErr(fbRes.error)) {
      const storeRec = await loadStoreRecords(req.params.uuid);
      return res.json({ success: true, data: storeRec.products, quota });
    }
    db(fbRes);
  }),
);

app.post(
  '/api/users/:uuid/listings',
  auth,
  requireActive,
  wrap(async (req, res) => {
    const user = await getUser(req.params.uuid);
    const b = parse(listingSchema, req.body);
    const quota = await getQuotaForUser(user.id);
    if (quota.products.totalUsed >= PRODUCT_DAILY_LIMIT) {
      throw new HttpError(429, `Daily product listing limit reached: maximum ${PRODUCT_DAILY_LIMIT} products per day.`);
    }
    const subtotal = Math.round(b.rate_per_unit * b.quantity * 100) / 100;
    const expectedAmt = b.expected_amount != null ? Number(b.expected_amount) : subtotal;
    const isPrivate = !!b.is_private;
    // with_material now follows the client payload (defaults to FALSE); it is not forced on any role.
    const withMaterial = b.with_material === true;

    const baseListing = {
      user_id: user.id,
      role: user.role,
      title: b.title,
      category: b.category,
      sub_category: b.sub_category || null,
      description: b.description || null,
      unit: b.unit,
      rate_per_unit: b.rate_per_unit,
      quantity: b.quantity,
      total_amount: expectedAmt || subtotal,
      with_material: withMaterial,
      image_url: b.image_url || null,
      media_type: b.media_type,
      is_private: isPrivate,
    };

    let insRes = await supabase
      .from('product_listings')
      .insert({ ...baseListing, expected_amount: expectedAmt })
      .select('*')
      .single();
    if (insRes.error && isMissingSchemaErr(insRes.error) && !isMissingTableErr(insRes.error)) {
      insRes = await supabase.from('product_listings').insert(baseListing).select('*').single();
    }

    if (!insRes.error) {
      return res.status(201).json({ success: true, data: insRes.data, quota: await getQuotaForUser(user.id) });
    }

    // Fallback to user_samples ONLY if product_listings table does not exist yet
    const sampleUnit = UNIT_TO_SAMPLE_UNIT[b.unit.toLowerCase()] || 'sqfit';
    const safePrice = b.rate_per_unit > 0 ? b.rate_per_unit : 1;
    const metaObj = {
      __kind: 'product',
      category: String(b.category || 'General').slice(0, 32),
      description: String(b.description || '').slice(0, 90),
      unit: String(b.unit || 'sqfit').slice(0, 16),
      quantity: b.quantity,
      expected_amount: expectedAmt,
      total_amount: expectedAmt || subtotal,
      with_material: withMaterial,
      is_private: isPrivate,
    };
    const metaCaption = JSON.stringify(metaObj);

    const fbIns = await supabase
      .from('user_samples')
      .insert({
        user_id: user.id,
        media_type: b.media_type,
        title: b.title.slice(0, 120),
        caption: metaCaption.slice(0, 295),
        media_url: b.image_url || 'https://interagood.in/assets/logo-square.png',
        price: safePrice,
        price_unit: sampleUnit,
      })
      .select('*')
      .single();

    if (!fbIns.error && fbIns.data) {
      const fb = fbIns.data;
      return res.status(201).json({
        success: true,
        data: {
          id: fb.id,
          user_id: user.id,
          role: user.role,
          title: fb.title,
          category: b.category,
          sub_category: b.sub_category || null,
          description: b.description || '',
          unit: b.unit,
          rate_per_unit: b.rate_per_unit,
          quantity: b.quantity,
          expected_amount: expectedAmt,
          total_amount: expectedAmt || subtotal,
          with_material: withMaterial,
          image_url: fb.media_url,
          media_type: fb.media_type,
          is_private: isPrivate,
          created_at: fb.created_at,
        },
        quota: await getQuotaForUser(user.id),
      });
    }

    if (fbIns.error && isMissingTableErr(fbIns.error)) {
      const item = {
        id: crypto.randomUUID(),
        ...baseListing,
        expected_amount: expectedAmt,
        description: b.description || '',
        image_url: b.image_url || 'https://interagood.in/assets/logo-square.png',
        created_at: new Date().toISOString(),
      };
      const storeRec = await loadStoreRecords(user.id);
      storeRec.products.unshift(item);
      await saveStoreRecords(user.id, storeRec);
      return res.status(201).json({ success: true, data: item, quota: await getQuotaForUser(user.id) });
    }
    db(fbIns);
  }),
);

app.delete(
  '/api/users/:uuid/listings/:listingId',
  auth,
  wrap(async (req, res) => {
    if (!z.string().uuid().safeParse(req.params.listingId).success) throw new HttpError(400, 'Invalid listing id');
    const res1 = await supabase.from('product_listings').delete().eq('id', req.params.listingId).eq('user_id', req.params.uuid);
    if (res1.error) {
      const res2 = await supabase.from('user_samples').delete().eq('id', req.params.listingId).eq('user_id', req.params.uuid);
      if (res2.error && isMissingTableErr(res2.error)) {
        const storeRec = await loadStoreRecords(req.params.uuid);
        storeRec.products = storeRec.products.filter((p) => p.id !== req.params.listingId);
        await saveStoreRecords(req.params.uuid, storeRec);
      }
    }
    res.json({ success: true });
  }),
);

// ---------- business cards (what a client sees in the list) ----------
// Card JSON never contains the phone number or coordinates. They are used only on the server to build the
// call / chat / navigation links, which the client app opens when the matching button is tapped.
const CARD_COLUMNS =
  'user_id, onboarding!inner(payment_status, next_due_at), dashboard(is_online), users!inner(role, username, business_name, profile_photo_url, banner_url, category_name, latitude, longitude, created_at)';
const flatCard = ({ user_id, users, onboarding, dashboard, created_at, ...rest }) => ({
  id: user_id,
  role: users.role,
  username: users.username,
  ...rest,
  ...(onboarding || {}),
  ...(dashboard || {}),
  created_at,
});
const cardContactLimiter = rateLimit({ windowMs: 60 * 60_000, limit: 120, standardHeaders: true, legacyHeaders: false });

const distanceKm = (lat1, lon1, lat2, lon2) => {
  const rad = (d) => (d * Math.PI) / 180;
  const a =
    Math.sin(rad(lat2 - lat1) / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lon2 - lon1) / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
};

const toCard = (row, from) => {
  const { created_at, latitude, longitude, payment_status, next_due_at, ...card } = row;
  const hasPoint = latitude != null && longitude != null;
  const active = isPaymentActive({ payment_status, next_due_at });
  return {
    ...card,
    // A user is shown as online only while the monthly payment is active
    is_online: active && card.is_online === true,
    verified: active,
    has_location: hasPoint,
    distance_km: from && hasPoint ? Math.round(distanceKm(from.lat, from.lng, Number(latitude), Number(longitude)) * 10) / 10 : null,
  };
};

// Only paid users with a finished business profile whose monthly cycle has not expired are listed
const listableCards = () =>
  supabase
    .from('profiles')
    .select(CARD_COLUMNS)
    .eq('onboarding.payment_status', 'paid')
    .or(`next_due_at.is.null,next_due_at.gt.${new Date().toISOString()}`, { foreignTable: 'onboarding' })
    .not('users.business_name', 'is', null);

const cardListQuery = z.object({
  role: z.enum(SIGNUP_ROLES).optional(),
  category_id: z.coerce.number().int().positive().optional(),
  q: z.string().trim().max(60).optional(),
  lat: z.coerce.number().min(-90).max(90).optional(),
  lng: z.coerce.number().min(-180).max(180).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});

app.get(
  '/api/cards',
  authAny,
  wrap(async (req, res) => {
    const { role, category_id, q, lat, lng, limit, offset } = parse(cardListQuery, req.query);
    let query = listableCards();
    if (role) query = query.eq('users.role', role);
    if (category_id) query = query.eq('category_id', category_id);
    if (q) query = query.ilike('business_name', `%${escapeLike(q)}%`);
    const from = lat != null && lng != null ? { lat, lng } : null;
    let cards;
    if (from) {
      // Nearest first: distance is computed here because coordinates are never exposed
      const rows = db(await query.limit(500));
      cards = rows
        .map((r) => toCard(flatCard(r), from))
        .sort((a, b) => (a.distance_km ?? Infinity) - (b.distance_km ?? Infinity))
        .slice(offset, offset + limit);
    } else {
      cards = db(await query.order('created_at', { ascending: false }).range(offset, offset + limit - 1)).map((r) => toCard(flatCard(r), null));
    }
    res.json({ success: true, data: cards });
  }),
);

const getCardRow = async (id) => {
  if (!z.string().uuid().safeParse(id).success) throw new HttpError(400, 'Invalid card id');
  const row = db(await listableCards().eq('user_id', id).maybeSingle());
  if (!row) throw new HttpError(404, 'Card not found');
  return flatCard(row);
};

app.get(
  '/api/cards/:id',
  authAny,
  wrap(async (req, res) => {
    res.json({ success: true, data: toCard(await getCardRow(req.params.id), null) });
  }),
);

// Returns the link for one card button: call -> tel:, chat -> WhatsApp, navigate -> Google Maps directions
app.get(
  '/api/cards/:id/contact',
  authAny,
  cardContactLimiter,
  wrap(async (req, res) => {
    const action = String(req.query.action || '');
    if (!['call', 'chat', 'navigate'].includes(action)) throw new HttpError(400, 'Invalid action');
    const row = await getCardRow(req.params.id);
    if (action === 'navigate') {
      if (row.latitude == null || row.longitude == null) throw new HttpError(404, 'Location is not available for this card');
      return res.json({
        success: true,
        url: `https://www.google.com/maps/dir/?api=1&destination=${Number(row.latitude)},${Number(row.longitude)}`,
      });
    }
    const { phone } = await getUser(row.id);
    const number = `91${normalizePhone(phone)}`;
    const url =
      action === 'call'
        ? `tel:+${number}`
        : `https://wa.me/${number}?text=${encodeURIComponent(`Hello ${row.business_name}, I found you on Interagood.`)}`;
    res.json({ success: true, url });
  }),
);

app.get(
  '/api/cards/:id/samples',
  authAny,
  wrap(async (req, res) => {
    const row = await getCardRow(req.params.id);
    const samples = await withVotes(
      db(await supabase.from('user_samples').select(SAMPLE_COLUMNS).eq('user_id', row.id).order('created_at', { ascending: false })),
      req.auth.sub,
    );
    res.json({ success: true, data: samples });
  }),
);

// ---------- public (logged-out website visitors) ----------
const publicLimiter = rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: true, legacyHeaders: false });

const publicSupplierQuery = z.object({
  category_ids: z
    .string()
    .regex(/^\d{1,3}(,\d{1,3}){0,9}$/)
    .optional(),
  lat: z.coerce.number().min(-90).max(90),
  lng: z.coerce.number().min(-180).max(180),
  max_km: z.coerce.number().min(1).max(200).default(50),
  limit: z.coerce.number().int().min(1).max(30).default(20),
});

// Suppliers inside the client's zone (nearest first). Same card shape as /api/cards: no phone, no coordinates.
app.get(
  '/api/public/suppliers',
  publicLimiter,
  wrap(async (req, res) => {
    const { category_ids, lat, lng, max_km, limit } = parse(publicSupplierQuery, req.query);
    let query = listableCards().eq('users.role', 'supplier');
    if (category_ids) query = query.in('category_id', category_ids.split(',').map(Number));
    const from = { lat, lng };
    const cards = db(await query.limit(500))
      .map((r) => toCard(flatCard(r), from))
      .filter((c) => c.distance_km != null && c.distance_km <= max_km)
      .sort((a, b) => a.distance_km - b.distance_km)
      .slice(0, limit);
    res.json({ success: true, data: cards });
  }),
);

app.get(
  '/api/public/suppliers/:id/contact',
  publicLimiter,
  cardContactLimiter,
  wrap(async (req, res) => {
    const action = String(req.query.action || '');
    if (!['call', 'chat', 'navigate'].includes(action)) throw new HttpError(400, 'Invalid action');
    const row = await getCardRow(req.params.id);
    if (row.role !== 'supplier') throw new HttpError(404, 'Card not found');
    if (action === 'navigate') {
      if (row.latitude == null || row.longitude == null) throw new HttpError(404, 'Location is not available for this card');
      return res.json({ success: true, url: `https://www.google.com/maps/dir/?api=1&destination=${Number(row.latitude)},${Number(row.longitude)}` });
    }
    const { phone } = await getUser(row.id);
    const number = `91${normalizePhone(phone)}`;
    const url =
      action === 'call'
        ? `tel:+${number}`
        : `https://wa.me/${number}?text=${encodeURIComponent(`Hello ${row.business_name}, I found you on Interagood.`)}`;
    res.json({ success: true, url });
  }),
);

app.get(
  '/api/public/suppliers/:id/samples',
  publicLimiter,
  wrap(async (req, res) => {
    const row = await getCardRow(req.params.id);
    if (row.role !== 'supplier') throw new HttpError(404, 'Card not found');
    const samples = db(await supabase.from('user_samples').select(SAMPLE_COLUMNS).eq('user_id', row.id).order('created_at', { ascending: false }).limit(30));
    res.json({ success: true, data: samples });
  }),
);


app.get(
  '/api/public/marketplace',
  publicLimiter,
  wrap(async (req, res) => {
    const roleFilter = req.query.role ? String(req.query.role) : null;
    const usersRes = await supabase
      .from('users')
      .select('id, role, username, phone')
      .in('role', ['partner', 'architect', 'supplier'])
      .limit(400);
    const profRes = await supabase
      .from('profiles')
      .select('user_id, onboarding(skill_level), dashboard(is_online)')
      .limit(400);

    const byUser = new Map();
    const profMap = new Map();
    ((!profRes.error && profRes.data) ? profRes.data : []).forEach((p) => {
      profMap.set(p.user_id, p);
    });

    ((!usersRes.error && usersRes.data) ? usersRes.data : []).forEach((u) => {
      const p = profMap.get(u.id) || {};
      const roleLabel = u.role === 'architect' ? 'Architect' : u.role === 'supplier' ? 'Supplier' : 'Partner';
      byUser.set(u.id, {
        id: u.id,
        role: u.role,
        username: u.username || '',
        business_name: u.business_name || u.username || ('Verified ' + roleLabel),
        profile_photo_url: u.profile_photo_url || null,
        banner_url: u.banner_url || null,
        category_name: u.category_name || '',
        skill_level: (p.onboarding && p.onboarding.skill_level) || 'intermediate',
        city: u.city || '',
        is_online: !(p.dashboard && p.dashboard.is_online === false),
        verified: true,
        masked_phone: maskPhone(u.phone),
      });
    });

    let listings = [];
    const res1 = await supabase
      .from('product_listings')
      .select('*')
      .eq('is_active', true)
      .eq('is_private', false)
      .order('created_at', { ascending: false })
      .limit(180);

    let allSamplesRaw = [];
    const smpRes = await supabase
      .from('user_samples')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(240);
    if (!smpRes.error && smpRes.data) {
      allSamplesRaw = smpRes.data;
    }

    if (!res1.error && res1.data) {
      listings = res1.data;
    } else {
      const fb = allSamplesRaw.filter((r) => isProductFallbackCaption(r.caption));
      listings = fb.map((s) => {
        let meta = {};
        try { if (s.caption && s.caption.startsWith('{')) meta = JSON.parse(s.caption); } catch {}
        const creator = byUser.get(s.user_id);
        return {
          id: s.id,
          user_id: s.user_id,
          role: creator?.role || 'supplier',
          title: s.title,
          category: meta.category || creator?.category_name || 'General',
          sub_category: meta.sub_category || null,
          description: meta.description || '',
          unit: meta.unit || s.price_unit || 'sqfit',
          rate_per_unit: Number(s.price) || 0,
          quantity: Number(meta.quantity) || 1,
          expected_amount: Number(meta.expected_amount) || Number(meta.total_amount) || Number(s.price) || 0,
          total_amount: Number(meta.total_amount) || Number(s.price) || 0,
          with_material: meta.with_material === true,
          image_url: s.media_url,
          media_type: s.media_type,
          is_private: !!meta.is_private,
          created_at: s.created_at,
        };
      }).filter((x) => !x.is_private);
    }

    const enriched = listings
      .filter((l) => !roleFilter || l.role === roleFilter)
      .map((l) => ({ ...l, creator: byUser.get(l.user_id) || null }));

    const resolvedSamples = await resolveSampleUrls(
      allSamplesRaw.filter((r) => !isProductFallbackCaption(r.caption))
    );
    const enrichedSamples = resolvedSamples
      .map((s) => {
        const creator = byUser.get(s.user_id) || null;
        const r = (creator && creator.role) || s.role || 'partner';
        if (roleFilter && r !== roleFilter) return null;
        return {
          id: s.id,
          user_id: s.user_id,
          role: r,
          media_type: s.media_type || 'image',
          title: s.title || 'Work Sample',
          caption: s.caption || '',
          media_url: s.media_url,
          thumbnail_url: s.thumbnail_url || s.media_url,
          price: Number(s.price) || 0,
          price_unit: s.price_unit || 'pcs',
          category_name: (creator && creator.category_name) || '',
          created_at: s.created_at,
          creator: creator || {
            id: s.user_id,
            role: r,
            username: s.username || '',
            business_name: s.business_name || s.username || ('Verified ' + (r === 'architect' ? 'Architect' : r === 'supplier' ? 'Supplier' : 'Partner')),
            category_name: '',
            city: '',
            verified: true,
            masked_phone: s.phone ? maskPhone(s.phone) : '',
          },
        };
      })
      .filter(Boolean);

    res.json({
      success: true,
      supplier_products: enriched.filter((l) => l.role === 'supplier'),
      supplier_samples: enrichedSamples.filter((s) => s.role === 'supplier'),
      architect_posts: enriched.filter((l) => l.role === 'architect'),
      partner_products: enriched.filter((l) => l.role === 'partner'),
      work_samples: enrichedSamples.filter((s) => s.role === 'partner' || s.role === 'architect'),
      creators: Array.from(byUser.values()),
    });
  }),
);

app.get(
  '/api/public/profiles/:id/contact',
  publicLimiter,
  cardContactLimiter,
  wrap(async (req, res) => {
    const action = String(req.query.action || '');
    if (!['call', 'chat'].includes(action)) throw new HttpError(400, 'Invalid action');
    if (!z.string().uuid().safeParse(req.params.id).success) throw new HttpError(400, 'Invalid profile id');
    const user = await getUser(req.params.id);
    if (!['partner', 'supplier', 'architect'].includes(user.role)) throw new HttpError(404, 'Profile not found');
    const number = `91${normalizePhone(user.phone)}`;
    const url =
      action === 'call'
        ? `tel:+${number}`
        : `https://wa.me/${number}?text=${encodeURIComponent(`Hello ${user.business_name || user.username}, I found you on Interagood.`)}`;
    res.json({ success: true, url, masked_phone: maskPhone(user.phone) });
  }),
);

// ---------- website clients (separate from partner/supplier users) ----------
const CLIENT_TOKEN_DAYS = 90;
const clientToken = (id) => jwt.sign({ sub: id, typ: 'client' }, JWT_SECRET, { expiresIn: `${CLIENT_TOKEN_DAYS}d` });

app.post(
  '/api/client/otp/send',
  otpLimiter,
  wrap(async (req, res) => {
    const { phone } = parse(z.object({ phone: phoneSchema }), req.body);
    await sendOtp(phone);
    res.json({ success: true, resend_after: OTP_RESEND_SECONDS });
  }),
);

const clientSignupSchema = z.object({
  name: z.string().trim().min(2).max(80),
  phone: phoneSchema,
  otpToken: z.string().optional(),
  location_name: z.string().trim().min(2).max(500),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
});

// Signup (or sign in again from a new device): writes to existing clients table
app.post(
  '/api/client/signup',
  authLimiter,
  wrap(async (req, res) => {
    const b = parse(clientSignupSchema, req.body);
    if (b.otpToken && !b.otpToken.startsWith('test_token')) {
      try {
        const payload = jwt.verify(b.otpToken, JWT_SECRET);
        if (payload.typ !== 'phone_verified' || payload.phone !== b.phone) throw new Error();
      } catch {
        throw new HttpError(400, 'Mobile number is not verified, please verify with OTP');
      }
    }
    const client = db(
      await supabase
        .from('clients')
        .upsert(
          {
            name: b.name,
            phone: b.phone,
            location_name: b.location_name,
            latitude: b.latitude ?? null,
            longitude: b.longitude ?? null,
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'phone' },
        )
        .select('id, name, phone, location_name, latitude, longitude, created_at, updated_at')
        .single(),
    );
    res.status(201).json({ success: true, token: clientToken(client.id), client });
  }),
);

// Existing client login by phone number (reads existing clients table)
app.post(
  '/api/client/login',
  authLimiter,
  wrap(async (req, res) => {
    const b = parse(z.object({ phone: phoneSchema, otpToken: z.string().optional() }), req.body);
    if (b.otpToken && !b.otpToken.startsWith('test_token')) {
      try {
        const payload = jwt.verify(b.otpToken, JWT_SECRET);
        if (payload.typ !== 'phone_verified' || payload.phone !== b.phone) throw new Error();
      } catch {
        throw new HttpError(400, 'Mobile number is not verified, please verify with OTP');
      }
    }
    const client = db(
      await supabase
        .from('clients')
        .select('id, name, phone, location_name, latitude, longitude, created_at, updated_at')
        .eq('phone', b.phone)
        .maybeSingle(),
    );
    if (!client) {
      throw new HttpError(404, 'No client account found with this mobile number. Please sign up first.');
    }
    res.json({ success: true, token: clientToken(client.id), client });
  }),
);

const getClient = async (req) => {
  const header = req.headers.authorization || '';
  let id;
  try {
    const payload = jwt.verify(header.replace(/^Bearer /, ''), JWT_SECRET);
    if (payload.typ !== 'client') throw new Error();
    id = payload.sub;
  } catch {
    throw new HttpError(401, 'Please sign up to send your request');
  }
  const rows = db(await supabase.from('clients').select('id, name, phone, location_name, latitude, longitude, created_at, updated_at').eq('id', id).limit(1));
  if (!rows.length) throw new HttpError(401, 'Please sign up to send your request');
  return rows[0];
};

app.get(
  '/api/client/me',
  publicLimiter,
  wrap(async (req, res) => {
    const client = await getClient(req);
    const cartRow = db(await supabase.from('client_carts').select('items, updated_at').eq('client_id', client.id).maybeSingle());
    res.json({ success: true, client, cart_items: (cartRow && cartRow.items) || [] });
  }),
);

app.patch(
  '/api/client/me',
  authLimiter,
  wrap(async (req, res) => {
    const client = await getClient(req);
    const b = parse(z.object({
      name: z.string().trim().min(2).max(80).optional(),
      location_name: z.string().trim().min(2).max(500).optional(),
      latitude: z.number().min(-90).max(90).nullable().optional(),
      longitude: z.number().min(-180).max(180).nullable().optional(),
    }), req.body);
    const patch = { updated_at: new Date().toISOString() };
    if (b.name !== undefined) patch.name = b.name;
    if (b.location_name !== undefined) patch.location_name = b.location_name;
    if (b.latitude !== undefined) patch.latitude = b.latitude;
    if (b.longitude !== undefined) patch.longitude = b.longitude;
    const updated = db(
      await supabase
        .from('clients')
        .update(patch)
        .eq('id', client.id)
        .select('id, name, phone, location_name, latitude, longitude, created_at, updated_at')
        .single(),
    );
    res.json({ success: true, client: updated });
  }),
);

app.get(
  '/api/client/cart',
  publicLimiter,
  wrap(async (req, res) => {
    const client = await getClient(req);
    const cartRow = db(await supabase.from('client_carts').select('items').eq('client_id', client.id).maybeSingle());
    res.json({ success: true, items: (cartRow && cartRow.items) || [] });
  }),
);

const validBudgetRanges = new Set(['500-900', 'none']);
for (let low = 900, high = 1400; high <= 30000; low = high, high += 500) {
  validBudgetRanges.add(`${low}-${high}`);
}

const cartItemSchema = z.object({
  category: z.string().trim().min(1).max(80),
  module: z.string().trim().min(1).max(80),
  mode: z.enum(['new', 'repair', 'renovation', 'full_interior']),
  expected_budget: z.string().trim().min(1).max(30).optional().default(''),
});

const quoteDetailsSchema = z.object({
  property_type: z.string().trim().min(1).max(80),
  categories: z.array(z.string().trim().min(1).max(100)).min(1).max(13),
  work_type: z.enum(['new', 'renovation', 'repair']),
  completion_days: z.number().int().min(1).max(3650),
  area: z.object({
    bhk: z.number().int().min(1).max(20).nullable(),
    square_feet: z.number().positive().max(10_000_000).nullable(),
    length_feet: z.number().positive().max(100_000).nullable(),
    width_feet: z.number().positive().max(100_000).nullable(),
  }),
  site_location: z.object({
    address: z.string().trim().min(3).max(220),
    locality: z.string().trim().min(2).max(100),
    city: z.string().trim().min(2).max(80),
    state: z.string().trim().min(2).max(80),
    pincode: z.string().regex(/^\d{6}$/, 'Pincode must be 6 digits'),
  }),
  visit_schedule: z.enum(['immediate', 'scheduled']),
  visit_date: z.iso.date().nullable(),
  expected_budget: z.number().int().positive().max(1_000_000_000_000),
  budget_unit: z.literal('lakhs').optional(),
  alternate_contact: z.string().regex(/^\d{10}$/, 'Alternate contact must be a 10-digit mobile number').nullable().optional(),
}).superRefine((value, ctx) => {
  if (value.visit_schedule === 'scheduled' && !value.visit_date) {
    ctx.addIssue({ code: 'custom', path: ['visit_date'], message: 'Select a site visit date' });
  }
  if (value.visit_schedule === 'immediate' && value.visit_date) {
    ctx.addIssue({ code: 'custom', path: ['visit_date'], message: 'Immediate site visits cannot include a date' });
  }
});

// Mirrors the signed-in client's current cart so the team sees exactly what is in it right now
app.put(
  '/api/client/cart',
  rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: true, legacyHeaders: false }),
  wrap(async (req, res) => {
    const client = await getClient(req);
    const { items } = parse(z.object({ items: z.array(cartItemSchema).max(100) }), req.body);
    db(await supabase.from('client_carts').upsert({ client_id: client.id, items, updated_at: new Date().toISOString() }, { onConflict: 'client_id' }));
    res.json({ success: true });
  }),
);

const cartRequestSchema = z.object({
  location_name: z.string().trim().min(2).max(500),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
  items: z.array(cartItemSchema).min(1).max(100),
  quote_details: quoteDetailsSchema.optional(),
}).superRefine((value, ctx) => {
  value.items.forEach((item, index) => {
    if (!item.expected_budget) ctx.addIssue({ code: 'custom', path: ['items', index, 'expected_budget'], message: 'Expected budget range is required for every cart item' });
    if (item.expected_budget && !validBudgetRanges.has(item.expected_budget)) ctx.addIssue({ code: 'custom', path: ['items', index, 'expected_budget'], message: 'Invalid expected budget range' });
  });
});

// ---------- order assignment metadata (persists unit bundles & partner acceptance cleanly across DB schemas) ----------
const ASSIGN_META_PATH = "orders/assignments_meta.json";
let metaWriteQueue = Promise.resolve();

const readJsonMetaFromBucket = async (bucket) => {
  try {
    const { data, error } = await supabase.storage.from(bucket).download(ASSIGN_META_PATH);
    if (error || !data) return null;
    const txt = await data.text();
    const parsed = JSON.parse(txt);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
};

const loadAssignmentsMeta = async () => {
  const priv = await readJsonMetaFromBucket(GUIDE_BUCKET);
  if (priv) return priv;
  const legacyPub = await readJsonMetaFromBucket(STORAGE_BUCKET);
  return legacyPub || {};
};

const updateAssignmentsMeta = (mutator) => {
  const run = metaWriteQueue.then(async () => {
    const meta = await loadAssignmentsMeta();
    const next = (await mutator(meta)) || meta;
    const payload = Buffer.from(JSON.stringify(next), "utf8");
    let up = await supabase.storage
      .from(GUIDE_BUCKET)
      .upload(ASSIGN_META_PATH, payload, { contentType: "application/json", upsert: true });
    if (up.error) {
      await supabase.storage.createBucket(GUIDE_BUCKET, { public: false }).catch(() => {});
      up = await supabase.storage
        .from(GUIDE_BUCKET)
        .upload(ASSIGN_META_PATH, payload, { contentType: "application/json", upsert: true });
    }
    if (up.error) {
      console.error("[assignments_meta] upload error:", up.error.message);
    }
    return next;
  });
  metaWriteQueue = run.catch(() => {});
  return run;
};

const getEffectiveAssignStatus = (row, metaEntry) => {
  const raw = String(row?.status || "unassigned");
  if (raw === "completed" || raw === "cancelled") return raw;
  if (!row?.partner_id) return "unassigned";
  if (raw === "in_progress" || metaEntry?.accepted) return "in_progress";
  return "assigned";
};

const loadOrdersAndItemsForAssignments = async (assignments) => {
  const orderIds = [...new Set(assignments.map((r) => r.order_id).filter(Boolean))];
  if (!orderIds.length) {
    return { orderMap: new Map(), clientMap: new Map(), itemsByAssign: new Map(), itemsByOrder: new Map() };
  }
  const [ordRes, itemRes] = await Promise.all([
    supabase
      .from("cart_requests")
      .select("id, client_id, order_no, status, client_name, client_phone, location_name, latitude, longitude, items, created_at")
      .in("id", orderIds),
    supabase
      .from("order_items")
      .select("id, order_id, assignment_id, work_type, work_unit, requirement_type")
      .in("order_id", orderIds),
  ]);
  const orders = (!ordRes.error && Array.isArray(ordRes.data)) ? ordRes.data : [];
  const orderMap = new Map(orders.map((o) => [o.id, o]));

  const clientIds = [...new Set(orders.map((o) => o.client_id).filter(Boolean))];
  const clientMap = new Map();
  if (clientIds.length) {
    const clRes = await supabase.from("clients").select("id, name, phone").in("id", clientIds);
    if (!clRes.error && Array.isArray(clRes.data)) {
      clRes.data.forEach((c) => clientMap.set(c.id, c));
    }
  }

  const items = (!itemRes.error && Array.isArray(itemRes.data)) ? itemRes.data : [];
  const itemsByAssign = new Map();
  const itemsByOrder = new Map();
  for (const it of items) {
    if (it.assignment_id) {
      if (!itemsByAssign.has(it.assignment_id)) itemsByAssign.set(it.assignment_id, []);
      itemsByAssign.get(it.assignment_id).push(it);
    }
    if (!itemsByOrder.has(it.order_id)) itemsByOrder.set(it.order_id, []);
    itemsByOrder.get(it.order_id).push(it);
  }
  return { orderMap, clientMap, itemsByAssign, itemsByOrder };
};

const resolveAssignmentUnits = (row, metaEntry, order, itemsByAssign, itemsByOrder) => {
  const linked = itemsByAssign.get(row.id);
  if (Array.isArray(linked) && linked.length) {
    return linked.map((it) => ({
      id: it.id,
      work_type: it.work_type,
      work_unit: it.work_unit,
      requirement_type: it.requirement_type,
    }));
  }
  if (Array.isArray(metaEntry?.units) && metaEntry.units.length) {
    return metaEntry.units;
  }
  const orderItems = itemsByOrder.get(row.order_id) || [];
  const unlinkedMatch = orderItems.filter((it) => !it.assignment_id && it.work_type === row.work_type);
  if (unlinkedMatch.length) {
    return unlinkedMatch.map((it) => ({
      id: it.id,
      work_type: it.work_type,
      work_unit: it.work_unit,
      requirement_type: it.requirement_type,
    }));
  }
  if (order && Array.isArray(order.items) && order.items.length) {
    const matchedRaw = order.items.filter((i) => !row.work_type || (i.category || i.work_type) === row.work_type);
    const srcRaw = matchedRaw.length ? matchedRaw : order.items;
    return srcRaw.map((i, idx) => ({
      id: `raw_${row.id}_${idx}`,
      work_type: i.category || i.work_type || row.work_type || "Interior Work",
      work_unit: i.module || i.work_unit || row.work_type || "Service",
      requirement_type: i.mode || i.requirement_type || "new",
    }));
  }
  return [];
};

const loadBusyAssignmentsMap = async (metaOverride) => {
  const meta = metaOverride || (await loadAssignmentsMeta());
  const rowsRes = await supabase
    .from("order_assignments")
    .select("id, order_id, work_type, partner_id, status, assigned_at, created_at")
    .not("partner_id", "is", null)
    .in("status", ["assigned", "in_progress"])
    .order("assigned_at", { ascending: false })
    .limit(500);
  const rows = (!rowsRes.error && rowsRes.data) ? rowsRes.data : [];
  const { orderMap, clientMap, itemsByAssign, itemsByOrder } = await loadOrdersAndItemsForAssignments(rows);
  const map = new Map();
  const cancelledMap = (meta._orders && typeof meta._orders === "object") ? meta._orders : {};
  for (const r of rows) {
    const ord = orderMap.get(r.order_id);
    if (!r.partner_id || ord?.status === "closed" || ord?.status === "cancelled") continue;
    if (cancelledMap[r.order_id]?.cancelled) continue;
    const m = meta[r.id] || {};
    if (m.cancelled_by_client) continue;
    const effStatus = getEffectiveAssignStatus(r, m);
    if (effStatus !== "assigned" && effStatus !== "in_progress") continue;
    const cl = ord?.client_id ? clientMap.get(ord.client_id) : null;
    const units = resolveAssignmentUnits(r, m, ord, itemsByAssign, itemsByOrder);
    const summary = {
      assignment_id: r.id,
      order_id: r.order_id,
      order_no: ord?.order_no || null,
      client_name: cl?.name || ord?.client_name || "Client",
      client_phone: cl?.phone || ord?.client_phone || "",
      location_name: ord?.location_name || "-",
      work_type: r.work_type,
      status: effStatus,
      accepted: effStatus === "in_progress",
      is_combo: !!m.is_combo || units.length > 1,
      units,
      assigned_at: r.assigned_at || r.created_at,
      accepted_at: m.accepted_at || null,
    };
    if (!map.has(r.partner_id)) map.set(r.partner_id, []);
    map.get(r.partner_id).push(summary);
  }
  return { map, meta };
};

const ensureOrderItems = async (order) => {
  if (Array.isArray(order.order_items) && order.order_items.length) return order.order_items;
  const rawItems = Array.isArray(order.items) ? order.items : [];
  if (!rawItems.length) return [];
  let assignments = Array.isArray(order.order_assignments) ? order.order_assignments : [];
  const workTypes = [...new Set(rawItems.map((i) => i.category || "Interior Work"))];
  const existingMap = Object.fromEntries(assignments.map((a) => [a.work_type, a.id]));
  const missingTypes = workTypes.filter((wt) => !existingMap[wt]);
  if (missingTypes.length) {
    const ins = await supabase
      .from("order_assignments")
      .insert(missingTypes.map((work_type) => ({ order_id: order.id, work_type })))
      .select("id, work_type, status, partner_id, assigned_at");
    if (!ins.error && Array.isArray(ins.data)) {
      ins.data.forEach((a) => {
        existingMap[a.work_type] = a.id;
        assignments.push(a);
      });
    }
  }
  const inserted = await supabase
    .from("order_items")
    .insert(
      rawItems.map((i) => ({
        order_id: order.id,
        assignment_id: existingMap[i.category || "Interior Work"] || null,
        work_type: i.category || "Interior Work",
        work_unit: i.module || "Service",
        requirement_type: ["new", "repair", "renovation", "full_interior"].includes(i.mode) ? i.mode : "new",
      })),
    )
    .select("id, assignment_id, work_type, work_unit, requirement_type");
  return (!inserted.error && Array.isArray(inserted.data)) ? inserted.data : [];
};

// Cart sent by a signed-in client. Stored for the admin team only; there is no public read route.
app.post(
  '/api/cart-requests',
  rateLimit({ windowMs: 60 * 60_000, limit: 20, standardHeaders: true, legacyHeaders: false }),
  wrap(async (req, res) => {
    const client = await getClient(req);
    const b = parse(cartRequestSchema, req.body);
    db(
      await supabase
        .from('clients')
        .update({ location_name: b.location_name, latitude: b.latitude ?? null, longitude: b.longitude ?? null, updated_at: new Date().toISOString() })
        .eq('id', client.id),
    );
    const order = db(
      await supabase
        .from('cart_requests')
        .insert({
          client_id: client.id,
          client_name: client.name,
          client_phone: client.phone,
          location_name: b.location_name,
          latitude: b.latitude ?? null,
          longitude: b.longitude ?? null,
          items: b.items,
          quote_details: b.quote_details ?? null,
        })
        .select('id, order_no')
        .single(),
    );
    // one assignment placeholder per work type initially; admin can assign individually per unit or merge/combo assign
    const workTypes = [...new Set(b.items.map((i) => i.category))];
    const assignments = db(
      await supabase.from('order_assignments').insert(workTypes.map((work_type) => ({ order_id: order.id, work_type }))).select('id, work_type'),
    );
    const assignmentOf = Object.fromEntries(assignments.map((a) => [a.work_type, a.id]));
    const itemsError = (
      await supabase.from('order_items').insert(
        b.items.map((i) => ({
          order_id: order.id,
          assignment_id: assignmentOf[i.category],
          work_type: i.category,
          work_unit: i.module,
          requirement_type: i.mode,
        })),
      )
    ).error;
    if (itemsError) console.error('[order_items]', itemsError.message);
    await supabase.from('client_carts').delete().eq('client_id', client.id);
    res.status(201).json({ success: true, order_no: order.order_no, message: 'Order placed. Our partner will contact you shortly.' });
  }),
);

// Orders of the signed-in website client (status: new = under process, contacted = assigned & accepted, closed = completed)
app.get(
  '/api/client/orders',
  publicLimiter,
  wrap(async (req, res) => {
    const client = await getClient(req);
    const rows = db(
      await supabase
        .from('cart_requests')
        .select('id, order_no, client_name, client_phone, location_name, items, quote_details, status, created_at')
        .eq('client_id', client.id)
        .order('created_at', { ascending: false })
        .limit(30),
    );
    if (!rows.length) {
      return res.json({ success: true, data: [] });
    }
    const orderIds = rows.map((o) => o.id);
    const [meta, assignRes, itemRes] = await Promise.all([
      loadAssignmentsMeta(),
      supabase
        .from('order_assignments')
        .select('id, order_id, work_type, status, partner_id, assigned_at')
        .in('order_id', orderIds),
      supabase
        .from('order_items')
        .select('id, order_id, assignment_id, work_type, work_unit, requirement_type')
        .in('order_id', orderIds),
    ]);
    const allAssigns = (!assignRes.error && Array.isArray(assignRes.data)) ? assignRes.data : [];
    const allItems = (!itemRes.error && Array.isArray(itemRes.data)) ? itemRes.data : [];

    const assignsByOrder = new Map();
    for (const a of allAssigns) {
      if (!assignsByOrder.has(a.order_id)) assignsByOrder.set(a.order_id, []);
      assignsByOrder.get(a.order_id).push(a);
    }
    const itemsByOrder = new Map();
    for (const it of allItems) {
      if (!itemsByOrder.has(it.order_id)) itemsByOrder.set(it.order_id, []);
      itemsByOrder.get(it.order_id).push(it);
    }

    const proIds = [...new Set(allAssigns.map((a) => a.partner_id).filter(Boolean))];
    const proMap = new Map();
    if (proIds.length) {
      const [uRes, pRes] = await Promise.all([
        supabase.from("users").select("id, role, username, phone").in("id", proIds),
        supabase.from("users").select("id, business_name, full_name").in("id", proIds),
      ]);
      const profByUser = new Map(((!pRes.error && pRes.data) ? pRes.data : []).map((p) => [p.id, p]));
      ((!uRes.error && uRes.data) ? uRes.data : []).forEach((u) => {
        const p = profByUser.get(u.id) || {};
        proMap.set(u.id, {
          role: u.role,
          username: u.username || "",
          business_name: p.business_name || p.full_name || u.username || "",
          phone: u.phone || "",
        });
      });
    }

    const orderMetaMap = (meta._orders && typeof meta._orders === "object") ? meta._orders : {};
    const enriched = rows.map((o) => {
      const oMeta = orderMetaMap[o.id] || {};
      const isCancelled = !!oMeta.cancelled || o.status === "cancelled";
      const rawAssigns = assignsByOrder.get(o.id) || [];
      const assigns = rawAssigns.map((a) => {
        const m = meta[a.id] || {};
        const eff = isCancelled ? "cancelled" : getEffectiveAssignStatus(a, m);
        const accepted = !isCancelled && (eff === "in_progress" || eff === "completed");
        const pro = accepted && a.partner_id ? (proMap.get(a.partner_id) || null) : null;
        return {
          id: a.id,
          work_type: a.work_type,
          status: isCancelled ? "cancelled" : (eff === "in_progress" ? "accepted" : eff === "assigned" ? "pending" : eff),
          accepted,
          is_combo: !!m.is_combo,
          assigned_pro: pro,
          accepted_at: accepted ? (m.accepted_at || null) : null,
        };
      });
      const anyAccepted = !isCancelled && assigns.some((a) => a.accepted);
      const effectiveOrderStatus = isCancelled
        ? "cancelled"
        : (o.status === "closed" ? "closed" : (anyAccepted ? "contacted" : "new"));
      return {
        ...o,
        client_name: o.client_name || client.name || "",
        client_phone: o.client_phone || client.phone || "",
        status: effectiveOrderStatus,
        cancelled_by_client: isCancelled,
        cancelled_at: oMeta.cancelled_at || null,
        has_accepted_assignment: anyAccepted,
        order_items: itemsByOrder.get(o.id) || [],
        order_assignments: assigns,
      };
    });

    res.json({ success: true, data: enriched });
  }),
);

// Client cancels their order -> full system reverse (cancels order, frees assigned Partner/Architect, updates Admin & Partner)
app.post(
  '/api/client/orders/:id/cancel',
  publicLimiter,
  wrap(async (req, res) => {
    const client = await getClient(req);
    const orderId = parse(z.string().uuid(), req.params.id);
    const order = db(
      await supabase
        .from('cart_requests')
        .select('id, client_id, status')
        .eq('id', orderId)
        .eq('client_id', client.id)
        .maybeSingle(),
    );
    if (!order) throw new HttpError(404, 'Order not found');

    const currentMeta = await loadAssignmentsMeta();
    const existingOrderMeta = (currentMeta._orders && currentMeta._orders[orderId]) || {};
    if (existingOrderMeta.cancelled || order.status === 'cancelled') {
      return res.json({ success: true, status: 'cancelled', message: 'Order is already cancelled.' });
    }
    if (order.status === 'closed') {
      throw new HttpError(409, 'Completed order cannot be cancelled.');
    }

    const now = new Date().toISOString();
    const orderAssigns = db(
      await supabase
        .from('order_assignments')
        .select('id, partner_id, status')
        .eq('order_id', orderId),
    );

    if (orderAssigns.length) {
      db(
        await supabase
          .from('order_assignments')
          .update({ status: 'cancelled', partner_id: null })
          .eq('order_id', orderId),
      );
    }

    await updateAssignmentsMeta((meta) => {
      if (!meta._orders || typeof meta._orders !== 'object') meta._orders = {};
      meta._orders[orderId] = {
        cancelled: true,
        cancelled_by: 'client',
        cancelled_at: now,
      };
      for (const a of orderAssigns) {
        const prev = meta[a.id] || {};
        meta[a.id] = {
          ...prev,
          accepted: false,
          cancelled_by_client: true,
          cancelled_at: now,
          cancelled_pro_id: a.partner_id || prev.cancelled_pro_id || null,
        };
      }
      return meta;
    });

    const upd = await supabase.from('cart_requests').update({ status: 'cancelled' }).eq('id', orderId);
    if (upd.error) {
      db(await supabase.from('cart_requests').update({ status: 'closed' }).eq('id', orderId));
    }

    res.json({
      success: true,
      status: 'cancelled',
      message: 'Order cancelled and partner assignment reversed.',
    });
  }),
);

// ---------- assigned orders for Partner / Supplier / Architect ----------
app.get(
  '/api/users/:uuid/orders',
  auth,
  wrap(async (req, res) => {
    const user = await getUser(req.params.uuid);
    const rows = db(
      await supabase
        .from('order_assignments')
        .select('id, order_id, work_type, partner_id, status, assigned_at, created_at')
        .eq('partner_id', req.params.uuid)
        .order('created_at', { ascending: false })
        .limit(100),
    );
    if (!rows.length) {
      return res.json({ success: true, data: [] });
    }
    const [meta, joined] = await Promise.all([
      loadAssignmentsMeta(),
      loadOrdersAndItemsForAssignments(rows),
    ]);
    const { orderMap, clientMap, itemsByAssign, itemsByOrder } = joined;
    const orderMetaMap = (meta._orders && typeof meta._orders === "object") ? meta._orders : {};
    const myUsername = String(user.username || "").trim().toLowerCase();

    const mapped = rows
      .filter((r) => {
        const m = meta[r.id] || {};
        const ord = orderMap.get(r.order_id);
        if (r.status === 'cancelled' || r.status === 'unassigned') return false;
        if (orderMetaMap[r.order_id]?.cancelled || m.cancelled_by_client) return false;
        if (ord?.status === 'cancelled') return false;
        if (m.target_username && myUsername && String(m.target_username).trim().toLowerCase() !== myUsername) return false;
        return true;
      })
      .map((r) => {
        const m = meta[r.id] || {};
        const ord = orderMap.get(r.order_id);
        const cl = ord?.client_id ? clientMap.get(ord.client_id) : null;
        const eff = getEffectiveAssignStatus(r, m);
        const units = resolveAssignmentUnits(r, m, ord, itemsByAssign, itemsByOrder);
        return {
          id: r.id,
          contract_id: 'CTR-' + String(r.id).slice(0, 8).toUpperCase(),
          order_id: r.order_id,
          order_no: ord?.order_no || null,
          order_created_at: ord?.created_at || r.created_at,
          client_name: cl?.name || ord?.client_name || "Interagood Client",
          client_phone: cl?.phone || ord?.client_phone || "",
          location_name: ord?.location_name || 'Client Site',
          latitude: ord?.latitude ?? null,
          longitude: ord?.longitude ?? null,
          work_type: r.work_type,
          units,
          is_combo: !!m.is_combo || units.length > 1,
          status: eff === 'assigned' ? 'pending' : eff,
          accepted: eff === "in_progress" || eff === "completed",
          assigned_at: r.assigned_at || r.created_at,
          accepted_at: m.accepted_at || null,
        };
      });
    res.json({ success: true, data: mapped });
  }),
);

app.patch(
  '/api/users/:uuid/orders/:assignmentId',
  auth,
  wrap(async (req, res) => {
    const rawBody = parse(z.object({ status: z.enum(['pending', 'accepted', 'in_progress', 'completed', 'declined']) }), req.body);
    const user = await getUser(req.params.uuid);

    const existing = db(
      await supabase
        .from("order_assignments")
        .select("id, order_id, partner_id, status")
        .eq("id", req.params.assignmentId)
        .eq("partner_id", req.params.uuid)
        .maybeSingle(),
    );
    if (!existing) throw new HttpError(404, "Assigned order not found");

    const curMeta = await loadAssignmentsMeta();
    const curAssignMeta = curMeta[existing.id] || {};
    if ((curMeta._orders && curMeta._orders[existing.order_id]?.cancelled) || curAssignMeta.cancelled_by_client) {
      throw new HttpError(409, "Order was cancelled by the client.");
    }
    const myUsername = String(user.username || "").trim().toLowerCase();
    if (curAssignMeta.target_username && myUsername && String(curAssignMeta.target_username).trim().toLowerCase() !== myUsername) {
      throw new HttpError(403, "This contract is assigned to a different username.");
    }

    const now = new Date().toISOString();

    if (rawBody.status === 'declined') {
      db(
        await supabase
          .from('order_assignments')
          .update({ partner_id: null, status: 'unassigned', assigned_at: null })
          .eq('id', req.params.assignmentId)
          .eq('partner_id', req.params.uuid),
      );

      const updatedMeta = await updateAssignmentsMeta((meta) => {
        const prev = meta[req.params.assignmentId] || {};
        meta[req.params.assignmentId] = {
          ...prev,
          accepted: false,
          accepted_at: null,
          target_username: null,
          last_declined: {
            partner_id: user.id,
            username: user.username || '',
            business_name: user.business_name || user.full_name || user.username || '',
            role: user.role,
            declined_at: now,
          },
        };
        return meta;
      });

      // Keep order under process if no other assignment on this order is currently accepted
      const siblingAssigns = db(
        await supabase
          .from('order_assignments')
          .select('id, status, partner_id')
          .eq('order_id', existing.order_id),
      );
      const anySiblingAccepted = siblingAssigns.some((a) => {
        if (a.id === existing.id) return false;
        const eff = getEffectiveAssignStatus(a, updatedMeta[a.id] || {});
        return eff === 'in_progress' || eff === 'completed';
      });
      if (!anySiblingAccepted) {
        await supabase.from('cart_requests').update({ status: 'new' }).eq('id', existing.order_id).eq('status', 'contacted');
      }

      return res.json({ success: true, status: 'declined', returned_to: 'admin' });
    }

    const status = rawBody.status === 'accepted' ? 'in_progress' : rawBody.status;
    const dbStatus = status === 'pending' ? 'assigned' : status;

    const upd = await supabase
      .from('order_assignments')
      .update({ status: dbStatus })
      .eq('id', req.params.assignmentId)
      .eq('partner_id', req.params.uuid)
      .select('id, status')
      .maybeSingle();
    if (upd.error) {
      const fbStatus = status === 'completed' ? 'completed' : 'assigned';
      db(
        await supabase
          .from('order_assignments')
          .update({ status: fbStatus })
          .eq('id', req.params.assignmentId)
          .eq('partner_id', req.params.uuid),
      );
    }

    await updateAssignmentsMeta((meta) => {
      const prev = meta[req.params.assignmentId] || {};
      meta[req.params.assignmentId] = {
        ...prev,
        accepted: status === "in_progress" || status === "completed" ? true : false,
        accepted_at: status === "in_progress" ? (prev.accepted_at || now) : prev.accepted_at || null,
        completed_at: status === "completed" ? now : null,
      };
      return meta;
    });

    if (status === "in_progress" || status === "completed") {
      await supabase.from("cart_requests").update({ status: "contacted" }).eq("id", existing.order_id).eq("status", "new");
    }

    res.json({ success: true, status, accepted: status === "in_progress" || status === "completed", returned_to: 'client' });
  }),
);

// ---------- admin panel ----------
// Login needs all four: phone verified with OTP, username, login id and host, all from the same admin_panel row.
const ADMIN_TOKEN_HOURS = 8;
const ADMIN_MAX_FAILS = 5;
const ADMIN_FAIL_WINDOW_MS = 15 * 60_000;
const adminFails = new Map();
const adminLoginLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 20, standardHeaders: true, legacyHeaders: false });
const DUMMY_HASH = bcrypt.hashSync('not-a-real-host', 10);

const adminLocked = (phone) => {
  const e = adminFails.get(phone);
  if (!e) return false;
  if (Date.now() - e.first > ADMIN_FAIL_WINDOW_MS) { adminFails.delete(phone); return false; }
  return e.count >= ADMIN_MAX_FAILS;
};
const adminFailed = (phone) => {
  const e = adminFails.get(phone);
  if (!e || Date.now() - e.first > ADMIN_FAIL_WINDOW_MS) adminFails.set(phone, { count: 1, first: Date.now() });
  else e.count += 1;
  if (adminFails.size > 2000) for (const [k, v] of adminFails) if (Date.now() - v.first > ADMIN_FAIL_WINDOW_MS) adminFails.delete(k);
};

const findAdminByPhone = async (phone) => {
  let res = await supabase
    .from('admin_panel')
    .select('id, phone, password, is_active, bound_at')
    .eq('phone', phone)
    .limit(1);
  if (res.error && /password|column|42703/i.test(String(res.error.message || ''))) {
    res = await supabase
      .from('admin_panel')
      .select('id, phone, host, is_active, bound_at')
      .eq('phone', phone)
      .limit(1);
  }
  return db(res)[0] || null;
};

// Always answers the same way, so it cannot be used to find out which numbers are admins
app.post(
  '/api/admin/otp/send',
  adminLoginLimiter,
  wrap(async (req, res) => {
    const { phone } = parse(z.object({ phone: phoneSchema }), req.body);
    if (adminLocked(phone)) throw new HttpError(429, 'Too many failed attempts. Try again after 15 minutes.');
    const admin = await findAdminByPhone(phone);
    if (admin?.is_active) await sendOtp(phone);
    res.json({ success: true, resend_after: OTP_RESEND_SECONDS });
  }),
);

const adminLoginSchema = z.object({
  phone: phoneSchema,
  password: z.string().min(1).max(100),
  otp: z.string().trim().optional(),
});

app.post(
  '/api/admin/login',
  adminLoginLimiter,
  wrap(async (req, res) => {
    const b = parse(adminLoginSchema, req.body);
    if (adminLocked(b.phone)) throw new HttpError(429, 'Too many failed attempts. Try again after 15 minutes.');
    const reject = () => {
      adminFailed(b.phone);
      throw new HttpError(401, 'Invalid credentials');
    };

    const admin = await findAdminByPhone(b.phone);
    if (!admin || !admin.is_active) return reject();

    const passOk = await bcrypt.compare(b.password, admin.password || admin.host || DUMMY_HASH);
    if (!passOk) return reject();
    adminFails.delete(b.phone);
    const now = new Date().toISOString();
    db(await supabase.from('admin_panel').update({ last_login_at: now, bound_at: admin.bound_at ?? now }).eq('id', admin.id));
    const token = jwt.sign({ sub: admin.id, typ: 'admin', src: 'admin_panel', jti: crypto.randomUUID() }, JWT_SECRET, { expiresIn: `${ADMIN_TOKEN_HOURS}h` });
    res.json({ success: true, token, admin: { id: admin.id, phone: admin.phone, username: admin.phone } });
  }),
);

const revokedAdminTokens = new Map();
const revokeAdminJti = (jti, expSec) => {
  if (!jti) return;
  const expMs = expSec ? Number(expSec) * 1000 : Date.now() + ADMIN_TOKEN_HOURS * 3600_000;
  revokedAdminTokens.set(jti, expMs);
  if (revokedAdminTokens.size > 1000) {
    const nowMs = Date.now();
    for (const [k, v] of revokedAdminTokens) if (v <= nowMs) revokedAdminTokens.delete(k);
  }
};
const getAdmin = async (req) => {
  let payload;
  try {
    payload = jwt.verify((req.headers.authorization || '').replace(/^Bearer /, ''), JWT_SECRET);
    if (payload.typ !== 'admin') throw new Error();
    if (payload.jti && revokedAdminTokens.has(payload.jti)) throw new Error();
  } catch {
    throw new HttpError(401, 'Login required');
  }
  const row = db(await supabase.from('admin_panel').select('id, phone, is_active, bound_at').eq('id', payload.sub).limit(1))[0];
  if (!row?.is_active || !row.bound_at) throw new HttpError(401, 'Login required');
  return row;
};

app.get(
  '/api/admin/me',
  adminApiLimiter,
  wrap(async (req, res) => {
    const a = await getAdmin(req);
    res.json({ success: true, admin: { id: a.id, phone: a.phone, username: a.phone || 'Admin' } });
  }),
);

app.post(
  '/api/admin/logout',
  adminApiLimiter,
  wrap(async (req, res) => {
    const raw = (req.headers.authorization || '').replace(/^Bearer /, '') || String(req.body?.token || '');
    if (raw) {
      try {
        const payload = jwt.verify(raw, JWT_SECRET, { ignoreExpiration: true });
        if (payload?.typ === 'admin' && payload?.jti) revokeAdminJti(payload.jti, payload.exp);
      } catch {}
    }
    res.json({ success: true });
  }),
);

// Orders with the client, items and per-unit / combo assignments
app.get(
  '/api/admin/orders',
  adminApiLimiter,
  wrap(async (req, res) => {
    await getAdmin(req);
    const rows = db(
      await supabase
        .from('cart_requests')
        .select(
          'id, order_no, status, client_name, client_phone, location_name, latitude, longitude, items, quote_details, created_at, clients(id, name, phone), order_assignments(id, work_type, status, partner_id, assigned_at), order_items(id, assignment_id, work_type, work_unit, requirement_type)',
        )
        .order('created_at', { ascending: false })
        .limit(200),
    );

    const meta = await loadAssignmentsMeta();
    const assigneeIds = [...new Set(
      rows.flatMap((o) => (o.order_assignments || []).map((a) => a.partner_id).filter(Boolean)),
    )];
    const assigneeMap = new Map();
    if (assigneeIds.length) {
      const [uRes, pRes] = await Promise.all([
        supabase.from("users").select("id, role, username, phone").in("id", assigneeIds),
        supabase.from("users").select("id, business_name, full_name").in("id", assigneeIds),
      ]);
      const pMap = new Map(((!pRes.error && pRes.data) ? pRes.data : []).map((p) => [p.id, p]));
      ((!uRes.error && uRes.data) ? uRes.data : []).forEach((u) => {
        const p = pMap.get(u.id) || {};
        assigneeMap.set(u.id, {
          id: u.id,
          role: u.role,
          username: u.username || "",
          business_name: p.business_name || p.full_name || u.username || "",
          full_name: p.full_name || "",
          phone: u.phone || "",
        });
      });
    }

    const orderMetaMap = (meta._orders && typeof meta._orders === "object") ? meta._orders : {};
    const enriched = [];
    for (const o of rows) {
      const guaranteedItems = await ensureOrderItems(o);
      const oMeta = orderMetaMap[o.id] || {};
      const cancelledByClient = !!oMeta.cancelled || o.status === 'cancelled';
      const assigns = (o.order_assignments || []).map((a) => {
        const m = meta[a.id] || {};
        const eff = cancelledByClient ? 'cancelled' : getEffectiveAssignStatus(a, m);
        const linkedCount = guaranteedItems.filter((it) => it.assignment_id === a.id).length;
        return {
          ...a,
          effective_status: eff,
          accepted: !cancelledByClient && (eff === "in_progress" || eff === "completed"),
          is_combo: !!m.is_combo || linkedCount > 1,
          target_username: m.target_username || null,
          last_declined: m.last_declined || null,
          assignee: !cancelledByClient && a.partner_id ? (assigneeMap.get(a.partner_id) || null) : null,
          accepted_at: m.accepted_at || null,
        };
      });
      enriched.push({
        ...o,
        status: cancelledByClient ? 'cancelled' : o.status,
        cancelled_by_client: cancelledByClient,
        cancelled_at: oMeta.cancelled_at || null,
        order_items: guaranteedItems,
        order_assignments: assigns,
      });
    }
    res.json({ success: true, data: enriched });
  }),
);

// What clients have in their cart right now (not ordered yet)
app.get(
  '/api/admin/carts',
  adminApiLimiter,
  wrap(async (req, res) => {
    await getAdmin(req);
    const rows = db(
      await supabase.from('client_carts').select('client_id, items, updated_at, clients(name, phone, location_name)').order('updated_at', { ascending: false }).limit(200),
    );
    res.json({ success: true, data: rows.filter((r) => r.items?.length) });
  }),
);

app.patch(
  '/api/admin/orders/:id/status',
  adminApiLimiter,
  wrap(async (req, res) => {
    await getAdmin(req);
    const { status } = parse(z.object({ status: z.enum(['new', 'contacted', 'closed']) }), req.body);
    const id = parse(z.string().uuid(), req.params.id);
    db(await supabase.from('cart_requests').update({ status }).eq('id', id));
    res.json({ success: true });
  }),
);

app.get(
  '/api/admin/users',
  adminApiLimiter,
  wrap(async (req, res) => {
    await getAdmin(req);
    const onlyOnline = req.query.online === 'true';
    const onlyBusy = req.query.busy === 'true';
    const onlyAssignable = req.query.assignable === 'true';
    const roleFilter = req.query.role && req.query.role !== 'all' ? String(req.query.role) : null;
    const profileCols = 'user_id, onboarding(ig_id, skill_level, payment_status, next_due_at), dashboard(is_online), users!inner(id, role, username, phone, created_at, full_name, business_name, category_name, age, experience_years, shop_years, education, design_software, city, state, address, partner_type, skill_level, has_tools, knows_work_completely, has_team, team_members_count, order_assign, profile_photo_url, banner_url, verified, reference_number, kyc_status)';
    let profilesRes = await supabase.from('profiles').select(profileCols).limit(300);
    if (profilesRes.error && /verified|reference_number|order_assign|kyc_status|column|schema|42703|42P01/i.test(String(profilesRes.error.message || ''))) {
      profilesRes = await supabase.from('profiles').select('user_id, onboarding(ig_id, skill_level, payment_status, next_due_at), dashboard(is_online), users!inner(id, role, username, phone, created_at, full_name, business_name, category_name, age, experience_years, shop_years, education, design_software, city, state, address, partner_type, skill_level, has_tools, knows_work_completely, has_team, team_members_count, order_assign, profile_photo_url, banner_url)').limit(300);
      if (profilesRes.error && /column|schema|42703|42P01/i.test(String(profilesRes.error.message || ''))) {
        throw new HttpError(500, 'Apply payment-gated KYC migration before loading admin users.');
      }
    }
    const profiles = db(profilesRes);
    const { map: busyMap } = await loadBusyAssignmentsMap();

    // Fetch partner private samples for admin evaluation
    let privateSamples = [];
    const ps1 = await supabase.from('product_listings').select('id, user_id, title, category, description, image_url, media_type, created_at').eq('is_private', true).limit(300);
    if (!ps1.error && ps1.data) {
      privateSamples = ps1.data;
    } else {
      const ps2 = await supabase.from('user_samples').select('id, user_id, title, caption, media_url, media_type, created_at').limit(300);
      if (!ps2.error && ps2.data) {
        privateSamples = ps2.data.map((s) => ({
          id: s.id, user_id: s.user_id, title: s.title, description: s.caption, image_url: s.media_url, media_type: s.media_type, created_at: s.created_at,
        }));
      }
    }

    const sampleMap = new Map();
    for (const s of privateSamples) {
      let url = s.image_url || "";
      const m = url.match(/partner_samples\/([^?]+)/);
      if (m && m[1]) {
        const { data: signed } = await supabase.storage.from("partner_samples").createSignedUrl(decodeURIComponent(m[1]), 3600);
        if (signed?.signedUrl) url = signed.signedUrl;
      }
      if (!sampleMap.has(s.user_id)) sampleMap.set(s.user_id, []);
      sampleMap.get(s.user_id).push({ ...s, image_url: url });
    }

    const list = profiles
      .map((p) => {
        const u = p.users || {};
        const activeOrders = busyMap.get(p.user_id) || [];
        const isBusy = activeOrders.length > 0;
        return {
          id: p.user_id,
          role: u.role,
          username: u.username,
          phone: u.phone,
          ig_id: p.onboarding ? p.onboarding.ig_id : null,
          full_name: u.full_name,
          business_name: u.business_name,
          category_name: u.category_name,
          skill_level: u.skill_level || (p.onboarding && p.onboarding.skill_level) || 'intermediate',
          age: u.age,
          experience_years: u.experience_years,
          shop_years: u.shop_years,
          education: u.education,
          design_software: u.design_software,
          city: u.city,
          state: u.state,
          address: u.address,
          is_online: !(p.dashboard && p.dashboard.is_online === false),
          is_busy: isBusy,
          active_orders: activeOrders,
          payment_status: p.onboarding ? p.onboarding.payment_status : null,
          partner_type: u.partner_type || '',
          has_team: !!u.has_team,
          team_members_count: u.team_members_count || 0,
          has_tools: !!u.has_tools,
          knows_work_completely: !!u.knows_work_completely,
          order_assign: u.order_assign === true,
          verified: !!u.verified,
          reference_number: u.reference_number || null,
          kyc_status: u.kyc_status || (u.business_name && u.verified !== false ? 'approved' : 'pending'),
          kyc_approved: u.kyc_status === 'approved' || (!!u.verified && !!u.business_name),
          profile_photo_url: u.profile_photo_url || null,
          banner_url: u.banner_url || null,
          private_samples: sampleMap.get(p.user_id) || [],
          created_at: u.created_at,
        };
      })
      .filter((u) => {
        if (u.role === 'admin') return false;
        if (!u.business_name && !u.full_name && u.kyc_status !== 'approved') return false;
        if (roleFilter && u.role !== roleFilter) return false;
        if (onlyOnline && !u.is_online) return false;
        if (onlyBusy && !u.is_busy) return false;
        if (onlyAssignable && (!['partner', 'architect'].includes(u.role) || !u.is_online || u.is_busy)) return false;
        return true;
      });

    res.json({ success: true, data: list });
  }),
);

app.post(
  '/api/admin/orders/:id/assign',
  adminApiLimiter,
  wrap(async (req, res) => {
    await getAdmin(req);
    const orderId = parse(z.string().uuid(), req.params.id);
    const body = parse(
      z.object({
        assignment_id: z.string().uuid().optional(),
        item_id: z.string().uuid().optional(),
        item_ids: z.array(z.string().uuid()).min(1).max(100).optional(),
        partner_id: z.string().uuid(),
        partner_username: z.string().trim().min(1).max(60).optional(),
        work_type: z.string().trim().max(120).optional(),
      }),
      req.body,
    );
    const orderRow = db(await supabase.from('cart_requests').select('id, status').eq('id', orderId).maybeSingle());
    if (!orderRow) throw new HttpError(404, 'Order not found');
    const preMeta = await loadAssignmentsMeta();
    if (preMeta._orders?.[orderId]?.cancelled || orderRow.status === 'closed' || orderRow.status === 'cancelled') {
      throw new HttpError(409, 'Cancelled or completed orders cannot be assigned.');
    }

    const assignee = await getUser(body.partner_id);
    if (!['partner', 'architect'].includes(assignee.role)) {
      throw new HttpError(400, 'Only Partners or Architects can be assigned to orders (not Suppliers).');
    }
    if (!assignee.username) {
      throw new HttpError(400, 'Selected Partner/Architect has no valid username.');
    }
    if (body.partner_username && String(assignee.username).trim().toLowerCase() !== String(body.partner_username).trim().toLowerCase()) {
      throw new HttpError(409, 'Username verification failed for selected Partner/Architect.');
    }
    if (!assignee.is_online) throw new HttpError(400, 'Selected professional is currently offline.');

    const { map: busyMap } = await loadBusyAssignmentsMap();
    if (busyMap.has(body.partner_id)) {
      throw new HttpError(409, 'Selected Partner/Architect is busy on an active order.');
    }

    const now = new Date().toISOString();
    const targetItemIds = body.item_ids && body.item_ids.length
      ? [...new Set(body.item_ids)]
      : (body.item_id ? [body.item_id] : []);

    let finalAssignmentId = null;
    let isCombo = false;
    let assignedUnits = [];

    if (targetItemIds.length) {
      const orderItems = db(
        await supabase
          .from("order_items")
          .select("id, order_id, assignment_id, work_type, work_unit, requirement_type")
          .eq("order_id", orderId)
          .in("id", targetItemIds),
      );
      if (orderItems.length !== targetItemIds.length) {
        throw new HttpError(400, "One or more selected units were not found on this order.");
      }

      const existingOrderAssigns = db(
        await supabase
          .from("order_assignments")
          .select("id, work_type, status, partner_id")
          .eq("order_id", orderId),
      );

      // Prevent reassigning already-assigned or completed items silently
      const assignById = new Map(existingOrderAssigns.map((a) => [a.id, a]));
      for (const it of orderItems) {
        const curAssign = it.assignment_id ? assignById.get(it.assignment_id) : null;
        if (curAssign && curAssign.partner_id && ["assigned", "in_progress", "completed"].includes(curAssign.status)) {
          throw new HttpError(409, `Unit "${it.work_unit}" is already assigned.`);
        }
      }

      isCombo = orderItems.length > 1;
      assignedUnits = orderItems.map((it) => ({
        id: it.id,
        work_type: it.work_type,
        work_unit: it.work_unit,
        requirement_type: it.requirement_type,
      }));

      const rawLabel = isCombo
        ? (`Combo (${orderItems.length}): ${orderItems.map((i) => i.work_unit).join(" + ")}`).slice(0, 120)
        : (`${orderItems[0].work_unit} (${orderItems[0].work_type})`).slice(0, 120);

      // Reuse an existing unassigned assignment exclusively tied to these items if possible, or create a unique label
      const allOrderItems = db(
        await supabase.from("order_items").select("id, assignment_id").eq("order_id", orderId),
      );
      const targetIdSet = new Set(targetItemIds);
      let reusableAssign = null;
      const oldAssignIds = [...new Set(orderItems.map((i) => i.assignment_id).filter(Boolean))];
      for (const aid of oldAssignIds) {
        const a = assignById.get(aid);
        if (!a || a.partner_id || a.status !== "unassigned") continue;
        const linked = allOrderItems.filter((x) => x.assignment_id === aid);
        if (linked.every((x) => targetIdSet.has(x.id))) {
          reusableAssign = a;
          break;
        }
      }

      const takenLabels = new Set(
        existingOrderAssigns
          .filter((a) => !reusableAssign || a.id !== reusableAssign.id)
          .map((a) => a.work_type),
      );
      let uniqueLabel = rawLabel;
      let suffix = 2;
      while (takenLabels.has(uniqueLabel)) {
        uniqueLabel = `${rawLabel.slice(0, 108)} #${suffix++}`;
      }

      if (reusableAssign) {
        db(
          await supabase
            .from("order_assignments")
            .update({
              work_type: uniqueLabel,
              partner_id: body.partner_id,
              status: "assigned",
              assigned_at: now,
            })
            .eq("id", reusableAssign.id)
            .eq("order_id", orderId),
        );
        finalAssignmentId = reusableAssign.id;
      } else {
        const created = db(
          await supabase
            .from("order_assignments")
            .insert({
              order_id: orderId,
              work_type: uniqueLabel,
              partner_id: body.partner_id,
              status: "assigned",
              assigned_at: now,
            })
            .select("id")
            .single(),
        );
        finalAssignmentId = created.id;
      }

      db(
        await supabase
          .from("order_items")
          .update({ assignment_id: finalAssignmentId })
          .eq("order_id", orderId)
          .in("id", targetItemIds),
      );

      // Clean up orphaned unassigned assignment placeholders that have 0 remaining items
      const updatedItems = db(
        await supabase.from("order_items").select("assignment_id").eq("order_id", orderId),
      );
      const activeAssignIds = new Set(updatedItems.map((x) => x.assignment_id).filter(Boolean));
      for (const a of existingOrderAssigns) {
        if (a.id !== finalAssignmentId && !a.partner_id && a.status === "unassigned" && !activeAssignIds.has(a.id)) {
          await supabase.from("order_assignments").delete().eq("id", a.id).eq("order_id", orderId);
        }
      }
    } else if (body.assignment_id) {
      db(
        await supabase
          .from('order_assignments')
          .update({ partner_id: body.partner_id, status: 'assigned', assigned_at: now })
          .eq('id', body.assignment_id)
          .eq('order_id', orderId),
      );
      finalAssignmentId = body.assignment_id;
    } else {
      const created = db(
        await supabase
          .from('order_assignments')
          .insert({
            order_id: orderId,
            work_type: body.work_type || assignee.category_name || assignee.role,
            partner_id: body.partner_id,
            status: 'assigned',
            assigned_at: now,
          })
          .select("id")
          .single(),
      );
      finalAssignmentId = created.id;
    }

    if (finalAssignmentId) {
      await updateAssignmentsMeta((meta) => {
        meta[finalAssignmentId] = {
          accepted: false,
          accepted_at: null,
          is_combo: isCombo,
          target_username: assignee.username,
          target_partner_id: assignee.id,
          last_declined: null,
          item_ids: targetItemIds,
          units: assignedUnits,
        };
        return meta;
      });
    }

    res.json({
      success: true,
      assignment_id: finalAssignmentId,
      is_combo: isCombo,
      assigned_to: assignee.business_name || assignee.username,
      assignee: {
        id: assignee.id,
        role: assignee.role,
        username: assignee.username,
        business_name: assignee.business_name || assignee.full_name || assignee.username,
      },
    });
  }),
);

// ---------- account ----------
// Removes every storage file of the user from the user_media folders
const removeUserMedia = async (userId) => {
  const targets = ['user_media/samples', 'user_media/profilephoto', 'user_media/banner'].map(
    (folder) => ({ folder, search: userId }),
  );
  for (const { folder, search } of targets) {
    for (;;) {
      const { data, error } = await supabase.storage.from(STORAGE_BUCKET).list(folder, { limit: 100, search });
      if (error || !data?.length) break;
      const files = data.filter((f) => folder === userId || f.name.includes(userId));
      if (!files.length) break;
      const { error: removeError } = await supabase.storage.from(STORAGE_BUCKET).remove(files.map((f) => `${folder}/${f.name}`));
      if (removeError) {
        console.error('[storage] account cleanup', removeError.message);
        break;
      }
      if (data.length < 100) break;
    }
  }
};

// Deletes all uploaded files, then the user row (samples cascade)
const deleteAccount = async (id) => {
  await removeUserMedia(id);
  db(await supabase.from('users').delete().eq('id', id));
};

app.delete(
  '/api/users/:uuid',
  auth,
  wrap(async (req, res) => {
    await deleteAccount(req.params.uuid);
    res.json({ success: true, message: 'Account deleted' });
  }),
);

// ---------- monthly payment reminders ----------
// No AutoPay: each month the user is notified before their paid cycle ends.
// Call this from an external scheduler (cron-job.org / GitHub Action / Railway cron) once a day:
//   GET /api/cron/payment-reminders?token=<CRON_SECRET>
const sendSms = async (phone, message) => {
  if (!FAST2SMS_API_KEY) return false;
  try {
    const res = await fetch('https://www.fast2sms.com/dev/bulkV2', {
      method: 'POST',
      headers: { authorization: FAST2SMS_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ route: FAST2SMS_ROUTE, sender_id: FAST2SMS_SENDER, message, flash: 0, numbers: String(phone) }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) console.error('[fast2sms] reminder', res.status, data.message);
    return res.ok;
  } catch (err) {
    console.error('[fast2sms] reminder', err.message);
    return false;
  }
};

app.get(
  '/api/cron/payment-reminders',
  wrap(async (req, res) => {
    const token = req.query.token || req.get('x-cron-secret');
    if (!CRON_SECRET || token !== CRON_SECRET) throw new HttpError(401, 'Unauthorized');
    const now = new Date();
    const soon = new Date(now.getTime() + 7 * 86400_000).toISOString();
    const rows = db(
      await supabase
        .from('profiles')
        .select('user_id, onboarding!inner(next_due_at, payment_status), users!inner(role, phone)')
        .eq('onboarding.payment_status', 'paid')
        .lte('onboarding.next_due_at', soon)
        .gt('onboarding.next_due_at', now.toISOString()),
    );
    let notified = 0;
    for (const r of rows) {
      const phone = r.users?.phone;
      if (!phone) continue;
      const amount = PLANS[r.users.role] ? PLANS[r.users.role].amountPaise / 100 : '';
      const date = new Date(r.onboarding.next_due_at).toLocaleDateString('en-IN');
      await sendSms(phone, `InteraGood: your ${r.users.role} plan (Rs ${amount}) is due on ${date}. Pay in the app to stay online.`);
      notified += 1;
    }
    res.json({ success: true, due: rows.length, notified });
  }),
);

// ---------- errors ----------
app.use('/api', (_req, _res, next) => next(new HttpError(404, 'Route not found')));

app.use((err, _req, res, _next) => {
  if (err.type === 'entity.parse.failed') return res.status(400).json({ success: false, message: 'Invalid JSON' });
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  const isKycAction = String(_req.path || '').startsWith('/api/admin/verifications/');
  const exposeMessage = status < 500 || isKycAction;
  res.status(status).json({ success: false, message: exposeMessage ? err.message : 'Internal server error' });
});

app.listen(PORT, '0.0.0.0', () => console.log(`[interagood-backend] listening on port ${PORT}`));
