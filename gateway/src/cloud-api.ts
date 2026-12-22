import crypto from 'node:crypto';
import type {
  CbReplyEvent,
  GatewayConfig,
  InteractiveButtonInput,
  TemplateButtonInput,
  WaStatusEvent,
} from './types.ts';
import { normalizePhone, toCanonicalChatId } from './phone.ts';

export interface CloudSendResult {
  sent: boolean;
  messageId: string;
  to: string;
  chatId: string;
  usedTemplateFallback?: boolean;
  raw?: unknown;
}

export interface TemplateFallbackOption {
  templateName?: string;
  languageCode?: string;
  params?: unknown[];
}

export function sanitizeTemplateParam(val: unknown): string {
  const cleaned = String(val ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim()
    .slice(0, 1024);
  return cleaned || '-';
}

function parseRetryAfterMs(headerVal: string | null, attempt: number): number {
  if (headerVal) {
    const secs = Number(headerVal);
    if (Number.isFinite(secs) && secs > 0) {
      return Math.min(Math.max(secs * 1000, 500), 15000);
    }
  }
  return 1000 * Math.pow(2, attempt - 1);
}

export function verifyMetaSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  appSecret: string
): boolean {
  if (!appSecret || !appSecret.trim()) return true;
  if (!signatureHeader || !signatureHeader.startsWith('sha256=')) return false;

  const provided = signatureHeader.slice(7).trim().toLowerCase();
  const expected = crypto
    .createHmac('sha256', appSecret.trim())
    .update(rawBody)
    .digest('hex')
    .toLowerCase();

  const bufA = Buffer.from(provided, 'utf8');
  const bufB = Buffer.from(expected, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

async function postToMetaMessages(
  config: GatewayConfig,
  payload: Record<string, unknown>,
  to: string
): Promise<CloudSendResult> {
  if (!config.WA_PHONE_NUMBER_ID || !config.WA_ACCESS_TOKEN) {
    throw new Error('WA_PHONE_NUMBER_ID and WA_ACCESS_TOKEN are required when WA_CLOUD_ENABLED=true.');
  }

  const url = `https://graph.facebook.com/${config.WA_GRAPH_VERSION}/${config.WA_PHONE_NUMBER_ID}/messages`;
  const maxAttempts = 3;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.WA_ACCESS_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15000),
      });
    } catch (netErr) {
      if (attempt < maxAttempts) {
        await new Promise(resolve => setTimeout(resolve, 1000 * Math.pow(2, attempt - 1)));
        continue;
      }
      throw netErr;
    }

    const data = (await response.json().catch(() => ({}))) as {
      messages?: Array<{ id?: string }>;
      error?: { message?: string; code?: number };
    };

    if (response.ok) {
      return {
        sent: true,
        messageId: data?.messages?.[0]?.id || `wamid_${Date.now()}`,
        to,
        chatId: toCanonicalChatId(to, config.DEFAULT_COUNTRY_CODE),
        raw: data,
      };
    }

    const retryable = response.status === 429 || response.status >= 500;
    if (retryable && attempt < maxAttempts) {
      const delayMs = parseRetryAfterMs(response.headers.get('retry-after'), attempt);
      await new Promise(resolve => setTimeout(resolve, delayMs));
      continue;
    }

    const err = new Error(data?.error?.message || `Meta Cloud API HTTP ${response.status}`) as Error & {
      statusCode?: number;
      metaErrorCode?: number;
      providerResponse?: unknown;
    };
    err.statusCode = response.status;
    if (data?.error?.code !== undefined) err.metaErrorCode = data.error.code;
    err.providerResponse = data;
    throw err;
  }

  throw new Error('Meta Cloud API exhausted retry attempts.');
}

export async function sendTextViaCloudApi(
  config: GatewayConfig,
  target: string,
  text: string
): Promise<CloudSendResult> {
  const to = normalizePhone(target, config.DEFAULT_COUNTRY_CODE);
  if (!to) {
    throw new Error('Valid phone or chatId is required.');
  }

  return postToMetaMessages(
    config,
    {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'text',
      text: { preview_url: false, body: String(text) },
    },
    to
  );
}

export async function sendTextWithTemplateFallback(
  config: GatewayConfig,
  target: string,
  text: string,
  fallback?: TemplateFallbackOption
): Promise<CloudSendResult> {
  try {
    return await sendTextViaCloudApi(config, target, text);
  } catch (err) {
    const e = err as Error & { metaErrorCode?: number };
    const isWindowClosed =
      e.metaErrorCode === 131047 ||
      e.metaErrorCode === 470 ||
      /24.?hour|re-?engagement|allowed window/i.test(e.message || '');
    const tplName = (fallback?.templateName || config.SUPPORT_ALERT_TEMPLATE_NAME || '').trim();
    if (!isWindowClosed || !tplName) {
      throw err;
    }

    const params =
      Array.isArray(fallback?.params) && fallback.params.length > 0
        ? fallback.params
        : [sanitizeTemplateParam(text)];
    const res = await sendTemplateViaCloudApi(
      config,
      target,
      tplName,
      params,
      fallback?.languageCode || 'en'
    );
    return { ...res, usedTemplateFallback: true };
  }
}

export async function sendInteractiveButtonsViaCloudApi(
  config: GatewayConfig,
  target: string,
  text: string,
  buttons: InteractiveButtonInput[],
  footerText?: string
): Promise<CloudSendResult> {
  const to = normalizePhone(target, config.DEFAULT_COUNTRY_CODE);
  if (!to) {
    throw new Error('Valid phone or chatId is required.');
  }

  const normalizedButtons = buttons
    .slice(0, 3)
    .map((btn, idx) => ({
      type: 'reply',
      reply: {
        id: String(btn.id || `btn_${idx}`).slice(0, 256),
        title: String(btn.title || `Option ${idx + 1}`).slice(0, 20),
      },
    }));

  const interactive: Record<string, unknown> = {
    type: 'button',
    body: { text: String(text).slice(0, 1024) },
    action: { buttons: normalizedButtons },
  };
  if (footerText && footerText.trim()) {
    interactive.footer = { text: footerText.trim().slice(0, 60) };
  }

  return postToMetaMessages(
    config,
    {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'interactive',
      interactive,
    },
    to
  );
}

export function buildTemplateComponents(
  params: unknown[] = [],
  buttons: TemplateButtonInput[] = []
): Array<Record<string, unknown>> {
  const components: Array<Record<string, unknown>> = [];

  if (Array.isArray(params) && params.length > 0) {
    components.push({
      type: 'body',
      parameters: params.map(value => ({ type: 'text', text: sanitizeTemplateParam(value) })),
    });
  }

  if (Array.isArray(buttons) && buttons.length > 0) {
    buttons.forEach((btn, idx) => {
      if (!btn || !btn.payload) return;
      components.push({
        type: 'button',
        sub_type: btn.subType || 'quick_reply',
        index: String(btn.index !== undefined ? btn.index : idx),
        parameters: [{ type: 'payload', payload: String(btn.payload) }],
      });
    });
  }

  return components;
}

export async function sendTemplateViaCloudApi(
  config: GatewayConfig,
  target: string,
  templateName: string,
  params: unknown[] = [],
  languageCode = 'en',
  buttons: TemplateButtonInput[] = []
): Promise<CloudSendResult> {
  const to = normalizePhone(target, config.DEFAULT_COUNTRY_CODE);
  if (!to) {
    throw new Error('Valid phone or chatId is required.');
  }

  const templatePayload: Record<string, unknown> = {
    name: templateName,
    language: { code: languageCode },
  };
  const components = buildTemplateComponents(params, buttons);
  if (components.length > 0) {
    templatePayload.components = components;
  }

  return postToMetaMessages(
    config,
    {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'template',
      template: templatePayload,
    },
    to
  );
}

export function extractCloudApiReplyEvents(
  payload: unknown,
  defaultCountryCode = '91'
): CbReplyEvent[] {
  const root = payload as {
    entry?: Array<{
      changes?: Array<{
        value?: {
          contacts?: Array<{ profile?: { name?: string }; wa_id?: string }>;
          messages?: Array<{
            id?: string;
            from?: string;
            timestamp?: string;
            context?: { id?: string; from?: string };
            text?: { body?: string };
            button?: { text?: string; payload?: string };
            interactive?: {
              button_reply?: { id?: string; title?: string };
              list_reply?: { id?: string; title?: string };
            };
          }>;
        };
      }>;
    }>;
  };

  const events: CbReplyEvent[] = [];
  const entries = Array.isArray(root?.entry) ? root.entry : [];
  for (const entry of entries) {
    const changes = Array.isArray(entry?.changes) ? entry.changes : [];
    for (const change of changes) {
      const value = change?.value;
      const messages = Array.isArray(value?.messages) ? value.messages : [];
      if (messages.length === 0) continue;

      const contactMap = new Map<string, string>();
      if (Array.isArray(value?.contacts)) {
        for (const c of value.contacts) {
          if (c?.wa_id && c.profile?.name) {
            contactMap.set(normalizePhone(c.wa_id, defaultCountryCode), c.profile.name);
          }
        }
      }

      for (const msg of messages) {
        if (!msg || !msg.from || !msg.id) continue;

        const buttonPayload =
          msg.button?.payload ||
          msg.interactive?.button_reply?.id ||
          msg.interactive?.list_reply?.id ||
          null;

        const text =
          msg.text?.body ||
          msg.button?.text ||
          msg.interactive?.button_reply?.title ||
          msg.interactive?.button_reply?.id ||
          msg.interactive?.list_reply?.title ||
          msg.interactive?.list_reply?.id ||
          buttonPayload ||
          '';

        if (!text.trim()) continue;

        const phone = normalizePhone(msg.from, defaultCountryCode);
        const tsSec = Number(msg.timestamp) || Math.floor(Date.now() / 1000);

        events.push({
          fromMe: false,
          messageId: msg.id,
          from: toCanonicalChatId(phone, defaultCountryCode),
          phone,
          text: text.trim(),
          buttonPayload: buttonPayload ? String(buttonPayload).trim() : null,
          replyToMessageId: msg.context?.id ? String(msg.context.id).trim() : null,
          timestamp: new Date(tsSec * 1000).toISOString(),
          provider: 'cloud_api',
          senderName: contactMap.get(phone) || value?.contacts?.[0]?.profile?.name || null,
        });
      }
    }
  }

  return events;
}

export function extractCloudApiReplyEvent(
  payload: unknown,
  defaultCountryCode = '91'
): CbReplyEvent | null {
  return extractCloudApiReplyEvents(payload, defaultCountryCode)[0] ?? null;
}

export function extractCloudApiStatusEvents(
  payload: unknown,
  defaultCountryCode = '91'
): WaStatusEvent[] {
  const root = payload as {
    entry?: Array<{
      changes?: Array<{
        value?: {
          statuses?: Array<{
            id?: string;
            status?: string;
            recipient_id?: string;
            timestamp?: string;
            errors?: Array<{ code?: number; title?: string; message?: string }>;
          }>;
        };
      }>;
    }>;
  };

  const events: WaStatusEvent[] = [];
  const entries = Array.isArray(root?.entry) ? root.entry : [];
  for (const entry of entries) {
    const changes = Array.isArray(entry?.changes) ? entry.changes : [];
    for (const change of changes) {
      const statuses = change?.value?.statuses;
      if (!Array.isArray(statuses) || statuses.length === 0) continue;

      for (const st of statuses) {
        if (!st?.id || !st?.status) continue;
        const tsSec = Number(st.timestamp) || Math.floor(Date.now() / 1000);
        const err = Array.isArray(st.errors) && st.errors.length > 0 ? st.errors[0] : undefined;
        events.push({
          wamid: String(st.id),
          status: String(st.status).toLowerCase(),
          recipient: normalizePhone(st.recipient_id || '', defaultCountryCode),
          timestamp: new Date(tsSec * 1000).toISOString(),
          errorCode: err?.code !== undefined ? String(err.code) : null,
          errorTitle: err?.title || err?.message || null,
        });
      }
    }
  }
  return events;
}
