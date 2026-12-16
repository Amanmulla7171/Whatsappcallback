import type { proto } from '@whiskeysockets/baileys';

export function isGroupJid(input: string): boolean {
  return String(input || '').trim().toLowerCase().endsWith('@g.us');
}

/**
 * Normalizes a phone number, JID, or chatId (e.g. "9198XXXXXXXX@c.us",
 * "9198XXXXXXXX:4@s.whatsapp.net", "+91 98XXXXXXXX", "098XXXXXXXX", "98XXXXXXXX")
 * into digits with default country code (91 for 10-digit numbers).
 */
export function normalizePhone(input: unknown, defaultCountryCode = '91'): string {
  const raw = String(input || '').trim();
  if (!raw) return '';

  // Strip JID domain and Baileys multi-device suffix (e.g. :12@s.whatsapp.net)
  const localPart = raw.split('@')[0]?.split(':')[0] || '';
  let digits = localPart.replace(/\D/g, '');
  if (!digits) return '';

  // Handle Indian leading 0 (e.g. 098XXXXXXXX -> 98XXXXXXXX)
  if (digits.length === 11 && digits.startsWith('0')) {
    digits = digits.slice(1);
  }

  if (digits.length === 10 && defaultCountryCode) {
    return `${defaultCountryCode}${digits}`;
  }

  return digits;
}

/**
 * Converts a target phone, chatId (@c.us), or group JID (@g.us) into a Baileys JID.
 */
export function toWhatsAppJid(input: unknown, defaultCountryCode = '91'): string {
  const raw = String(input || '').trim();
  if (!raw) return '';

  if (isGroupJid(raw)) {
    return raw.toLowerCase();
  }

  const digits = normalizePhone(raw, defaultCountryCode);
  return digits ? `${digits}@s.whatsapp.net` : '';
}

/**
 * Converts a WhatsApp JID or phone number into the canonical CB contract form
 * ("9198XXXXXXXX@c.us" for 1:1 chats, or preserved "@g.us" for groups).
 */
export function toCanonicalChatId(input: unknown, defaultCountryCode = '91'): string {
  const raw = String(input || '').trim();
  if (!raw) return '';

  if (isGroupJid(raw)) {
    return raw.toLowerCase();
  }

  const digits = normalizePhone(raw, defaultCountryCode);
  return digits ? `${digits}@c.us` : raw;
}

/**
 * Unwraps ephemeral / view-once containers and extracts readable text or button replies.
 */
export function extractBaileysMessageText(content: proto.IMessage | null | undefined): string {
  if (!content) return '';

  const unwrapped =
    content.ephemeralMessage?.message ||
    content.viewOnceMessage?.message ||
    content.viewOnceMessageV2?.message ||
    content.viewOnceMessageV2Extension?.message ||
    content.documentWithCaptionMessage?.message ||
    content;

  if (!unwrapped) return '';

  const candidates: Array<string | null | undefined> = [
    unwrapped.conversation,
    unwrapped.extendedTextMessage?.text,
    unwrapped.buttonsResponseMessage?.selectedDisplayText,
    unwrapped.buttonsResponseMessage?.selectedButtonId,
    unwrapped.templateButtonReplyMessage?.selectedDisplayText,
    unwrapped.templateButtonReplyMessage?.selectedId,
    unwrapped.listResponseMessage?.title,
    unwrapped.listResponseMessage?.singleSelectReply?.selectedRowId,
    unwrapped.imageMessage?.caption,
    unwrapped.videoMessage?.caption,
    unwrapped.documentMessage?.caption,
  ];

  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }

  const interactiveJson = unwrapped.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson;
  if (interactiveJson) {
    try {
      const parsed = JSON.parse(interactiveJson) as { id?: string; display_text?: string };
      const val = parsed.display_text || parsed.id;
      if (val && val.trim().length > 0) return val.trim();
    } catch {
      // Ignore malformed interactive JSON
    }
  }

  return '';
}

/**
 * Builds readable fallback text when /api/messages/send-template is invoked in Baileys QR mode.
 */
export function renderTemplateFallbackText(
  templateName: string,
  params: unknown[] = [],
  fallbackText?: string
): string {
  if (typeof fallbackText === 'string' && fallbackText.trim().length > 0) {
    return fallbackText.trim();
  }

  const values = Array.isArray(params) ? params.map(v => String(v ?? '').trim()).filter(Boolean) : [];
  if (values.length === 0) {
    return `[${templateName}]`;
  }

  return `${values.join(' | ')}`;
}
