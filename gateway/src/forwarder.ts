import type { CbReplyEvent, GatewayConfig } from './types.ts';
import type { RecoveryJournal } from './journal.ts';
import { logger } from './logger.ts';

export interface ForwardResult {
  success: boolean;
  attempts: number;
  statusCode?: number;
  responseText?: string;
  error?: string;
  journaled?: boolean;
}

export interface PipelineHealth {
  lastSuccessAt: string | null;
  lastErrorAt: string | null;
  lastErrorMessage: string | null;
  consecutiveErrors: number;
}

export const pipelineHealth: PipelineHealth = {
  lastSuccessAt: null,
  lastErrorAt: null,
  lastErrorMessage: null,
  consecutiveErrors: 0,
};

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function buildHeaders(config: GatewayConfig, event: CbReplyEvent, replayed = false): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-CB-Message-Id': event.messageId,
    'X-CB-Session-Id': config.SESSION_ID,
  };
  if (config.N8N_WEBHOOK_SECRET) {
    headers['X-Webhook-Secret'] = config.N8N_WEBHOOK_SECRET;
  }
  if (replayed) {
    headers['X-CB-Replayed'] = 'true';
  }
  return headers;
}

export async function forwardReplyToN8n(
  event: CbReplyEvent,
  config: GatewayConfig,
  journal: RecoveryJournal
): Promise<ForwardResult> {
  if (!config.N8N_REPLY_WEBHOOK_URL) {
    return { success: false, attempts: 0, error: 'N8N_REPLY_WEBHOOK_URL is not configured' };
  }

  const maxRetries = Math.max(1, config.N8N_MAX_RETRIES);
  const baseDelay = config.N8N_RETRY_DELAY_MS;
  const timeoutMs = config.N8N_TIMEOUT_MS;
  const payloadString = JSON.stringify(event);

  let lastError = '';
  let lastStatusCode: number | undefined;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const response = await fetch(config.N8N_REPLY_WEBHOOK_URL, {
        method: 'POST',
        headers: buildHeaders(config, event),
        body: payloadString,
        signal: AbortSignal.timeout(timeoutMs),
      });

      lastStatusCode = response.status;
      const bodyText = await response.text().catch(() => '');

      if (response.ok) {
        pipelineHealth.lastSuccessAt = new Date().toISOString();
        pipelineHealth.consecutiveErrors = 0;

        logger.info('Inbound reply forwarded to n8n CB-03', {
          messageId: event.messageId,
          from: event.from,
          status: response.status,
          attempt,
        });

        return {
          success: true,
          attempts: attempt,
          statusCode: response.status,
          responseText: bodyText,
        };
      }

      lastError = `HTTP ${response.status}: ${bodyText || response.statusText}`;

      if (response.status >= 400 && response.status < 500 && response.status !== 429) {
        logger.error('Client error from n8n CB-03 webhook; will not retry', {
          status: response.status,
          messageId: event.messageId,
          error: lastError,
        });
        break;
      }

      logger.warn('Retryable HTTP error from n8n CB-03 webhook', {
        status: response.status,
        attempt,
        maxRetries,
      });
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      logger.warn('Network exception while forwarding reply to n8n CB-03', {
        error: lastError,
        attempt,
        maxRetries,
      });
    }

    if (attempt < maxRetries) {
      await sleep(baseDelay * Math.pow(2, attempt - 1));
    }
  }

  pipelineHealth.lastErrorAt = new Date().toISOString();
  pipelineHealth.lastErrorMessage = lastError;
  pipelineHealth.consecutiveErrors++;

  await journal.appendFailedEvent(event, maxRetries, lastError);

  return {
    success: false,
    attempts: maxRetries,
    statusCode: lastStatusCode,
    error: lastError,
    journaled: true,
  };
}

export async function replayPendingJournal(
  config: GatewayConfig,
  journal: RecoveryJournal
): Promise<{ replayed: number; remaining: number }> {
  if (!config.N8N_REPLY_WEBHOOK_URL) {
    return { replayed: 0, remaining: journal.getPendingCount() };
  }

  const records = await journal.readPendingRecords();
  if (records.length === 0) {
    return { replayed: 0, remaining: 0 };
  }

  logger.info(`Replaying ${records.length} pending CB-03 reply events to n8n`);

  const remaining = [];
  let replayed = 0;

  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    try {
      const response = await fetch(config.N8N_REPLY_WEBHOOK_URL, {
        method: 'POST',
        headers: buildHeaders(config, record.event, true),
        body: JSON.stringify(record.event),
        signal: AbortSignal.timeout(config.N8N_TIMEOUT_MS),
      });

      if (response.ok) {
        replayed++;
        pipelineHealth.lastSuccessAt = new Date().toISOString();
        pipelineHealth.consecutiveErrors = 0;
      } else {
        remaining.push({
          ...record,
          retryAttempts: record.retryAttempts + 1,
          lastError: `Replay failed: HTTP ${response.status}`,
        });
      }
    } catch (err) {
      remaining.push({
        ...record,
        retryAttempts: record.retryAttempts + 1,
        lastError: `Replay network error: ${err instanceof Error ? err.message : String(err)}`,
      });
      for (let j = i + 1; j < records.length; j++) {
        remaining.push(records[j]);
      }
      break;
    }
  }

  await journal.rewriteRecords(remaining);

  logger.info('Reply journal replay finished', { replayed, remaining: remaining.length });
  return { replayed, remaining: remaining.length };
}
