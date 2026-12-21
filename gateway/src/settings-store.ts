import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { GatewayConfig, ProviderMode } from './types.ts';
import { logger } from './logger.ts';

export interface ApiKeyRecord {
  id: string;
  name: string;
  prefix: string;
  keyHash: string;
  createdAt: string;
  lastUsedAt: string | null;
  revoked: boolean;
}

export interface PublicApiKeyInfo {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  revoked: boolean;
}

interface PersistedSettings {
  apiKeys: ApiKeyRecord[];
  n8nReplyWebhookUrl?: string;
  n8nWebhookSecret?: string;
  providerMode?: ProviderMode;
  waGraphVersion?: string;
  waPhoneNumberId?: string;
  waAccessToken?: string;
  waVerifyToken?: string;
}

function hashApiKey(plainKey: string): string {
  return crypto.createHash('sha256').update(plainKey).digest('hex');
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Persists gateway API keys and n8n webhook connection settings in a JSON file
 * inside the mounted data directory so UI-created keys survive container restarts.
 */
export class SettingsStore {
  private settingsDir: string;
  private filePath: string;
  private state: PersistedSettings = { apiKeys: [] };

  constructor(settingsDir = './data/journal', config?: GatewayConfig) {
    this.settingsDir = settingsDir;
    this.filePath = path.join(settingsDir, 'gateway-settings.json');
    this.loadFromDisk();
    if (config) {
      this.applyToConfig(config);
    }
  }

  private ensureDirectory(): void {
    if (!fs.existsSync(this.settingsDir)) {
      fs.mkdirSync(this.settingsDir, { recursive: true });
    }
  }

  private loadFromDisk(): void {
    try {
      if (!fs.existsSync(this.filePath)) {
        this.state = { apiKeys: [] };
        return;
      }
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedSettings>;
      this.state = {
        apiKeys: Array.isArray(parsed.apiKeys) ? parsed.apiKeys : [],
        n8nReplyWebhookUrl:
          typeof parsed.n8nReplyWebhookUrl === 'string' ? parsed.n8nReplyWebhookUrl : undefined,
        n8nWebhookSecret:
          typeof parsed.n8nWebhookSecret === 'string' ? parsed.n8nWebhookSecret : undefined,
        providerMode:
          parsed.providerMode === 'cloud_api' ||
          parsed.providerMode === 'baileys' ||
          parsed.providerMode === 'simulator'
            ? parsed.providerMode
            : undefined,
        waGraphVersion:
          typeof parsed.waGraphVersion === 'string' ? parsed.waGraphVersion : undefined,
        waPhoneNumberId:
          typeof parsed.waPhoneNumberId === 'string' ? parsed.waPhoneNumberId : undefined,
        waAccessToken:
          typeof parsed.waAccessToken === 'string' ? parsed.waAccessToken : undefined,
        waVerifyToken:
          typeof parsed.waVerifyToken === 'string' ? parsed.waVerifyToken : undefined,
      };
    } catch (err) {
      logger.error('Failed to load gateway settings from disk; using defaults', {
        error: err instanceof Error ? err.message : String(err),
        filePath: this.filePath,
      });
      this.state = { apiKeys: [] };
    }
  }

  private saveToDisk(): void {
    try {
      this.ensureDirectory();
      const tempPath = `${this.filePath}.tmp`;
      fs.writeFileSync(tempPath, JSON.stringify(this.state, null, 2), 'utf8');
      fs.renameSync(tempPath, this.filePath);
    } catch (err) {
      logger.error('Failed to persist gateway settings to disk', {
        error: err instanceof Error ? err.message : String(err),
        filePath: this.filePath,
      });
    }
  }

  public applyToConfig(config: GatewayConfig): void {
    if (this.state.n8nReplyWebhookUrl !== undefined) {
      config.N8N_REPLY_WEBHOOK_URL = this.state.n8nReplyWebhookUrl;
      try {
        config.N8N_WEBHOOK_BASE = new URL(this.state.n8nReplyWebhookUrl).origin;
      } catch {
        // Keep existing base if URL is malformed
      }
    }
    if (this.state.n8nWebhookSecret !== undefined) {
      config.N8N_WEBHOOK_SECRET = this.state.n8nWebhookSecret;
    }
    if (this.state.providerMode !== undefined) {
      config.PROVIDER_MODE = this.state.providerMode;
      config.WA_CLOUD_ENABLED = this.state.providerMode === 'cloud_api';
    }
    if (this.state.waGraphVersion) {
      config.WA_GRAPH_VERSION = this.state.waGraphVersion;
    }
    if (this.state.waPhoneNumberId !== undefined) {
      config.WA_PHONE_NUMBER_ID = this.state.waPhoneNumberId;
    }
    if (this.state.waAccessToken !== undefined) {
      config.WA_ACCESS_TOKEN = this.state.waAccessToken;
    }
    if (this.state.waVerifyToken !== undefined) {
      config.WA_VERIFY_TOKEN = this.state.waVerifyToken;
    }
  }

  public listApiKeys(): PublicApiKeyInfo[] {
    return this.state.apiKeys.map(({ id, name, prefix, createdAt, lastUsedAt, revoked }) => ({
      id,
      name,
      prefix,
      createdAt,
      lastUsedAt,
      revoked,
    }));
  }

  public getActiveKeyCount(): number {
    return this.state.apiKeys.filter(k => !k.revoked).length;
  }

  public hasActiveKeys(): boolean {
    return this.state.apiKeys.some(k => !k.revoked);
  }

  public hasConfiguredKeys(): boolean {
    return this.state.apiKeys.length > 0;
  }

  public createApiKey(name: string): { record: PublicApiKeyInfo; plainKey: string } {
    const cleanName = name.trim().slice(0, 80) || 'n8n Key';
    const plainKey = `cbwa_${crypto.randomBytes(24).toString('hex')}`;
    const prefix = `${plainKey.slice(0, 12)}...${plainKey.slice(-4)}`;

    const record: ApiKeyRecord = {
      id: `key_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
      name: cleanName,
      prefix,
      keyHash: hashApiKey(plainKey),
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
      revoked: false,
    };

    this.state.apiKeys.unshift(record);
    this.saveToDisk();

    return {
      record: {
        id: record.id,
        name: record.name,
        prefix: record.prefix,
        createdAt: record.createdAt,
        lastUsedAt: record.lastUsedAt,
        revoked: record.revoked,
      },
      plainKey,
    };
  }

  public verifyApiKey(candidate: string): boolean {
    if (!candidate) return false;
    const candidateHash = hashApiKey(candidate);

    for (const item of this.state.apiKeys) {
      if (item.revoked) continue;
      if (timingSafeEqualHex(item.keyHash, candidateHash)) {
        item.lastUsedAt = new Date().toISOString();
        this.saveToDisk();
        return true;
      }
    }
    return false;
  }

  public revokeApiKey(id: string): boolean {
    const target = this.state.apiKeys.find(k => k.id === id);
    if (!target) return false;
    target.revoked = true;
    this.saveToDisk();
    return true;
  }

  public deleteApiKey(id: string): boolean {
    const before = this.state.apiKeys.length;
    this.state.apiKeys = this.state.apiKeys.filter(k => k.id !== id);
    if (this.state.apiKeys.length === before) return false;
    this.saveToDisk();
    return true;
  }

  public updateN8nConfig(
    config: GatewayConfig,
    n8nReplyWebhookUrl: string,
    n8nWebhookSecret?: string,
    clearSecret = false
  ): void {
    const cleanUrl = n8nReplyWebhookUrl.trim();
    this.state.n8nReplyWebhookUrl = cleanUrl;
    config.N8N_REPLY_WEBHOOK_URL = cleanUrl;
    try {
      config.N8N_WEBHOOK_BASE = new URL(cleanUrl).origin;
    } catch {
      // Keep existing base if URL is malformed
    }

    if (clearSecret) {
      this.state.n8nWebhookSecret = '';
      config.N8N_WEBHOOK_SECRET = '';
    } else if (typeof n8nWebhookSecret === 'string' && n8nWebhookSecret.length > 0) {
      this.state.n8nWebhookSecret = n8nWebhookSecret;
      config.N8N_WEBHOOK_SECRET = n8nWebhookSecret;
    }

    this.saveToDisk();
  }

  public updateWhatsAppConfig(
    config: GatewayConfig,
    opts: {
      providerMode: ProviderMode;
      waGraphVersion?: string;
      waPhoneNumberId?: string;
      waAccessToken?: string;
      waVerifyToken?: string;
    }
  ): void {
    this.state.providerMode = opts.providerMode;
    config.PROVIDER_MODE = opts.providerMode;
    config.WA_CLOUD_ENABLED = opts.providerMode === 'cloud_api';

    if (typeof opts.waGraphVersion === 'string' && opts.waGraphVersion.trim()) {
      this.state.waGraphVersion = opts.waGraphVersion.trim();
      config.WA_GRAPH_VERSION = this.state.waGraphVersion;
    }
    if (typeof opts.waPhoneNumberId === 'string' && opts.waPhoneNumberId.trim()) {
      this.state.waPhoneNumberId = opts.waPhoneNumberId.trim();
      config.WA_PHONE_NUMBER_ID = this.state.waPhoneNumberId;
    }
    if (typeof opts.waAccessToken === 'string' && opts.waAccessToken.trim()) {
      this.state.waAccessToken = opts.waAccessToken.trim();
      config.WA_ACCESS_TOKEN = this.state.waAccessToken;
    }
    if (typeof opts.waVerifyToken === 'string' && opts.waVerifyToken.trim()) {
      this.state.waVerifyToken = opts.waVerifyToken.trim();
      config.WA_VERIFY_TOKEN = this.state.waVerifyToken;
    }

    this.saveToDisk();
  }
}
