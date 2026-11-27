import { statfs } from 'node:fs/promises';
import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG, AppConfig } from '../config/config';

export const STORAGE_WARN_PCT = 85;
export const STORAGE_REFUSE_PCT = 95;

export interface StorageStatus {
  path: string;
  used_pct: number;
  free_bytes: number;
  level: 'ok' | 'warning' | 'full';
}

type Probe = (path: string) => Promise<{ total: number; free: number }>;

const realProbe: Probe = async (path) => {
  const s = await statfs(path);
  return { total: s.blocks * s.bsize, free: s.bavail * s.bsize };
};

/**
 * SYN-051: watches free space where the branch server keeps its data. At 85% the
 * Sync Center warns; at 95% new writes are refused with a clear message instead of
 * failing halfway (OFF-013). Reads, sign-in and sync keep working.
 */
@Injectable()
export class StorageService {
  private probe: Probe = realProbe;
  private cached: { at: number; status: StorageStatus } | null = null;

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  /** Tests simulate a full disk here. */
  useProbe(p: Probe) {
    this.probe = p;
    this.cached = null;
  }

  async status(): Promise<StorageStatus | null> {
    if (this.config.deploymentMode !== 'node') return null;
    if (this.cached && Date.now() - this.cached.at < 10_000) return this.cached.status;
    const path = process.env.STORAGE_PATH ?? process.cwd();
    try {
      const { total, free } = await this.probe(path);
      const used = total > 0 ? Math.round(((total - free) / total) * 1000) / 10 : 0;
      const status: StorageStatus = {
        path, used_pct: used, free_bytes: free, level: used >= STORAGE_REFUSE_PCT ? 'full' : used >= STORAGE_WARN_PCT ? 'warning' : 'ok',
      };
      this.cached = { at: Date.now(), status };
      return status;
    } catch {
      return null; // cannot measure: do not block work on a monitoring failure
    }
  }
}
