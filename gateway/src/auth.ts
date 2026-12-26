import crypto from 'node:crypto';
import type * as http from 'node:http';
import type { AuthenticatedUserSession, GatewayConfig, UserRole } from './types.ts';
import type { SettingsStore } from './settings-store.ts';
import { timingSafeEqualHex } from './settings-store.ts';

const SESSION_COOKIE_NAME = 'cb_wa_auth_session';
const DEFAULT_COOKIE_TTL_SEC = 604800; // 7 days

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPasswordHash(password: string, storedHash: string): boolean {
  const parts = String(storedHash || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') {
    return false;
  }
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(derived, expectedBuf);
}

const EPHEMERAL_SESSION_SECRET = crypto.randomBytes(32).toString('hex');

function getSigningSecret(configOrPassword?: string): string {
  if (configOrPassword && configOrPassword.trim().length > 0) {
    return configOrPassword.trim();
  }
  return EPHEMERAL_SESSION_SECRET;
}

export function computeSessionToken(password: string): string {
  return crypto.createHmac('sha256', 'cb_gateway_salt_v1_2026').update(password).digest('hex');
}

export function createSignedSessionToken(
  session: AuthenticatedUserSession,
  signingSecret: string,
  ttlSeconds = DEFAULT_COOKIE_TTL_SEC
): string {
  const payload = {
    uid: session.userId,
    usr: session.username,
    name: session.fullName,
    role: session.role,
    tenant: session.tenantSlug || 'default-client',
    states: Array.isArray(session.allowedStates) ? session.allowedStates : [],
    dept: session.assignedDepartment || 'ALL',
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getSigningSecret(signingSecret))
    .update(payloadB64)
    .digest('base64url');
  return `v2.${payloadB64}.${sig}`;
}

export function verifySignedSessionToken(
  token: string,
  signingSecret: string
): AuthenticatedUserSession | null {
  if (!token || !token.startsWith('v2.')) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [, payloadB64, sigProvided] = parts;
  if (!payloadB64 || !sigProvided) return null;

  const expectedSig = crypto
    .createHmac('sha256', getSigningSecret(signingSecret))
    .update(payloadB64)
    .digest('base64url');
  const bufA = Buffer.from(sigProvided, 'utf8');
  const bufB = Buffer.from(expectedSig, 'utf8');
  if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
      uid?: string;
      usr?: string;
      name?: string;
      role?: UserRole;
      tenant?: string;
      states?: string[];
      dept?: string;
      exp?: number;
    };
    if (!parsed.usr || !parsed.role || (parsed.exp && parsed.exp < Math.floor(Date.now() / 1000))) {
      return null;
    }
    return {
      userId: String(parsed.uid || parsed.usr),
      username: String(parsed.usr),
      fullName: String(parsed.name || parsed.usr),
      role: parsed.role,
      tenantSlug: String(parsed.tenant || 'default-client'),
      allowedStates: Array.isArray(parsed.states) ? parsed.states.map(s => String(s).trim()).filter(Boolean) : [],
      assignedDepartment: String(parsed.dept || 'ALL').toUpperCase(),
    };
  } catch {
    return null;
  }
}

export function parseCookies(req: http.IncomingMessage): Record<string, string> {
  const list: Record<string, string> = {};
  const rc = req.headers.cookie;
  if (!rc) return list;

  for (const cookie of rc.split(';')) {
    const parts = cookie.split('=');
    const key = parts.shift()?.trim();
    if (key) {
      list[key] = decodeURIComponent(parts.join('=') || '');
    }
  }
  return list;
}

export function getSessionSigningKey(config: GatewayConfig): string {
  return (
    config.SESSION_SIGNING_SECRET ||
    config.DASHBOARD_PASSWORD ||
    config.GATEWAY_API_KEY ||
    EPHEMERAL_SESSION_SECRET
  );
}

export function getAuthenticatedSession(
  req: http.IncomingMessage,
  configOrPassword?: GatewayConfig | string
): AuthenticatedUserSession | null {
  const dashboardPassword =
    typeof configOrPassword === 'string'
      ? configOrPassword
      : configOrPassword?.DASHBOARD_PASSWORD || '';
  const signingKey =
    typeof configOrPassword === 'string'
      ? getSigningSecret(configOrPassword)
      : configOrPassword
        ? getSessionSigningKey(configOrPassword)
        : 'cb_gateway_salt_v1_2026';

  const cookies = parseCookies(req);
  const rawCookie = cookies[SESSION_COOKIE_NAME] || '';
  if (rawCookie.startsWith('v2.')) {
    const signed = verifySignedSessionToken(rawCookie, signingKey);
    if (signed) return signed;
  }

  if (dashboardPassword && dashboardPassword.trim().length > 0) {
    const expectedToken = computeSessionToken(dashboardPassword);
    if (rawCookie && rawCookie === expectedToken) {
      return {
        userId: 'super-admin',
        username: 'admin',
        fullName: 'Super Admin',
        role: 'SUPER_ADMIN',
        tenantSlug: 'default-client',
        allowedStates: [],
        isLegacySuperAdmin: true,
      };
    }

    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const bearer = authHeader.slice(7).trim();
      if (bearer === expectedToken || bearer === dashboardPassword) {
        return {
          userId: 'super-admin',
          username: 'admin',
          fullName: 'Super Admin',
          role: 'SUPER_ADMIN',
          tenantSlug: 'default-client',
          allowedStates: [],
          isLegacySuperAdmin: true,
        };
      }
      if (bearer.startsWith('v2.')) {
        const signedBearer = verifySignedSessionToken(bearer, signingKey);
        if (signedBearer) return signedBearer;
      }
    }
  }

  return null;
}

export function isDashboardAuthenticated(
  req: http.IncomingMessage,
  configOrPassword?: GatewayConfig | string,
  hasDbUsers = false
): boolean {
  const dashboardPassword =
    typeof configOrPassword === 'string'
      ? configOrPassword
      : configOrPassword?.DASHBOARD_PASSWORD || '';

  const session = getAuthenticatedSession(req, configOrPassword);
  if (session) return true;

  if ((!dashboardPassword || dashboardPassword.trim().length === 0) && !hasDbUsers) {
    return true;
  }

  return false;
}

export function isRoleAllowed(session: AuthenticatedUserSession | null, allowed: UserRole[]): boolean {
  if (!session) return true; // Only reached when auth is disabled (open local dev)
  if (session.role === 'SUPER_ADMIN') return true;
  return allowed.includes(session.role);
}

export function enforceStateFilter(requestedState: string, session: AuthenticatedUserSession | null): string {
  if (!session || session.role === 'SUPER_ADMIN' || session.allowedStates.length === 0) {
    return requestedState || 'ALL';
  }
  const reqNorm = String(requestedState || 'ALL').trim();
  if (!reqNorm || reqNorm.toUpperCase() === 'ALL') {
    return session.allowedStates[0] || 'ALL';
  }
  const match = session.allowedStates.find(s => s.toLowerCase() === reqNorm.toLowerCase());
  return match || session.allowedStates[0] || '__FORBIDDEN_STATE__';
}

export function extractApiKeyFromRequest(req: http.IncomingMessage): string {
  const headerKey = req.headers['x-api-key'];
  if (typeof headerKey === 'string' && headerKey.trim().length > 0) {
    return headerKey.trim();
  }

  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }

  return '';
}

export function isApiKeyConfigured(config: GatewayConfig, settingsStore?: SettingsStore): boolean {
  return Boolean(config.GATEWAY_API_KEY.trim()) || Boolean(settingsStore?.hasConfiguredKeys());
}

export function isApiKeyAuthorized(
  req: http.IncomingMessage,
  apiKey?: string,
  settingsStore?: SettingsStore
): boolean {
  const hasEnvKey = Boolean(apiKey && apiKey.trim().length > 0);
  const hasStoredKeys = Boolean(settingsStore?.hasConfiguredKeys());

  if (!hasEnvKey && !hasStoredKeys) {
    return true;
  }

  const candidate = extractApiKeyFromRequest(req);
  if (!candidate) {
    return false;
  }

  if (hasEnvKey && apiKey && timingSafeEqualHex(candidate, apiKey.trim())) {
    return true;
  }

  if (settingsStore && settingsStore.verifyApiKey(candidate)) {
    return true;
  }

  return false;
}

export function isApiRequestAuthorized(
  req: http.IncomingMessage,
  config: GatewayConfig,
  settingsStore?: SettingsStore,
  hasDbUsers = false
): boolean {
  const hasApiKey = isApiKeyConfigured(config, settingsStore);
  const hasPassword = config.DASHBOARD_PASSWORD.trim().length > 0 || hasDbUsers;

  if (!hasApiKey && !hasPassword) {
    return true;
  }

  const internalToken = req.headers['x-internal-token'];
  if (
    config.INTERNAL_SERVICE_SECRET.length > 0 &&
    typeof internalToken === 'string' &&
    timingSafeEqualHex(internalToken.trim(), config.INTERNAL_SERVICE_SECRET)
  ) {
    return true;
  }

  if (hasApiKey && isApiKeyAuthorized(req, config.GATEWAY_API_KEY, settingsStore)) {
    return true;
  }

  if (hasPassword) {
    return isDashboardAuthenticated(req, config, hasDbUsers);
  }

  return false;
}

export function isHttpsRequest(req: http.IncomingMessage): boolean {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0]?.trim().toLowerCase();
  if (proto === 'https') return true;
  return Boolean((req.socket as { encrypted?: boolean } | undefined)?.encrypted);
}

export function createAuthCookieHeader(password: string, secure = false): string {
  const token = computeSessionToken(password);
  return `${SESSION_COOKIE_NAME}=${token}; Path=/; Max-Age=604800; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

export function createUserAuthCookieHeader(
  session: AuthenticatedUserSession,
  signingSecret: string,
  secure = false
): string {
  const token = createSignedSessionToken(session, signingSecret);
  return `${SESSION_COOKIE_NAME}=${token}; Path=/; Max-Age=604800; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

export function createLogoutCookieHeader(secure = false): string {
  return `${SESSION_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}
