import { canonicalUrl, campaignKeyFor, type Store, type Job } from './store.js';
import { microsoftFormId } from './microsoft-forms.js';

// Navigation wrappers and tracking parameters are not new source material.
export function discoveryPageKey(raw: string) {
  const u = new URL(raw);
  // The visible event's participation link carries the same detail ID. Only
  // this exact directory route is an alias; lists, other links and IDs are not.
  if (
    /^(www\.)?suto\.co\.kr$/.test(u.hostname) &&
    u.pathname === '/bbs/link.php' &&
    u.searchParams.get('bo_table') === 'cpevent' &&
    /^\d+$/.test(u.searchParams.get('wr_id') || '') &&
    u.searchParams.get('no') === '1' &&
    ['bo_table', 'wr_id', 'no'].every((k) => u.searchParams.getAll(k).length === 1) &&
    [...u.searchParams.keys()].every(
      (k) => ['bo_table', 'wr_id', 'no'].includes(k) || /^utm_/.test(k),
    )
  )
    return `https://www.suto.co.kr/cpevent/${u.searchParams.get('wr_id')}`;
  if (/^(www\.)?suto\.co\.kr$/.test(u.hostname)) u.hostname = 'www.suto.co.kr';
  if (u.hostname === 'm.blog.naver.com') u.hostname = 'blog.naver.com';
  if (u.hostname === 'blog.naver.com' && u.pathname === '/PostView.naver') {
    const blog = u.searchParams.get('blogId'),
      post = u.searchParams.get('logNo');
    if (blog && post)
      return `https://blog.naver.com/${encodeURIComponent(blog)}/${encodeURIComponent(post)}`;
  }
  // Carousel position changes the view, not which Instagram event was rejected.
  if (
    /^(www\.)?instagram\.com$/.test(u.hostname) &&
    /^\/(?:[\w.]+\/)?(?:p|reels?)\/[\w-]+\/?$/.test(u.pathname)
  ) {
    u.pathname = u.pathname.replace('/reels/', '/reel/');
    u.searchParams.delete('img_index');
  }
  if (/\/(sorry|challenge|checkpoint)(\/|$)/.test(u.pathname)) u.search = '';
  for (const key of [...u.searchParams.keys()])
    if (/^__cf_|^dtm_|^(?:csrfToken|csrf_token|_csrf)$/i.test(key)) u.searchParams.delete(key);
  const key = canonicalUrl(u.toString());
  return /^#(?:!|\/)/.test(u.hash) ? key + u.hash : key;
}
// Use identifiers for individual posts/forms. Keep arbitrary query values, including round IDs.
function eventUrlKey(raw: string): string | undefined {
  if (!/^https?:\/\//i.test(raw) || !URL.canParse(raw)) return;
  const original = new URL(raw);
  if (original.username || original.password) return;
  const u = new URL(discoveryPageKey(raw));
  if (u.hostname === 'www.instagram.com') {
    const post = u.pathname.match(/^\/(?:[\w.]+\/)?(?:p|reel)\/([\w-]+)\/?$/);
    return post ? 'instagram-post:' + post[1] : undefined;
  }
  if (u.hostname === 'blog.naver.com' && /^\/[\w.-]+\/\d+\/?$/.test(u.pathname))
    return u.origin + u.pathname.replace(/\/$/, '');
  if (u.hostname === 'form.naver.com' && /^\/response\/[\w-]+\/?$/.test(u.pathname))
    u.pathname = u.pathname.replace(/\/$/, '');
  const ms = microsoftFormId(raw);
  if (ms) {
    for (const name of ['id', 'origin', 'lang', 'embed']) u.searchParams.delete(name);
    return 'ms-form:' + ms + u.search + u.hash;
  }
  if (
    u.hostname === 'docs.google.com' &&
    /^\/forms\/(?:u\/\d+\/)?d\/(?:e\/)?[\w-]+\/viewform\/?$/.test(u.pathname)
  ) {
    u.pathname = u.pathname.replace(/\/u\/\d+\//, '/').replace(/\/$/, '');
    u.searchParams.delete('usp');
    u.searchParams.delete('embedded');
  }
  // Common directories, profiles and sign-in screens can lead to many unrelated events.
  const itemParameter = [...u.searchParams.keys()].some((k) =>
    /^(?:id|eventId|articleNo|nttId|wr_id|seq|surveyId)$/i.test(k),
  );
  if (
    ['search.naver.com', 'accounts.google.com', 'nid.naver.com'].includes(u.hostname) ||
    (u.hostname === 'blog.naver.com' && !/^\/[\w.-]+\/\d+\/?$/.test(u.pathname)) ||
    /\/(?:search|login|signin|checkpoint|challenge|list|index)(?:\.[\w]+)?\/?$/i.test(u.pathname) ||
    (/^\/(?:cpevent|events?|notices?|board|bbs)?\/?$/i.test(u.pathname) &&
      !itemParameter &&
      !u.hash)
  )
    return;
  return u.href;
}

// A source page can be a whole directory. Only use it as a second identity when it names one item.
function individualPage(key: string) {
  if (key.startsWith('instagram-post:') || key.startsWith('ms-form:')) return true;
  const u = new URL(key);
  return (
    (u.hostname === 'docs.google.com' &&
      /^\/forms\/d\/(?:e\/)?[\w-]+\/viewform$/.test(u.pathname)) ||
    (u.hostname === 'form.naver.com' && /^\/response\/[\w-]+\/?$/.test(u.pathname)) ||
    (['forms.gle', 'naver.me'].includes(u.hostname) && /^\/[\w-]+\/?$/.test(u.pathname)) ||
    (/^(?:m\.)?blog\.naver\.com$/.test(u.hostname) && /^\/[\w.-]+\/\d+\/?$/.test(u.pathname)) ||
    /\/(?:cpevent|events?|notices?)\/(?:\d+|[\w-]*\d[\w-]*)\/?$/i.test(u.pathname) ||
    [...u.searchParams].some(
      ([key, id]) => /^(?:wr_id|articleNo|nttId|eventId|boardSeq)$/i.test(key) && /^\d+$/.test(id),
    )
  );
}

const histories = new WeakMap<Job, DiscoveryEntryHistory>();
export const discoveryHistory = (job: Job) => histories.get(job);

// Runtime lookup is rebuilt from persisted event state on resume. Do not serialize the full list
// into every job or include it in every model prompt.
export class DiscoveryEntryHistory {
  private urls = new Map<string, string>();
  private campaigns = new Map<string, string>();
  private destinations = new Map<string, string | null>();
  private sharedSources = new Set<string>();
  constructor(
    private store: Store,
    private job: Job,
    pastJobs: Job[],
  ) {
    for (const past of pastJobs) {
      if (past.kind === 'discover')
        for (const r of past.discovery?.redirects || [])
          this.observeRedirect(r.requested, r.resolved);
    }
    histories.set(job, this);
    this.refresh();
  }
  observeRedirect(requested: string, resolved: string) {
    const from = eventUrlKey(requested),
      to = eventUrlKey(resolved) || null;
    if (!from || from === to) return;
    const prior = this.destinations.get(from);
    this.destinations.set(from, prior === undefined || prior === to ? to : null);
  }
  refresh() {
    const rows = this.store.db
      .prepare(
        `
      SELECT e.id,e.campaign_key,json_extract(e.data,'$.entryUrl') entry,
             json_extract(e.data,'$.sourceUrl') source,json_extract(e.data,'$.management.mode') mode,
             s.state, (json_extract(e.data,'$.management.manualAt') IS NOT NULL
                       AND json_extract(e.data,'$.management.manualNotEnteredAt') IS NULL) manualUnconfirmed
      FROM events e LEFT JOIN submissions s ON s.event_id=e.id
    `,
      )
      .all();
    this.sharedSources.clear();
    const seen = new Set<string>();
    for (const row of rows) {
      const key = eventUrlKey(String(row.source));
      if (!key) continue;
      if (seen.has(key)) this.sharedSources.add(key);
      seen.add(key);
    }
    this.urls.clear();
    this.campaigns.clear();
    for (const row of rows) {
      if (!row.state && row.mode !== 'dropped' && row.mode !== 'manual' && !row.manualUnconfirmed)
        continue;
      if (row.id === this.job.retryEventId && this.store.retryOwns(String(row.id), this.job))
        continue;
      let reason = '이미 응모를 시작한 행사';
      if (row.mode === 'dropped') reason = '사용자가 드랍한 행사';
      else if (row.state === 'completed') reason = '이미 응모 완료한 행사';
      else if (row.state === 'unknown') reason = '제출 결과 미확인인 행사';
      else if (!row.state) reason = '수동 진행으로 관리한 행사';
      this.campaigns.set(String(row.campaign_key), reason);
      const entry = eventUrlKey(String(row.entry)),
        source = eventUrlKey(String(row.source));
      if (entry && !this.sharedSources.has(entry)) this.urls.set(entry, reason);
      if (source && !this.sharedSources.has(source) && individualPage(source))
        this.urls.set(source, reason);
    }
    // A saved short link may itself be the original entry URL. Extend it forward only
    // to a recognized individual event, never to a shared landing page or login wall.
    for (const [key, reason] of this.urls) {
      const to = this.destinations.get(key);
      if (to && individualPage(to) && !this.sharedSources.has(to) && !this.urls.has(to))
        this.urls.set(to, reason);
    }
  }
  urlReason(raw: string): string | undefined {
    let key = eventUrlKey(raw);
    const visited = new Set<string>();
    while (key && !this.sharedSources.has(key) && !visited.has(key)) {
      const reason = this.urls.get(key);
      if (reason) return reason;
      visited.add(key);
      key = this.destinations.get(key) || undefined;
    }
  }
  candidateReason(candidate: { entryUrl: string; organizer: string; title: string }) {
    return (
      this.urlReason(candidate.entryUrl) ||
      this.campaigns.get(campaignKeyFor(candidate.organizer, candidate.title))
    );
  }
}
