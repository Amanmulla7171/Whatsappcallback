import type { CbReplyEvent, GatewayConfig } from './types.ts';
import { normalizePhone, toCanonicalChatId } from './phone.ts';

export interface CloudSendResult {
  sent: boolean;
  messageId: string;
  to: string;
  chatId: string;
  raw?: unknown;
}

export async function sendTextViaCloudApi(
  config: GatewayConfig,
  target: string,
  text: string
): Promise<CloudSendResult> {
  if (!config.WA_PHONE_NUMBER_ID || !config.WA_ACCESS_TOKEN) {
    throw new Error('WA_PHONE_NUMBER_ID and WA_ACCESS_TOKEN are required when WA_CLOUD_ENABLED=true.');
  }

  const to = normalizePhone(target, config.DEFAULT_COUNTRY_CODE);
  if (!to) {
    throw new Error('Valid phone or chatId is required.');
  }

  const url = `https://graph.facebook.com/${config.WA_GRAPH_VERSION}/${config.WA_PHONE_NUMBER_ID}/messages`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.WA_ACCESS_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'text',
      text: { preview_url: false, body: String(text) },
    }),
  });

  const data = (await response.json().catch(() => ({}))) as {
    messages?: Array<{ id?: string }>;
    error?: { message?: string };
  };

  if (!response.ok) {
    const err = new Error(data?.error?.message || `Meta Cloud API HTTP ${response.status}`);
    (err as Error & { statusCode?: number; providerResponse?: unknown }).statusCode = response.status;
    (err as Error & { statusCode?: number; providerResponse?: unknown }).providerResponse = data;
    throw err;
  }

  return {
    sent: true,
    messageId: data?.messages?.[0]?.id || `wamid_${Date.now()}`,
    to,
    chatId: toCanonicalChatId(to, config.DEFAULT_COUNTRY_CODE),
    raw: data,
  };
}

export async function sendTemplateViaCloudApi(
  config: GatewayConfig,
  target: string,
  templateName: string,
  params: unknown[] = [],
  languageCode = 'en'
): Promise<CloudSendResult> {
  if (!config.WA_PHONE_NUMBER_ID || !config.WA_ACCESS_TOKEN) {
    throw new Error('WA_PHONE_NUMBER_ID and WA_ACCESS_TOKEN are required when WA_CLOUD_ENABLED=true.');
  }

  const to = normalizePhone(target, config.DEFAULT_COUNTRY_CODE);
  if (!to) {
    throw new Error('Valid phone or chatId is required.');
  }

  const parameters = Array.isArray(params)
    ? params.map(value => ({ type: 'text', text: String(value ?? '') }))
    : [];

  const templatePayload: Record<string, unknown> = {
    name: templateName,
    language: { code: languageCode },
  };
  if (parameters.length > 0) {
    templatePayload.components = [{ type: 'body', parameters }];
  }

  const url = `https://graph.facebook.com/${config.WA_GRAPH_VERSION}/${config.WA_PHONE_NUMBER_ID}/messages`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.WA_ACCESS_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'template',
      template: templatePayload,
    }),
  });

  const data = (await response.json().catch(() => ({}))) as {
    messages?: Array<{ id?: string }>;
    error?: { message?: string };
  };

  if (!response.ok) {
    const err = new Error(data?.error?.message || `Meta Cloud API HTTP ${response.status}`);
    (err as Error & { statusCode?: number; providerResponse?: unknown }).statusCode = response.status;
    (err as Error & { statusCode?: number; providerResponse?: unknown }).providerResponse = data;
    throw err;
  }

  return {
    sent: true,
    messageId: data?.messages?.[0]?.id || `wamid_${Date.now()}`,
    to,
    chatId: toCanonicalChatId(to, config.DEFAULT_COUNTRY_CODE),
    raw: data,
  };
}

export function extractCloudApiReplyEvent(
  payload: unknown,
  defaultCountryCode = '91'
): CbReplyEvent | null {
  const root = payload as {
    entry?: Array<{
      changes?: Array<{
        value?: {
          contacts?: Array<{ profile?: { name?: string }; wa_id?: string }>;
          messages?: Array<{
            id?: string;
            from?: string;
            timestamp?: string;
            text?: { body?: string };
            button?: { text?: string };
            interactive?: {
              button_reply?: { id?: string; title?: string };
              list_reply?: { id?: string; title?: string };
            };
          }>;
        };
      }>;
    }>;
  };

  const value = root?.entry?.[0]?.changes?.[0]?.value;
  const msg = value?.messages?.[0];
  if (!msg || !msg.from || !msg.id) return null;

  const text =
    msg.text?.body ||
    msg.button?.text ||
    msg.interactive?.button_reply?.title ||
    msg.interactive?.button_reply?.id ||
    msg.interactive?.list_reply?.title ||
    msg.interactive?.list_reply?.id ||
    '';

  if (!text.trim()) return null;

  const phone = normalizePhone(msg.from, defaultCountryCode);
  const tsSec = Number(msg.timestamp) || Math.floor(Date.now() / 1000);

  return {
    fromMe: false,
    messageId: msg.id,
    from: toCanonicalChatId(phone, defaultCountryCode),
    phone,
    text: text.trim(),
    timestamp: new Date(tsSec * 1000).toISOString(),
    provider: 'cloud_api',
    senderName: value?.contacts?.[0]?.profile?.name || null,
  };
}
