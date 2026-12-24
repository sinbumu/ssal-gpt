import { createHash } from 'node:crypto';
import type { Job, Store } from './store.js';

const digest = (data: unknown) =>
  createHash('sha256')
    .update(JSON.stringify(data) ?? 'undefined')
    .digest('base64url');

export function dashboardPage(jobs: Job[], requested: number) {
  const history = jobs.filter(
    (j) => j.archivedAt || j.status === 'completed' || j.status === 'stopped',
  );
  const size = 20,
    pages = Math.max(1, Math.ceil(history.length / size));
  const page = Math.max(0, Math.min(requested, pages - 1));
  const hidden = new Set(history);
  for (const j of history.slice(page * size, (page + 1) * size)) hidden.delete(j);
  return {
    jobs: jobs.filter((j) => !hidden.has(j)),
    historyPage: { page, pages, total: history.length, size },
  };
}

// This is a view validator only. Never use it for approvals, limits or scheduling.
// Keep hashes rather than retaining snapshots with private form drafts.
export class DashboardVersions {
  private previous?: { version: string; hashes: Map<string, string> };
  version(store: Store, volatile: unknown) {
    return digest([
      store.db.prepare('SELECT total_changes() AS n').get(),
      store.db.prepare('PRAGMA data_version').get(),
      Math.floor(Date.now() / 30000),
      volatile,
    ]);
  }
  changes(version: string, base: string | undefined, snapshot: Record<string, unknown>) {
    const hashes = new Map(Object.entries(snapshot).map(([k, v]) => [k, digest(v)]));
    const prior = this.previous;
    this.previous = { version, hashes };
    if (!prior || prior.version !== base) return { full: true, value: snapshot };
    const value: Record<string, unknown> = {};
    for (const [k, h] of hashes) if (prior.hashes.get(k) !== h) value[k] = snapshot[k] ?? null;
    return { full: false, value };
  }
}
