import fs from 'node:fs';
import path from 'node:path';
import type { CbReplyEvent } from './types.ts';
import { logger } from './logger.ts';

export interface JournalRecord {
  event: CbReplyEvent;
  failedAt: string;
  retryAttempts: number;
  lastError: string;
}

export class RecoveryJournal {
  private journalDir: string;
  private journalFilePath: string;

  constructor(journalDir = './data/journal') {
    this.journalDir = journalDir;
    this.journalFilePath = path.join(journalDir, 'failed-replies.jsonl');
    this.ensureDirectory();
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

  async appendFailedEvent(
    event: CbReplyEvent,
    retryAttempts: number,
    lastError: string
  ): Promise<void> {
    try {
      this.ensureDirectory();
      const record: JournalRecord = {
        event,
        failedAt: new Date().toISOString(),
        retryAttempts,
        lastError,
      };
      await fs.promises.appendFile(this.journalFilePath, JSON.stringify(record) + '\n', 'utf8');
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
  }

  async readPendingRecords(): Promise<JournalRecord[]> {
    try {
      if (!fs.existsSync(this.journalFilePath)) {
        return [];
      }
      const content = await fs.promises.readFile(this.journalFilePath, 'utf8');
      const lines = content.split('\n').filter(l => l.trim().length > 0);
      const records: JournalRecord[] = [];
      for (const line of lines) {
        try {
          records.push(JSON.parse(line) as JournalRecord);
        } catch {
          // Skip corrupt line
        }
      }
      return records;
    } catch (err) {
      logger.error('Failed to read recovery journal records', {
        error: err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  }

  async rewriteRecords(remaining: JournalRecord[]): Promise<void> {
    try {
      this.ensureDirectory();
      if (remaining.length === 0) {
        if (fs.existsSync(this.journalFilePath)) {
          await fs.promises.unlink(this.journalFilePath);
        }
        return;
      }
      const data = remaining.map(r => JSON.stringify(r)).join('\n') + '\n';
      const tempPath = `${this.journalFilePath}.tmp`;
      await fs.promises.writeFile(tempPath, data, 'utf8');
      await fs.promises.rename(tempPath, this.journalFilePath);
    } catch (err) {
      logger.error('Failed to rewrite recovery journal', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  getPendingCount(): number {
    try {
      if (!fs.existsSync(this.journalFilePath)) return 0;
      const content = fs.readFileSync(this.journalFilePath, 'utf8');
      return content.split('\n').filter(l => l.trim().length > 0).length;
    } catch {
      return 0;
    }
  }
}
