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

export interface JobPersistenceAdapter {
  upsertJob(job: BackgroundJobRecord): Promise<void>;
  getJob?(id: string): Promise<BackgroundJobRecord | null>;
  listJobs?(): Promise<BackgroundJobRecord[]>;
}

export class JobManager {
  private jobs = new Map<string, BackgroundJobRecord>();
  private maxEntries: number;
  private persistence: JobPersistenceAdapter | null = null;

  constructor(maxEntries = 100) {
    this.maxEntries = maxEntries;
  }

  public attachPersistence(adapter: JobPersistenceAdapter): void {
    this.persistence = adapter;
  }

  private persistAsync(record: BackgroundJobRecord): void {
    if (!this.persistence) return;
    this.persistence.upsertJob({ ...record }).catch(() => undefined);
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
    this.persistAsync(record);

    const ctx: JobContext = {
      updateProgress: progress => {
        record.progress = { ...record.progress, ...progress };
        record.updatedAt = new Date().toISOString();
        this.persistAsync(record);
      },
    };

    Promise.resolve()
      .then(() => runner(ctx))
      .then(result => {
        record.status = 'completed';
        record.result = result;
        record.updatedAt = new Date().toISOString();
        record.finishedAt = record.updatedAt;
        this.persistAsync(record);
      })
      .catch(err => {
        const msg = err instanceof Error ? err.message : String(err);
        record.status = 'failed';
        record.error = msg;
        record.updatedAt = new Date().toISOString();
        record.finishedAt = record.updatedAt;
        this.persistAsync(record);
        logger.error('Background job failed', { jobId: id, type, error: msg });
      });

    return { ...record };
  }

  public getJob(id: string): BackgroundJobRecord | null {
    const job = this.jobs.get(id);
    return job ? { ...job } : null;
  }

  public async getJobAsync(id: string): Promise<BackgroundJobRecord | null> {
    const mem = this.getJob(id);
    if (mem) return mem;
    if (this.persistence?.getJob) {
      return this.persistence.getJob(id).catch(() => null);
    }
    return null;
  }

  public listJobs(): BackgroundJobRecord[] {
    return Array.from(this.jobs.values())
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
      .slice(0, 30);
  }

  public async listJobsAsync(): Promise<BackgroundJobRecord[]> {
    if (this.persistence?.listJobs) {
      const dbJobs = await this.persistence.listJobs().catch(() => []);
      if (dbJobs.length > 0) return dbJobs;
    }
    return this.listJobs();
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
