import crypto from 'node:crypto';
import { logger } from './logger.ts';

export type JobStatus = 'queued' | 'running' | 'completed' | 'failed';

export interface BackgroundJobRecord {
  id: string;
  type: 'dispatch' | 'export' | 'upload';
  status: JobStatus;
  progress: Record<string, unknown>;
  result?: unknown;
  error?: string;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
}

export interface JobContext {
  updateProgress(progress: Record<string, unknown>): void;
}

export class JobManager {
  private jobs = new Map<string, BackgroundJobRecord>();
  private maxEntries: number;

  constructor(maxEntries = 100) {
    this.maxEntries = maxEntries;
  }

  public startJob(
    type: BackgroundJobRecord['type'],
    initialProgress: Record<string, unknown>,
    runner: (ctx: JobContext) => Promise<unknown>
  ): BackgroundJobRecord {
    const id = `job_${type}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const now = new Date().toISOString();
    const record: BackgroundJobRecord = {
      id,
      type,
      status: 'running',
      progress: initialProgress,
      createdAt: now,
      updatedAt: now,
    };

    this.jobs.set(id, record);
    this.pruneOld();

    const ctx: JobContext = {
      updateProgress: progress => {
        record.progress = { ...record.progress, ...progress };
        record.updatedAt = new Date().toISOString();
      },
    };

    Promise.resolve()
      .then(() => runner(ctx))
      .then(result => {
        record.status = 'completed';
        record.result = result;
        record.updatedAt = new Date().toISOString();
        record.finishedAt = record.updatedAt;
      })
      .catch(err => {
        const msg = err instanceof Error ? err.message : String(err);
        record.status = 'failed';
        record.error = msg;
        record.updatedAt = new Date().toISOString();
        record.finishedAt = record.updatedAt;
        logger.error('Background job failed', { jobId: id, type, error: msg });
      });

    return { ...record };
  }

  public getJob(id: string): BackgroundJobRecord | null {
    const job = this.jobs.get(id);
    return job ? { ...job } : null;
  }

  public listJobs(): BackgroundJobRecord[] {
    return Array.from(this.jobs.values())
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
      .slice(0, 30);
  }

  private pruneOld(): void {
    if (this.jobs.size <= this.maxEntries) return;
    const keys = Array.from(this.jobs.keys());
    const removeCount = this.jobs.size - this.maxEntries;
    for (let i = 0; i < removeCount; i++) {
      const k = keys[i];
      if (k) this.jobs.delete(k);
    }
  }
}
