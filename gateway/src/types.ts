export type ProviderMode = 'baileys' | 'cloud_api' | 'simulator';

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
  WA_APP_SECRET: string;
  SUPPORT_ALERT_TEMPLATE_NAME: string;
  POSTGRES_HOST: string;
  POSTGRES_PORT: number;
  POSTGRES_DB: string;
  POSTGRES_USER: string;
  POSTGRES_PASSWORD: string;
  POSTGRES_SSL: boolean;
  DATABASE_URL: string;
  CONCURRENT_SEND_CONCURRENCY: number;
  CONCURRENT_SEND_RATE_PER_SEC: number;
  DEFAULT_COUNTRY_CODE: string;
  DASHBOARD_PASSWORD: string;
  CALLBACK_ADMIN_USERNAME: string;
  CALLBACK_ADMIN_PASSWORD: string;
  CARE_ADMIN_USERNAME: string;
  CARE_ADMIN_PASSWORD: string;
  PAYMENT_ADMIN_USERNAME: string;
  PAYMENT_ADMIN_PASSWORD: string;
  SESSION_SIGNING_SECRET: string;
  GATEWAY_API_KEY: string;
  INTERNAL_SERVICE_SECRET: string;
  AUTH_DIR: string;
  JOURNAL_DIR: string;
  CLIENT_UI_DIR: string;
  N8N_REPLY_WEBHOOK_URL: string;
  N8N_STATUS_WEBHOOK_URL: string;
  N8N_WEBHOOK_BASE: string;
  N8N_WEBHOOK_SECRET: string;
  N8N_MAX_RETRIES: number;
  N8N_RETRY_DELAY_MS: number;
  N8N_TIMEOUT_MS: number;
  CARE_ENGINE_URL: string;
  OUTBOUND_MIN_DELAY_MS: number;
  FORWARD_GROUP_MESSAGES: boolean;
  ALLOW_OUTGOING_FOR_TESTING: boolean;
  FEATURE_FAST_PATH_REPLIES: boolean;
  CORS_ALLOWED_ORIGINS?: string;
  LOG_LEVEL: 'debug' | 'info' | 'warn' | 'error';
}

export interface TemplateButtonInput {
  index?: number;
  subType?: 'quick_reply';
  payload: string;
}

export interface InteractiveButtonInput {
  id: string;
  title: string;
}

export type UserRole = 'SUPER_ADMIN' | 'CALLBACK_MANAGER' | 'CALLBACK_OPERATOR' | 'CARE_MANAGER' | 'CARE_AGENT' | 'ACCOUNTS_MANAGER' | 'ACCOUNTS_EXEC';

export interface AuthenticatedUserSession {
  userId: string;
  username: string;
  fullName: string;
  role: UserRole;
  tenantSlug: string;
  allowedStates: string[];
  assignedDepartment?: string;
  isLegacySuperAdmin?: boolean;
}

export interface CbReplyEvent {
  fromMe: boolean;
  messageId: string;
  from: string;
  phone: string;
  text: string;
  buttonPayload?: string | null;
  replyToMessageId?: string | null;
  hasMedia?: boolean;
  mediaType?: string | null;
  mediaId?: string | null;
  mediaFilename?: string | null;
  timestamp: string;
  provider: ProviderMode | 'simulator';
  senderName?: string | null;
}

export interface WaStatusEvent {
  wamid: string;
  status: 'sent' | 'delivered' | 'read' | 'failed' | string;
  recipient: string;
  timestamp: string;
  errorCode?: string | null;
  errorTitle?: string | null;
}

export interface ActivityItem {
  id: string;
  direction: 'inbound' | 'outbound';
  timestamp: string;
  peer: string;
  preview: string;
  fullText?: string;
  buttons?: InteractiveButtonInput[];
  templateName?: string;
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
