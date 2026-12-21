import fs from 'node:fs';
import path from 'node:path';
import type { CbReplyEvent, WaStatusEvent } from './types.ts';
import { logger } from './logger.ts';

export interface JournalRecord {
  event: CbReplyEvent;
  failedAt: string;
  retryAttempts: number;
  lastError: string;
}

export interface StatusJournalRecord {
  statusEvent: WaStatusEvent;
  failedAt: string;
  retryAttempts: number;
  lastError: string;
}

class JsonlQueueFile<T> {
  private filePath: string;
  private journalDir: string;
  public count = 0;

  constructor(journalDir: string, filename: string) {
    this.journalDir = journalDir;
    this.filePath = path.join(journalDir, filename);
    this.count = this.countSync();
  }

  private ensureDirectory(): void {
    if (!fs.existsSync(this.journalDir)) {
      fs.mkdirSync(this.journalDir, { recursive: true });
    }
  }

  private countSync(): number {
    try {
      if (!fs.existsSync(this.filePath)) return 0;
      const content = fs.readFileSync(this.filePath, 'utf8');
      return content.split('\n').filter(l => l.trim().length > 0).length;
    } catch {
      return 0;
    }
  }

  async append(item: T): Promise<void> {
    this.ensureDirectory();
    await fs.promises.appendFile(this.filePath, JSON.stringify(item) + '\n', 'utf8');
    this.count++;
  }

  async appendBatch(items: T[]): Promise<void> {
    if (items.length === 0) return;
    this.ensureDirectory();
    const data = items.map(r => JSON.stringify(r)).join('\n') + '\n';
    await fs.promises.appendFile(this.filePath, data, 'utf8');
    this.count += items.length;
  }

  async readAll(): Promise<T[]> {
    if (!fs.existsSync(this.filePath)) {
      this.count = 0;
      return [];
    }
    const content = await fs.promises.readFile(this.filePath, 'utf8');
    const items: T[] = [];
    for (const line of content.split('\n')) {
      if (!line.trim()) continue;
      try {
        items.push(JSON.parse(line) as T);
      } catch {
        // Skip corrupt line
      }
    }
    this.count = items.length;
    return items;
  }

  async takeAll(): Promise<T[]> {
    if (!fs.existsSync(this.filePath)) {
      this.count = 0;
      return [];
    }
    const items = await this.readAll();
    await fs.promises.unlink(this.filePath).catch(() => undefined);
    this.count = 0;
    return items;
  }

  async rewrite(remaining: T[]): Promise<void> {
    this.ensureDirectory();
    if (remaining.length === 0) {
      if (fs.existsSync(this.filePath)) {
        await fs.promises.unlink(this.filePath);
      }
      this.count = 0;
      return;
    }
    const data = remaining.map(r => JSON.stringify(r)).join('\n') + '\n';
    const tempPath = `${this.filePath}.tmp`;
    await fs.promises.writeFile(tempPath, data, 'utf8');
    await fs.promises.rename(tempPath, this.filePath);
    this.count = remaining.length;
  }
}

export class RecoveryJournal {
  private journalDir: string;
  private replyQueue: JsonlQueueFile<JournalRecord>;
  private statusQueue: JsonlQueueFile<StatusJournalRecord>;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(journalDir = './data/journal') {
    this.journalDir = journalDir;
    this.ensureDirectory();
    this.replyQueue = new JsonlQueueFile<JournalRecord>(journalDir, 'failed-replies.jsonl');
    this.statusQueue = new JsonlQueueFile<StatusJournalRecord>(journalDir, 'failed-statuses.jsonl');
  }

  private ensureDirectory(): void {
    try {
      if (!fs.existsSync(this.journalDir)) {
        fs.mkdirSync(this.journalDir, { recursive: true });
      }
    } catch (err) {
      logger.error('Failed to initialize recovery journal directory', {
        error: err instanceof Error ? err.message : String(err),
        dir: this.journalDir,
      });
    }
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeChain.then(fn, fn);
    this.writeChain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  async appendFailedEvent(
    event: CbReplyEvent,
    retryAttempts: number,
    lastError: string
  ): Promise<void> {
    return this.enqueue(async () => {
      try {
        await this.replyQueue.append({
          event,
          failedAt: new Date().toISOString(),
          retryAttempts,
          lastError,
        });
        logger.warn('Reply event saved to disk recovery journal after forwarding failure', {
          messageId: event.messageId,
          from: event.from,
          attempts: retryAttempts,
        });
      } catch (err) {
        logger.error('CRITICAL: Failed to write reply event to recovery journal', {
          error: err instanceof Error ? err.message : String(err),
          messageId: event.messageId,
        });
      }
    });
  }

  async appendFailedStatus(
    statusEvent: WaStatusEvent,
    retryAttempts: number,
    lastError: string
  ): Promise<void> {
    return this.enqueue(async () => {
      try {
        await this.statusQueue.append({
          statusEvent,
          failedAt: new Date().toISOString(),
          retryAttempts,
          lastError,
        });
      } catch (err) {
        logger.error('Failed to write status event to recovery journal', {
          error: err instanceof Error ? err.message : String(err),
          wamid: statusEvent.wamid,
        });
      }
    });
  }

  async readPendingRecords(): Promise<JournalRecord[]> {
    return this.enqueue(() => this.replyQueue.readAll().catch(() => []));
  }

  async takeAllPendingRecords(): Promise<JournalRecord[]> {
    return this.enqueue(() => this.replyQueue.takeAll().catch(() => []));
  }

  async takeAllPendingStatuses(): Promise<StatusJournalRecord[]> {
    return this.enqueue(() => this.statusQueue.takeAll().catch(() => []));
  }

  async appendBatchRecords(records: JournalRecord[]): Promise<void> {
    if (records.length === 0) return;
    return this.enqueue(() =>
      this.replyQueue.appendBatch(records).catch(err => {
        logger.error('Failed to append recovery journal batch', {
          error: err instanceof Error ? err.message : String(err),
        });
      })
    );
  }

  async appendBatchStatuses(records: StatusJournalRecord[]): Promise<void> {
    if (records.length === 0) return;
    return this.enqueue(() =>
      this.statusQueue.appendBatch(records).catch(err => {
        logger.error('Failed to append status journal batch', {
          error: err instanceof Error ? err.message : String(err),
        });
      })
    );
  }

  async rewriteRecords(remaining: JournalRecord[]): Promise<void> {
    return this.enqueue(() =>
      this.replyQueue.rewrite(remaining).catch(err => {
        logger.error('Failed to rewrite recovery journal', {
          error: err instanceof Error ? err.message : String(err),
        });
      })
    );
  }

  getPendingCount(): number {
    return this.replyQueue.count;
  }

  getPendingStatusCount(): number {
    return this.statusQueue.count;
  }
}
