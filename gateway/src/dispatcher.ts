import type { DatabasePool, DueFollowupRow } from './db.ts';
import type { GatewayConfig, TemplateButtonInput } from './types.ts';
import { sanitizeTemplateParam } from './cloud-api.ts';
import { normalizePhone } from './phone.ts';
import { logger } from './logger.ts';

export interface OutboundTemplateDispatchResult {
  sent: boolean;
  messageId: string;
  provider: string;
}

export type SendTemplateExecutor = (input: {
  phone: string;
  templateName: string;
  languageCode: string;
  params: string[];
  buttons: TemplateButtonInput[];
  fallbackText: string;
}) => Promise<OutboundTemplateDispatchResult>;

export interface ConcurrentDispatchOptions {
  tenantSlug: string;
  forceGroupId?: string | null;
  batchLimit?: number;
  autoDrain?: boolean;
  maxTotal?: number;
  customTemplate?: string | null;
  concurrency?: number;
  ratePerSec?: number;
  onProgress?: (progress: {
    claimedTotal: number;
    processedCount: number;
    sentCount: number;
    failedCount: number;
    batchesCompleted: number;
  }) => void;
}

export interface ConcurrentDispatchSummary {
  status: 'COMPLETED';
  tenant_slug: string;
  force_group_id: string | null;
  provider: string;
  concurrency: number;
  ratePerSec: number;
  claimedCount: number;
  sentCount: number;
  failedCount: number;
  batchesCompleted: number;
  durationMs: number;
}

function formatDispatchMessage(row: DueFollowupRow, customTemplate?: string | null): {
  fallbackText: string;
  templateName: string;
  languageCode: string;
  templateParams: string[];
  templateButtons: TemplateButtonInput[];
} {
  const stageLabel = row.target_stage === 'DAY_5' ? '2nd Follow-Up (Day +5)' : '1st Follow-Up (Day +3)';
  const rawSummary = String(row.product_summary || `${row.item_count || 1} items`).trim();
  const formattedItems = rawSummary.startsWith('•') ? rawSummary : `• ${rawSummary}`;
  const totalFormatted = Number(row.total_amount || 0).toFixed(2);

  let fallbackText: string;
  if (customTemplate && customTemplate.trim()) {
    const vars: Record<string, string> = {
      stage_label: stageLabel,
      enterprise_name: row.enterprise_name || '',
      rmf_code: row.rmf_code || '',
      item_count: String(row.item_count || 1),
      total_amount: totalFormatted,
      billing_date: row.billing_date || '',
      dispatch_nos: row.dispatch_nos || '',
      invoice_nos: row.invoice_nos || '',
      courier_names: row.courier_names || '',
      items: formattedItems,
    };
    fallbackText = customTemplate.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, k: string) =>
      vars[k] !== undefined ? vars[k] : ''
    );
  } else {
    fallbackText = [
      `📦 *Delivery Confirmation — ${stageLabel}*`,
      ``,
      `🏢 *Franchise:* ${row.enterprise_name} (${row.rmf_code})`,
      `📋 *Total Orders:* ${row.item_count || 1} | *Total Value:* ₹${totalFormatted}`,
      `📅 *Billing Date:* ${row.billing_date}`,
      `🚚 *Dispatch Docs:* ${row.dispatch_nos}`,
      `🧾 *Invoices:* ${row.invoice_nos}`,
      `🚛 *Courier:* ${row.courier_names}`,
      ``,
      `📦 *Items Dispatched:*`,
      formattedItems,
      ``,
      `Has your material arrived? Please reply:`,
      `*1* — Yes, Arrived`,
      `*2* — No, Not Arrived`,
    ].join('\n');
  }

  const templateName = row.template_name || 'cb_delivery_confirm_v1';
  const languageCode = row.language_code || 'en';
  const templateParams = [
    stageLabel,
    row.enterprise_name || 'Vendor',
    row.rmf_code || '-',
    String(row.item_count || 1),
    totalFormatted,
    row.billing_date || '-',
    row.dispatch_nos || '-',
    row.invoice_nos || '-',
    row.courier_names || '-',
    formattedItems.replace(/\n+/g, ', '),
  ].map(sanitizeTemplateParam);

  const templateButtons: TemplateButtonInput[] = [
    { index: 0, subType: 'quick_reply', payload: `CB_YES:${row.group_id}` },
    { index: 1, subType: 'quick_reply', payload: `CB_NO:${row.group_id}` },
  ];

  return { fallbackText, templateName, languageCode, templateParams, templateButtons };
}

class TokenRateLimiter {
  private minIntervalMs: number;
  private nextSlotAt = 0;
  private chain: Promise<void> = Promise.resolve();

  constructor(ratePerSec: number) {
    this.minIntervalMs = Math.max(10, Math.floor(1000 / Math.max(1, ratePerSec)));
  }

  async waitTurn(): Promise<void> {
    const run = this.chain.then(async () => {
      const now = Date.now();
      const target = Math.max(now, this.nextSlotAt);
      const waitMs = target - now;
      this.nextSlotAt = target + this.minIntervalMs;
      if (waitMs > 0) {
        await new Promise(resolve => setTimeout(resolve, waitMs));
      }
    });
    this.chain = run.catch(() => undefined);
    return run;
  }
}

export async function runConcurrentDispatch(
  config: GatewayConfig,
  db: DatabasePool,
  sendTemplate: SendTemplateExecutor,
  opts: ConcurrentDispatchOptions
): Promise<ConcurrentDispatchSummary> {
  const startedAt = Date.now();
  const isBaileys = config.PROVIDER_MODE === 'baileys';
  const effectiveConcurrency = isBaileys
    ? 1
    : Math.min(Math.max(Number(opts.concurrency) || config.CONCURRENT_SEND_CONCURRENCY, 1), 50);
  const effectiveRatePerSec = isBaileys
    ? 0.16
    : Math.min(Math.max(Number(opts.ratePerSec) || config.CONCURRENT_SEND_RATE_PER_SEC, 1), 80);

  const batchLimit = Math.min(Math.max(Number(opts.batchLimit) || 100, 1), 200);
  const autoDrain = opts.autoDrain === true && !opts.forceGroupId;
  const maxTotal = Math.min(Math.max(Number(opts.maxTotal) || 5000, 1), 50000);
  const limiter = new TokenRateLimiter(effectiveRatePerSec);

  let claimedTotal = 0;
  let processedCount = 0;
  let sentCount = 0;
  let failedCount = 0;
  let batchesCompleted = 0;

  while (claimedTotal < maxTotal) {
    const remainingBudget = maxTotal - claimedTotal;
    const claimRows = await db.claimDueFollowups(
      opts.tenantSlug,
      opts.forceGroupId || null,
      Math.min(batchLimit, remainingBudget)
    );

    if (claimRows.length === 0) {
      break;
    }

    claimedTotal += claimRows.length;
    let cursor = 0;

    const worker = async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= claimRows.length) break;
        const row = claimRows[idx];
        if (!row) continue;

        const digits = normalizePhone(row.whatsapp_no, config.DEFAULT_COUNTRY_CODE);
        const formatted = formatDispatchMessage(row, opts.customTemplate);

        if (!/^[1-9]\d{10,14}$/.test(digits)) {
          await db.markDispatchFailed(row.group_id, row.target_stage, `Invalid phone number: ${row.whatsapp_no}`);
          failedCount++;
          processedCount++;
          continue;
        }

        try {
          if (isBaileys) {
            const jitterMs = 4000 + Math.floor(Math.random() * 5000);
            await new Promise(resolve => setTimeout(resolve, jitterMs));
          } else {
            await limiter.waitTurn();
          }

          const res = await sendTemplate({
            phone: digits,
            templateName: formatted.templateName,
            languageCode: formatted.languageCode,
            params: formatted.templateParams,
            buttons: formatted.templateButtons,
            fallbackText: formatted.fallbackText,
          });

          if (res.sent) {
            await db.markDispatchSent(
              row.group_id,
              row.target_stage,
              res.messageId,
              formatted.fallbackText,
              formatted.templateName,
              formatted.languageCode
            );
            sentCount++;
          } else {
            await db.markDispatchFailed(row.group_id, row.target_stage, 'Gateway returned sent=false');
            failedCount++;
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          logger.warn('Concurrent dispatcher failed item', {
            groupId: row.group_id,
            rmfCode: row.rmf_code,
            error: msg,
          });
          await db.markDispatchFailed(row.group_id, row.target_stage, msg).catch(() => undefined);
          failedCount++;
        } finally {
          processedCount++;
          opts.onProgress?.({
            claimedTotal,
            processedCount,
            sentCount,
            failedCount,
            batchesCompleted,
          });
        }
      }
    };

    const workersCount = Math.min(effectiveConcurrency, claimRows.length);
    await Promise.all(Array.from({ length: workersCount }, () => worker()));
    batchesCompleted++;
    opts.onProgress?.({
      claimedTotal,
      processedCount,
      sentCount,
      failedCount,
      batchesCompleted,
    });

    if (!autoDrain || claimRows.length < batchLimit) {
      break;
    }
  }

  return {
    status: 'COMPLETED',
    tenant_slug: opts.tenantSlug,
    force_group_id: opts.forceGroupId || null,
    provider: config.PROVIDER_MODE,
    concurrency: effectiveConcurrency,
    ratePerSec: effectiveRatePerSec,
    claimedCount: claimedTotal,
    sentCount,
    failedCount,
    batchesCompleted,
    durationMs: Date.now() - startedAt,
  };
}
