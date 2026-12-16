import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  type WASocket,
  type WAMessage,
} from '@whiskeysockets/baileys';
import QRCode from 'qrcode';
import pino from 'pino';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ActivityItem,
  CbReplyEvent,
  GatewayConfig,
  GatewayMetrics,
} from './types.ts';
import type { RecoveryJournal } from './journal.ts';
import { forwardReplyToN8n } from './forwarder.ts';
import {
  extractBaileysMessageText,
  isGroupJid,
  normalizePhone,
  toCanonicalChatId,
  toWhatsAppJid,
} from './phone.ts';
import { logger } from './logger.ts';

export interface WhatsAppSender {
  readonly isConnected: boolean;
  readonly qrCodeDataUrl: string | null;
  readonly qrRawString: string | null;
  readonly userJid: string | null;
  readonly userPhone: string | null;
  readonly userName: string | null;
  sendTextMessage(target: string, text: string): Promise<{ sent: boolean; messageId: string; to: string; chatId: string }>;
  getRecentActivity(): ActivityItem[];
  recordActivity(item: ActivityItem): void;
  start?(): Promise<void>;
  logoutSession(): Promise<void>;
}

export class BaileysClient implements WhatsAppSender {
  private config: GatewayConfig;
  private journal: RecoveryJournal;
  private metrics: GatewayMetrics;
  private sock: WASocket | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;

  public isConnected = false;
  public qrCodeDataUrl: string | null = null;
  public qrRawString: string | null = null;
  public userJid: string | null = null;
  public userPhone: string | null = null;
  public userName: string | null = null;

  private recentActivity: ActivityItem[] = [];
  private seenMessageIds = new Set<string>();
  private sendQueue: Promise<void> = Promise.resolve();
  private lastSendAt = 0;

  constructor(
    config: GatewayConfig,
    journal: RecoveryJournal,
    metrics: GatewayMetrics
  ) {
    this.config = config;
    this.journal = journal;
    this.metrics = metrics;
  }

  public async start(): Promise<void> {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const { state, saveCreds } = await useMultiFileAuthState(this.config.AUTH_DIR);
    const { version } = await fetchLatestBaileysVersion();
    const baileysLogger = pino({ level: 'silent' });

    this.sock = makeWASocket({
      version,
      auth: state,
      logger: baileysLogger,
      printQRInTerminal: true,
      browser: ['CB-WhatsApp-Gateway', 'Chrome', '122.0.0.0'],
      syncFullHistory: false,
      markOnlineOnConnect: false,
    });

    this.sock.ev.on('creds.update', saveCreds);

    this.sock.ev.on('connection.update', async update => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        this.qrRawString = qr;
        try {
          this.qrCodeDataUrl = await QRCode.toDataURL(qr, { margin: 2, scale: 8 });
        } catch (err) {
          logger.error('Failed to generate QR code data URL', { error: String(err) });
        }
        logger.info('WhatsApp QR code ready — open the Control Panel in your browser to scan.');
      }

      if (connection === 'close') {
        this.isConnected = false;
        const statusCode = (lastDisconnect?.error as { output?: { statusCode?: number } })?.output?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

        logger.warn('WhatsApp connection closed', {
          statusCode,
          shouldReconnect,
          reason: String(lastDisconnect?.error || 'unknown'),
        });

        if (shouldReconnect) {
          this.reconnectTimer = setTimeout(() => {
            this.start().catch(err => logger.error('Reconnect failed', { error: String(err) }));
          }, 5000);
        } else {
          logger.error('WhatsApp session logged out. Clearing stale session and generating a new QR code...');
          this.qrCodeDataUrl = null;
          this.qrRawString = null;
          this.userJid = null;
          this.userPhone = null;
          this.userName = null;
          this.clearAuthDirectory();
          this.reconnectTimer = setTimeout(() => {
            this.start().catch(err => logger.error('Failed to generate new QR after logout', { error: String(err) }));
          }, 2000);
        }
      } else if (connection === 'open') {
        this.isConnected = true;
        this.qrCodeDataUrl = null;
        this.qrRawString = null;
        this.userJid = this.sock?.user?.id || null;
        this.userPhone = this.userJid ? normalizePhone(this.userJid, this.config.DEFAULT_COUNTRY_CODE) : null;
        this.userName = this.sock?.user?.name || null;

        logger.info('WhatsApp connection OPEN & READY', {
          userJid: this.userJid,
          userPhone: this.userPhone,
          userName: this.userName,
        });
      }
    });

    this.sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;

      for (const msg of messages) {
        this.metrics.inboundReceived++;
        await this.processIncomingMessage(msg);
      }
    });
  }

  private rememberMessageId(id: string): boolean {
    if (this.seenMessageIds.has(id)) return false;
    this.seenMessageIds.add(id);
    if (this.seenMessageIds.size > 1000) {
      const oldest = this.seenMessageIds.values().next().value;
      if (oldest) this.seenMessageIds.delete(oldest);
    }
    return true;
  }

  private async resolveSenderJid(msg: WAMessage): Promise<string> {
    const key = msg.key as WAMessage['key'] & {
      remoteJidAlt?: string;
      participantAlt?: string;
    };

    const rawRemote = String(key.remoteJid || '');
    const isGroup = isGroupJid(rawRemote);
    let candidate = isGroup
      ? String(key.participantAlt || key.participant || msg.participant || rawRemote)
      : String(key.remoteJidAlt || rawRemote);

    // Resolve WhatsApp @lid JIDs to real phone JIDs when possible
    if (candidate.toLowerCase().endsWith('@lid') && this.sock) {
      try {
        const pn = await this.sock.signalRepository?.lidMapping?.getPNForLID(candidate);
        if (pn) {
          candidate = pn;
        }
      } catch {
        // Keep candidate if LID mapping is unavailable
      }
    }

    return candidate;
  }

  private async processIncomingMessage(msg: WAMessage): Promise<void> {
    const key = msg.key;
    const messageId = key.id;
    const remoteJid = String(key.remoteJid || '').toLowerCase();

    if (!messageId || !remoteJid) return;
    if (
      remoteJid === 'status@broadcast' ||
      remoteJid.endsWith('@newsletter') ||
      remoteJid.endsWith('@broadcast')
    ) {
      return;
    }

    if (key.fromMe === true && !this.config.ALLOW_OUTGOING_FOR_TESTING) {
      this.metrics.inboundDroppedOutgoing++;
      return;
    }

    if (isGroupJid(remoteJid) && !this.config.FORWARD_GROUP_MESSAGES) {
      this.metrics.inboundDroppedGroup++;
      return;
    }

    const text = extractBaileysMessageText(msg.message);
    if (!text) {
      this.metrics.inboundDroppedNonText++;
      return;
    }

    if (!this.rememberMessageId(messageId)) {
      return;
    }

    const resolvedJid = await this.resolveSenderJid(msg);
    const phone = normalizePhone(resolvedJid, this.config.DEFAULT_COUNTRY_CODE);
    const from = isGroupJid(remoteJid)
      ? remoteJid
      : toCanonicalChatId(resolvedJid, this.config.DEFAULT_COUNTRY_CODE);

    const rawTs = Number(msg.messageTimestamp) || Math.floor(Date.now() / 1000);
    const event: CbReplyEvent = {
      fromMe: Boolean(key.fromMe),
      messageId,
      from,
      phone,
      text,
      timestamp: new Date(rawTs * 1000).toISOString(),
      provider: 'baileys',
      senderName: msg.pushName || null,
    };

    const result = await forwardReplyToN8n(event, this.config, this.journal);
    if (result.success) {
      this.metrics.inboundForwarded++;
    } else {
      this.metrics.inboundFailedJournaled++;
    }

    this.recordActivity({
      id: messageId,
      direction: 'inbound',
      timestamp: new Date().toISOString(),
      peer: from,
      preview: text.length > 90 ? `${text.slice(0, 90)}...` : text,
      status: result.success ? 'forwarded' : 'failed_journaled',
    });
  }

  public async sendTextMessage(
    target: string,
    text: string
  ): Promise<{ sent: boolean; messageId: string; to: string; chatId: string }> {
    if (!this.sock || !this.isConnected) {
      throw new Error('WhatsApp session is not connected. Open the Control Panel and scan the QR code.');
    }

    const jid = toWhatsAppJid(target, this.config.DEFAULT_COUNTRY_CODE);
    if (!jid) {
      throw new Error('Invalid phone number or chatId.');
    }

    const to = isGroupJid(jid) ? jid : normalizePhone(jid, this.config.DEFAULT_COUNTRY_CODE);
    const chatId = toCanonicalChatId(jid, this.config.DEFAULT_COUNTRY_CODE);

    // Serialize sends with a minimum delay to protect the WhatsApp session from burst rate limits
    const runSend = async () => {
      const elapsed = Date.now() - this.lastSendAt;
      const waitMs = Math.max(0, this.config.OUTBOUND_MIN_DELAY_MS - elapsed);
      if (waitMs > 0) {
        await new Promise(resolve => setTimeout(resolve, waitMs));
      }

      const result = await this.sock!.sendMessage(jid, { text: String(text) });
      this.lastSendAt = Date.now();
      return result?.key?.id || `baileys_${Date.now()}`;
    };

    const task = this.sendQueue.then(runSend, runSend);
    this.sendQueue = task.then(
      () => undefined,
      () => undefined
    );

    const messageId = await task;

    this.metrics.outboundSent++;
    this.recordActivity({
      id: messageId,
      direction: 'outbound',
      timestamp: new Date().toISOString(),
      peer: chatId,
      preview: text.length > 90 ? `${text.slice(0, 90)}...` : text,
      status: 'sent',
    });

    return { sent: true, messageId, to, chatId };
  }

  public recordActivity(item: ActivityItem): void {
    this.recentActivity.unshift(item);
    if (this.recentActivity.length > 25) {
      this.recentActivity.pop();
    }
  }

  public getRecentActivity(): ActivityItem[] {
    return [...this.recentActivity];
  }

  private clearAuthDirectory(): void {
    try {
      if (!fs.existsSync(this.config.AUTH_DIR)) {
        fs.mkdirSync(this.config.AUTH_DIR, { recursive: true });
        return;
      }
      for (const entry of fs.readdirSync(this.config.AUTH_DIR)) {
        fs.rmSync(path.join(this.config.AUTH_DIR, entry), { recursive: true, force: true });
      }
    } catch (err) {
      logger.error('Failed to clean auth directory', { error: String(err) });
    }
  }

  public async logoutSession(): Promise<void> {
    if (this.sock) {
      try {
        await this.sock.logout();
      } catch (err) {
        logger.warn('Error during Baileys logout', { error: String(err) });
      }
    }

    this.isConnected = false;
    this.qrCodeDataUrl = null;
    this.qrRawString = null;
    this.userJid = null;
    this.userPhone = null;
    this.userName = null;

    this.clearAuthDirectory();

    this.start().catch(err => logger.error('Failed to restart Baileys after logout', { error: String(err) }));
  }
}
