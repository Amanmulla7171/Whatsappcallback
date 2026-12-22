import type { CbReplyEvent, GatewayConfig, WaStatusEvent } from './types.ts';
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

async function postWithBackoff(
  url: string,
  headers: Record<string, string>,
  payloadString: string,
  maxRetries: number,
  baseDelay: number,
  timeoutMs: number
): Promise<ForwardResult> {
  let lastError = '';
  let lastStatusCode: number | undefined;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: payloadString,
        signal: AbortSignal.timeout(timeoutMs),
      });

      lastStatusCode = response.status;
      const bodyText = await response.text().catch(() => '');

      if (response.ok) {
        return {
          success: true,
          attempts: attempt,
          statusCode: response.status,
          responseText: bodyText,
        };
      }

      lastError = `HTTP ${response.status}: ${bodyText || response.statusText}`;

      if (response.status >= 400 && response.status < 500 && response.status !== 429) {
        break;
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }

    if (attempt < maxRetries) {
      await sleep(baseDelay * Math.pow(2, attempt - 1));
    }
  }

  return {
    success: false,
    attempts: maxRetries,
    statusCode: lastStatusCode,
    error: lastError,
  };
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
  const res = await postWithBackoff(
    config.N8N_REPLY_WEBHOOK_URL,
    buildHeaders(config, event),
    JSON.stringify(event),
    maxRetries,
    config.N8N_RETRY_DELAY_MS,
    config.N8N_TIMEOUT_MS
  );

  if (res.success) {
    pipelineHealth.lastSuccessAt = new Date().toISOString();
    pipelineHealth.consecutiveErrors = 0;

    logger.info('Inbound reply forwarded to n8n CB-03', {
      messageId: event.messageId,
      from: event.from,
      status: res.statusCode,
      attempt: res.attempts,
    });
    return res;
  }

  pipelineHealth.lastErrorAt = new Date().toISOString();
  pipelineHealth.lastErrorMessage = res.error || 'Unknown forwarding error';
  pipelineHealth.consecutiveErrors++;

  await journal.appendFailedEvent(event, maxRetries, res.error || 'Unknown forwarding error');

  return {
    ...res,
    journaled: true,
  };
}

class BoundedAsyncQueue {
  private active = 0;
  private waiters: Array<() => void> = [];

  async run<T>(maxConcurrency: number, fn: () => Promise<T>): Promise<T> {
    const cap = Math.max(1, maxConcurrency);
    if (this.active >= cap) {
      await new Promise<void>(resolve => this.waiters.push(resolve));
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      const next = this.waiters.shift();
      if (next) next();
    }
  }
}

const inboundQueue = new BoundedAsyncQueue();

export function enqueueInboundReplyForward(
  event: CbReplyEvent,
  config: GatewayConfig,
  journal: RecoveryJournal,
  maxConcurrency = 20
): Promise<ForwardResult> {
  return inboundQueue.run(maxConcurrency, () => forwardReplyToN8n(event, config, journal));
}

let replayInFlight: Promise<{ replayed: number; remaining: number }> | null = null;

export async function replayPendingJournal(
  config: GatewayConfig,
  journal: RecoveryJournal
): Promise<{ replayed: number; remaining: number }> {
  if (replayInFlight) {
    return replayInFlight;
  }

  const run = async (): Promise<{ replayed: number; remaining: number }> => {
    if (!config.N8N_REPLY_WEBHOOK_URL && !config.N8N_STATUS_WEBHOOK_URL) {
      return { replayed: 0, remaining: journal.getPendingCount() + journal.getPendingStatusCount() };
    }

    const records = config.N8N_REPLY_WEBHOOK_URL ? await journal.takeAllPendingRecords() : [];
    const statusRecords = config.N8N_STATUS_WEBHOOK_URL ? await journal.takeAllPendingStatuses() : [];
    if (records.length === 0 && statusRecords.length === 0) {
      return { replayed: 0, remaining: 0 };
    }

    if (records.length > 0) {
      logger.info(`Replaying ${records.length} pending CB-03 reply events to n8n`);
    }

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

    await journal.appendBatchRecords(remaining);

    // Also replay any failed delivery status receipts
    if (statusRecords.length > 0) {
      const remainingStatuses = [];
      for (let i = 0; i < statusRecords.length; i++) {
        const sr = statusRecords[i];
        const ok = await forwardStatusToN8n(sr.statusEvent, config);
        if (ok) {
          replayed++;
        } else {
          remainingStatuses.push({
            ...sr,
            retryAttempts: sr.retryAttempts + 1,
            lastError: 'Status replay failed',
          });
        }
      }
      await journal.appendBatchStatuses(remainingStatuses);
    }

    const totalRemaining = journal.getPendingCount() + journal.getPendingStatusCount();
    logger.info('Reply journal replay finished', { replayed, remaining: totalRemaining });
    return { replayed, remaining: totalRemaining };
  };

  replayInFlight = run().finally(() => {
    replayInFlight = null;
  });
  return replayInFlight;
}

export async function forwardStatusToN8n(
  statusEvent: WaStatusEvent,
  config: GatewayConfig,
  journal?: RecoveryJournal
): Promise<boolean> {
  if (!config.N8N_STATUS_WEBHOOK_URL) return false;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-CB-Wamid': statusEvent.wamid,
  };
  if (config.N8N_WEBHOOK_SECRET) {
    headers['X-Webhook-Secret'] = config.N8N_WEBHOOK_SECRET;
  }

  const maxRetries = Math.max(1, config.N8N_MAX_RETRIES);
  const res = await postWithBackoff(
    config.N8N_STATUS_WEBHOOK_URL,
    headers,
    JSON.stringify(statusEvent),
    maxRetries,
    config.N8N_RETRY_DELAY_MS,
    config.N8N_TIMEOUT_MS
  );

  if (res.success) return true;

  logger.warn('Failed to forward WA delivery status to n8n', {
    wamid: statusEvent.wamid,
    status: statusEvent.status,
    error: res.error,
  });

  if (journal) {
    await journal.appendFailedStatus(statusEvent, maxRetries, res.error || 'Status forward failed');
  }
  return false;
}
