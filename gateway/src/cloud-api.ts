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

export interface MetaSchedulerOptions {
  ratePerSec?: number;
  perRecipientGapMs?: number;
}

class MetaOutboundScheduler {
  private nextGlobalAt = 0;
  private globalChain: Promise<void> = Promise.resolve();
  private recipientChains = new Map<string, Promise<void>>();
  private lastSentByRecipient = new Map<string, number>();
  private defaultGapMs = 1200;
  private overrideRatePerSec: number | null = null;

  configure(opts: MetaSchedulerOptions): void {
    if (typeof opts.perRecipientGapMs === 'number' && Number.isFinite(opts.perRecipientGapMs)) {
      this.defaultGapMs = Math.max(0, Math.trunc(opts.perRecipientGapMs));
    }
    if (typeof opts.ratePerSec === 'number' && Number.isFinite(opts.ratePerSec)) {
      this.overrideRatePerSec = Math.max(1, opts.ratePerSec);
    } else if (opts.ratePerSec === undefined) {
      this.overrideRatePerSec = null;
    }
  }

  private async waitGlobalSlot(ratePerSec: number): Promise<void> {
    const effRate = this.overrideRatePerSec ?? Math.max(1, ratePerSec || 25);
    const intervalMs = Math.max(5, Math.floor(1000 / effRate));
    const turn = this.globalChain.then(async () => {
      const now = Date.now();
      const target = Math.max(now, this.nextGlobalAt);
      const waitMs = target - now;
      this.nextGlobalAt = target + intervalMs;
      if (waitMs > 0) {
        await new Promise(resolve => setTimeout(resolve, waitMs));
      }
    });
    this.globalChain = turn.catch(() => undefined);
    return turn;
  }

  schedule<T>(recipient: string, ratePerSec: number, task: () => Promise<T>): Promise<T> {
    const key = String(recipient || 'global');
    const prev = this.recipientChains.get(key) || Promise.resolve();
    const resultPromise = prev.then(async () => {
      const lastAt = this.lastSentByRecipient.get(key) || 0;
      const elapsed = Date.now() - lastAt;
      if (lastAt > 0 && elapsed < this.defaultGapMs) {
        await new Promise(resolve => setTimeout(resolve, this.defaultGapMs - elapsed));
      }
      await this.waitGlobalSlot(ratePerSec);
      try {
        return await task();
      } finally {
        this.lastSentByRecipient.set(key, Date.now());
      }
    });

    const settled = resultPromise.then(
      () => undefined,
      () => undefined
    );
    this.recipientChains.set(key, settled);
    settled.then(() => {
      if (this.recipientChains.get(key) === settled) {
        this.recipientChains.delete(key);
        if (this.lastSentByRecipient.size > 5000) {
          this.lastSentByRecipient.clear();
        }
      }
    });

    return resultPromise;
  }
}

export const metaOutboundScheduler = new MetaOutboundScheduler();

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

  return metaOutboundScheduler.schedule(to, config.CONCURRENT_SEND_RATE_PER_SEC, async () => {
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

      const errCode = data?.error?.code;
      const isPairRateLimit = errCode === 131056;
      const retryable = response.status === 429 || response.status >= 500 || isPairRateLimit;
      if (retryable && attempt < maxAttempts) {
        const delayMs = isPairRateLimit
          ? Math.max(1500, parseRetryAfterMs(response.headers.get('retry-after'), attempt))
          : parseRetryAfterMs(response.headers.get('retry-after'), attempt);
        await new Promise(resolve => setTimeout(resolve, delayMs));
        continue;
      }

      const err = new Error(data?.error?.message || `Meta Cloud API HTTP ${response.status}`) as Error & {
        statusCode?: number;
        metaErrorCode?: number;
        providerResponse?: unknown;
      };
      err.statusCode = response.status;
      if (errCode !== undefined) err.metaErrorCode = errCode;
      err.providerResponse = data;
      throw err;
    }

    throw new Error('Meta Cloud API exhausted retry attempts.');
  });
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
            type?: string;
            timestamp?: string;
            context?: { id?: string; from?: string };
            text?: { body?: string };
            button?: { text?: string; payload?: string };
            interactive?: {
              button_reply?: { id?: string; title?: string };
              list_reply?: { id?: string; title?: string };
            };
            image?: { id?: string; caption?: string; mime_type?: string };
            document?: { id?: string; caption?: string; filename?: string; mime_type?: string };
            video?: { id?: string; caption?: string; mime_type?: string };
            audio?: { id?: string; voice?: boolean; mime_type?: string };
            location?: { latitude?: number; longitude?: number; name?: string; address?: string };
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

        const mediaType = msg.image
          ? 'image'
          : msg.document
            ? 'document'
            : msg.video
              ? 'video'
              : msg.audio
                ? 'audio'
                : msg.location
                  ? 'location'
                  : null;
        const mediaId = msg.image?.id || msg.document?.id || msg.video?.id || msg.audio?.id || null;
        const mediaFilename = msg.document?.filename || null;
        const caption =
          msg.image?.caption ||
          msg.document?.caption ||
          msg.video?.caption ||
          '';

        let syntheticMediaText = '';
        if (!caption.trim() && mediaType) {
          if (mediaType === 'image') {
            syntheticMediaText = '[Vendor attached photo without caption]';
          } else if (mediaType === 'document') {
            syntheticMediaText = `[Vendor attached document${mediaFilename ? `: ${mediaFilename}` : ''}]`;
          } else if (mediaType === 'audio') {
            syntheticMediaText = '[Vendor sent voice note audio]';
          } else if (mediaType === 'video') {
            syntheticMediaText = '[Vendor attached video without caption]';
          } else if (mediaType === 'location' && msg.location) {
            syntheticMediaText = `[Vendor shared location: ${msg.location.name || ''} ${msg.location.address || `${msg.location.latitude ?? ''},${msg.location.longitude ?? ''}`}]`.trim();
          }
        }

        const text =
          msg.text?.body ||
          msg.button?.text ||
          msg.interactive?.button_reply?.title ||
          msg.interactive?.button_reply?.id ||
          msg.interactive?.list_reply?.title ||
          msg.interactive?.list_reply?.id ||
          buttonPayload ||
          caption ||
          syntheticMediaText ||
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
          ...(mediaType ? { hasMedia: true, mediaType, mediaId, mediaFilename } : {}),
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

export interface DownloadedCloudMedia {
  buffer: Buffer;
  contentType: string;
  fileSize?: number;
}

/** Resolves Meta Graph media metadata and downloads the binary payload server-side. */
export async function fetchCloudMediaStream(
  config: GatewayConfig,
  mediaId: string
): Promise<DownloadedCloudMedia> {
  if (!config.WA_ACCESS_TOKEN) {
    throw new Error('WA_ACCESS_TOKEN is not configured on gateway.');
  }
  const cleanId = String(mediaId || '').trim();
  if (!/^[A-Za-z0-9_-]{4,128}$/.test(cleanId)) {
    throw new Error('Invalid Meta media ID.');
  }
  const metaUrl = `https://graph.facebook.com/${config.WA_GRAPH_VERSION}/${encodeURIComponent(cleanId)}`;
  const metaResp = await fetch(metaUrl, {
    method: 'GET',
    headers: { Authorization: `Bearer ${config.WA_ACCESS_TOKEN}` },
    signal: AbortSignal.timeout(12000),
  });
  if (!metaResp.ok) {
    const errText = await metaResp.text().catch(() => '');
    throw new Error(`Meta media lookup failed (${metaResp.status}): ${errText || metaResp.statusText}`);
  }
  const metaJson = (await metaResp.json()) as { url?: string; mime_type?: string; file_size?: number };
  if (!metaJson.url) {
    throw new Error('Meta Graph API returned no media download URL.');
  }

  const binResp = await fetch(metaJson.url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${config.WA_ACCESS_TOKEN}` },
    signal: AbortSignal.timeout(25000),
  });
  if (!binResp.ok) {
    throw new Error(`Meta media download failed (${binResp.status})`);
  }
  const buf = Buffer.from(await binResp.arrayBuffer());
  return {
    buffer: buf,
    contentType: metaJson.mime_type || binResp.headers.get('content-type') || 'application/octet-stream',
    ...(typeof metaJson.file_size === 'number' ? { fileSize: metaJson.file_size } : {}),
  };
}
