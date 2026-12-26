import type { GatewayConfig, ProviderMode } from './types.ts';

function parseBool(val: string | undefined, fallback = false): boolean {
  if (val === undefined) return fallback;
  return val.trim().toLowerCase() === 'true';
}

function deriveOrigin(rawUrl: string, fallback = 'http://n8n:5678'): string {
  try {
    return new URL(rawUrl).origin;
  } catch {
    return fallback;
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const waCloudEnabled = parseBool(env.WA_CLOUD_ENABLED, false);
  const providerRaw = (env.PROVIDER_MODE || '').trim().toLowerCase();
  const providerMode: ProviderMode =
    providerRaw === 'baileys' && !waCloudEnabled
      ? 'baileys'
      : providerRaw === 'simulator'
        ? 'simulator'
        : 'cloud_api';
  const n8nReplyWebhookUrl =
    env.N8N_REPLY_WEBHOOK_URL || 'http://n8n:5678/webhook/cb-whatsapp-reply';
  const n8nWebhookBase = (env.N8N_WEBHOOK_BASE || '').trim()
    ? deriveOrigin(env.N8N_WEBHOOK_BASE!.trim(), 'http://n8n:5678')
    : deriveOrigin(n8nReplyWebhookUrl, 'http://n8n:5678');
  const n8nStatusWebhookUrl =
    (env.N8N_STATUS_WEBHOOK_URL || '').trim() ||
    `${n8nWebhookBase}/webhook/cb-whatsapp-status`;

  return {
    PORT: Number(env.PORT) || 3000,
    HOST: env.HOST || '0.0.0.0',
    SESSION_ID: env.SESSION_ID || 'cb-whatsapp-session',
    PROVIDER_MODE: providerMode,
    WA_CLOUD_ENABLED: providerMode === 'cloud_api',
    WA_GRAPH_VERSION: env.WA_GRAPH_VERSION || 'v24.0',
    WA_PHONE_NUMBER_ID: env.WA_PHONE_NUMBER_ID || '',
    WA_ACCESS_TOKEN: env.WA_ACCESS_TOKEN || '',
    WA_VERIFY_TOKEN: env.WA_VERIFY_TOKEN || '',
    WA_APP_SECRET: env.WA_APP_SECRET || '',
    SUPPORT_ALERT_TEMPLATE_NAME: (env.SUPPORT_ALERT_TEMPLATE_NAME || '').trim(),
    POSTGRES_HOST: (env.POSTGRES_HOST || '').trim(),
    POSTGRES_PORT: Number(env.POSTGRES_PORT) || 5432,
    POSTGRES_DB: (env.POSTGRES_DB || 'dispatch_callback').trim() || 'dispatch_callback',
    POSTGRES_USER: (env.POSTGRES_USER || 'postgres').trim() || 'postgres',
    POSTGRES_PASSWORD: env.POSTGRES_PASSWORD || '',
    POSTGRES_SSL: parseBool(env.POSTGRES_SSL, false),
    DATABASE_URL: (env.DATABASE_URL || '').trim(),
    CONCURRENT_SEND_CONCURRENCY: Math.min(Math.max(Number(env.CONCURRENT_SEND_CONCURRENCY) || 15, 1), 50),
    CONCURRENT_SEND_RATE_PER_SEC: Math.min(Math.max(Number(env.CONCURRENT_SEND_RATE_PER_SEC) || 25, 1), 80),
    DEFAULT_COUNTRY_CODE: (env.DEFAULT_COUNTRY_CODE || '91').replace(/\D/g, '') || '91',
    DASHBOARD_PASSWORD: env.DASHBOARD_PASSWORD || '',
    CALLBACK_ADMIN_USERNAME: (env.CALLBACK_ADMIN_USERNAME || 'callback_admin').trim(),
    CALLBACK_ADMIN_PASSWORD: env.CALLBACK_ADMIN_PASSWORD || '',
    CARE_ADMIN_USERNAME: (env.CARE_ADMIN_USERNAME || 'care_admin').trim(),
    CARE_ADMIN_PASSWORD: env.CARE_ADMIN_PASSWORD || '',
    PAYMENT_ADMIN_USERNAME: (env.PAYMENT_ADMIN_USERNAME || 'payment_admin').trim(),
    PAYMENT_ADMIN_PASSWORD: env.PAYMENT_ADMIN_PASSWORD || '',
    SESSION_SIGNING_SECRET: (env.SESSION_SIGNING_SECRET || '').trim(),
    GATEWAY_API_KEY: env.GATEWAY_API_KEY || '',
    INTERNAL_SERVICE_SECRET: (env.INTERNAL_SERVICE_SECRET || '').trim(),
    AUTH_DIR: env.AUTH_DIR || './data/session',
    JOURNAL_DIR: env.JOURNAL_DIR || './data/journal',
    CLIENT_UI_DIR: env.CLIENT_UI_DIR || './client-ui',
    N8N_REPLY_WEBHOOK_URL: n8nReplyWebhookUrl,
    N8N_STATUS_WEBHOOK_URL: n8nStatusWebhookUrl,
    N8N_WEBHOOK_BASE: n8nWebhookBase,
    N8N_WEBHOOK_SECRET: env.N8N_WEBHOOK_SECRET || '',
    N8N_MAX_RETRIES: Number(env.N8N_MAX_RETRIES) || 3,
    N8N_RETRY_DELAY_MS: Number(env.N8N_RETRY_DELAY_MS) || 1000,
    N8N_TIMEOUT_MS: Number(env.N8N_TIMEOUT_MS) || 10000,
    CARE_ENGINE_URL: (env.CARE_ENGINE_URL || '').trim(),
    OUTBOUND_MIN_DELAY_MS: Number(env.OUTBOUND_MIN_DELAY_MS) || 1200,
    FORWARD_GROUP_MESSAGES: parseBool(env.FORWARD_GROUP_MESSAGES, false),
    ALLOW_OUTGOING_FOR_TESTING: parseBool(env.ALLOW_OUTGOING_FOR_TESTING, false),
    FEATURE_FAST_PATH_REPLIES: parseBool(env.FEATURE_FAST_PATH_REPLIES, false),
    CORS_ALLOWED_ORIGINS: (env.CORS_ALLOWED_ORIGINS || '').trim(),
    LOG_LEVEL: (env.LOG_LEVEL as GatewayConfig['LOG_LEVEL']) || 'info',
  };
}
