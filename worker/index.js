import { DurableObject } from 'cloudflare:workers';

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

const PORT = 3000;
// Cloudflare allows up to 6 hours of idle time. The container stays warm for
// normal use and restarts on the next request after a long idle period.
const INACTIVITY_TIMEOUT_MS = 6 * 60 * 60 * 1000;

function containerEnv(env) {
  const vars = { NODE_ENV: 'production', PORT: String(PORT) };
  for (const key of ENV_KEYS) {
    if (env[key] !== undefined && env[key] !== null) vars[key] = String(env[key]);
  }
  return vars;
}

export class InteragoodBackend extends DurableObject {
  starting;

  constructor(ctx, env) {
    super(ctx, env);
    this.appEnv = env;
    const container = ctx.container;
    if (container?.running) {
      void ctx.blockConcurrencyWhile(() => container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS));
    }
  }

  async fetch(request) {
    // Concurrent requests share startup and readiness checks.
    this.starting ??= this.startAndWaitForPort().finally(() => {
      this.starting = undefined;
    });
    await this.starting;

    const url = new URL(request.url);
    url.protocol = 'http:';
    url.host = 'container';
    const forwarded = new Request(url, request);
    forwarded.headers.delete('host');

    // Keep the real client IP for Express rate limits and logs.
    const clientIp = request.headers.get('cf-connecting-ip');
    if (clientIp) {
      const prior = request.headers.get('x-forwarded-for');
      forwarded.headers.set('x-forwarded-for', prior ? `${prior}, ${clientIp}` : clientIp);
    }

    return this.ctx.container.getTcpPort(PORT).fetch(forwarded);
  }

  async startAndWaitForPort() {
    const container = this.ctx.container;
    if (!container) throw new Error('No container is configured for this Durable Object');

    if (!container.running) {
      container.start({
        image: container.images.app,
        instance: 'standard-1',
        enableInternet: true,
        env: containerEnv(this.appEnv),
      });
      this.ctx.waitUntil(
        container
          .monitor()
          .then(() => console.log('[interagood-backend] container exited'))
          .catch((error) => console.error('[interagood-backend] container error', error)),
      );
    }
    await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);

    const port = container.getTcpPort(PORT);
    let lastError;
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        const response = await port.fetch('http://container/health', {
          signal: AbortSignal.timeout(1000),
        });
        await response.body?.cancel();
        if (!response.ok) throw new Error(`Health check returned ${response.status}`);
        return;
      } catch (error) {
        lastError = error;
        await scheduler.wait(200);
      }
    }
    throw new Error(`Container did not become ready on port ${PORT}`, { cause: lastError });
  }
}

export default {
  fetch(request, env) {
    // One singleton container, like Railway, so in-memory OTP throttles work.
    return env.INTERAGOOD_BACKEND.getByName('cf-singleton-container').fetch(request);
  },
};
