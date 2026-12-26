import { Container, getContainer } from '@cloudflare/containers';

// Every backend setting from Railway is passed to the container unchanged.
// Add Worker secrets with: npx wrangler secret put <NAME>
const ENV_KEYS = [
  'SUPABASE_URL',
  'SUPABASE_ANON_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
  'SUPABASE_JWT_SECRET',
  'SUPABASE_DB_URL',
  'JWT_SECRET',
  'JWT_REFRESH_SECRET',
  'JWT_ACCESS_EXPIRES_IN',
  'JWT_REFRESH_EXPIRES_IN',
  'CORS_ORIGIN',
  'STORAGE_BUCKET',
  'GUIDE_BUCKET',
  'SITE_IMAGES_BUCKET',
  'FAST2SMS_API_KEY',
  'FAST2SMS_OTP_ID',
  'OTP_TTL_MINUTES',
  'FAST2SMS_ROUTE',
  'FAST2SMS_SENDER',
  'SIGNUP_OTP_REQUIRED',
  'RAZORPAY_KEY_ID',
  'RAZORPAY_KEY_SECRET',
  'RAZORPAY_WEBHOOK_SECRET',
  'RAZORPAY_PLAN_ID',
  'RAZORPAY_PARTNER_PLAN_ID',
  'PAYU_MERCHANT_KEY',
  'PAYU_KEY',
  'PAYU_MERCHANT_SALT',
  'PAYU_SALT',
  'PAYU_MODE',
  'PAYU_BASE_URL',
  'PAYU_VERIFY_URL',
  'AGORA_APP_ID',
  'AGORA_APP_CERTIFICATE',
  'CRON_SECRET',
  'APP_URL',
  'API_PUBLIC_URL',
  'PAYMENT_TEST_MODE',
];

export class InteragoodBackend extends Container {
  defaultPort = 3000;
  // One always-on instance, like Railway. This keeps in-memory OTP throttles
  // and the rejected-signup cleanup timer running.
  sleepAfter = '10m';
  enableInternet = true;

  constructor(ctx, env) {
    super(ctx, env);
    const vars = { NODE_ENV: 'production', PORT: '3000' };
    for (const key of ENV_KEYS) {
      if (env[key] !== undefined && env[key] !== null) vars[key] = String(env[key]);
    }
    this.envVars = vars;
  }

  // Do not stop on idle; renew the activity timer instead.
  async onActivityExpired() {
    this.renewActivityTimeout();
  }

  onStart() {
    console.log('[interagood-backend] container started');
  }

  onError(error) {
    console.error('[interagood-backend] container error', error);
  }
}

export default {
  async fetch(request, env) {
    const container = getContainer(env.INTERAGOOD_BACKEND);
    return container.fetch(request);
  },
};
