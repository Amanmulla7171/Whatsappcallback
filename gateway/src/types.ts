export type ProviderMode = 'baileys' | 'cloud_api';

export interface GatewayConfig {
  PORT: number;
  HOST: string;
  SESSION_ID: string;
  PROVIDER_MODE: ProviderMode;
  WA_CLOUD_ENABLED: boolean;
  WA_GRAPH_VERSION: string;
  WA_PHONE_NUMBER_ID: string;
  WA_ACCESS_TOKEN: string;
  WA_VERIFY_TOKEN: string;
  DEFAULT_COUNTRY_CODE: string;
  DASHBOARD_PASSWORD: string;
  GATEWAY_API_KEY: string;
  AUTH_DIR: string;
  JOURNAL_DIR: string;
  N8N_REPLY_WEBHOOK_URL: string;
  N8N_WEBHOOK_BASE: string;
  N8N_WEBHOOK_SECRET: string;
  N8N_MAX_RETRIES: number;
  N8N_RETRY_DELAY_MS: number;
  N8N_TIMEOUT_MS: number;
  OUTBOUND_MIN_DELAY_MS: number;
  FORWARD_GROUP_MESSAGES: boolean;
  ALLOW_OUTGOING_FOR_TESTING: boolean;
  LOG_LEVEL: 'debug' | 'info' | 'warn' | 'error';
}

export interface CbReplyEvent {
  fromMe: boolean;
  messageId: string;
  from: string;
  phone: string;
  text: string;
  timestamp: string;
  provider: ProviderMode | 'simulator';
  senderName?: string | null;
}

export interface ActivityItem {
  id: string;
  direction: 'inbound' | 'outbound';
  timestamp: string;
  peer: string;
  preview: string;
  status: 'forwarded' | 'failed_journaled' | 'sent' | 'failed';
}

export interface GatewayMetrics {
  inboundReceived: number;
  inboundForwarded: number;
  inboundFailedJournaled: number;
  inboundDroppedGroup: number;
  inboundDroppedOutgoing: number;
  inboundDroppedNonText: number;
  outboundSent: number;
  outboundFailed: number;
}
