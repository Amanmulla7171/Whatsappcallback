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
    providerRaw === 'cloud_api' || waCloudEnabled ? 'cloud_api' : 'baileys';
  const n8nReplyWebhookUrl =
    env.N8N_REPLY_WEBHOOK_URL || 'http://n8n:5678/webhook/cb-whatsapp-reply';
  const n8nWebhookBase = (env.N8N_WEBHOOK_BASE || '').trim()
    ? deriveOrigin(env.N8N_WEBHOOK_BASE!.trim(), 'http://n8n:5678')
    : deriveOrigin(n8nReplyWebhookUrl, 'http://n8n:5678');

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
    DEFAULT_COUNTRY_CODE: (env.DEFAULT_COUNTRY_CODE || '91').replace(/\D/g, '') || '91',
    DASHBOARD_PASSWORD: env.DASHBOARD_PASSWORD || '',
    GATEWAY_API_KEY: env.GATEWAY_API_KEY || '',
    AUTH_DIR: env.AUTH_DIR || './data/session',
    JOURNAL_DIR: env.JOURNAL_DIR || './data/journal',
    N8N_REPLY_WEBHOOK_URL: n8nReplyWebhookUrl,
    N8N_WEBHOOK_BASE: n8nWebhookBase,
    N8N_WEBHOOK_SECRET: env.N8N_WEBHOOK_SECRET || '',
    N8N_MAX_RETRIES: Number(env.N8N_MAX_RETRIES) || 3,
    N8N_RETRY_DELAY_MS: Number(env.N8N_RETRY_DELAY_MS) || 1000,
    N8N_TIMEOUT_MS: Number(env.N8N_TIMEOUT_MS) || 10000,
    OUTBOUND_MIN_DELAY_MS: Number(env.OUTBOUND_MIN_DELAY_MS) || 1200,
    FORWARD_GROUP_MESSAGES: parseBool(env.FORWARD_GROUP_MESSAGES, false),
    ALLOW_OUTGOING_FOR_TESTING: parseBool(env.ALLOW_OUTGOING_FOR_TESTING, false),
    LOG_LEVEL: (env.LOG_LEVEL as GatewayConfig['LOG_LEVEL']) || 'info',
  };
}
