import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, type Job } from '../src/store.js';
import { manageEntry } from '../src/entry-lifecycle.js';
import { DiscoveryEntryHistory } from '../src/discovery-history.js';
import { excludedSource, noteDiscoveryDestination } from '../src/discovery.js';

function fixture(run: (store: Store) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'ssal-history-')),
    store = new Store(dir);
  try {
    run(store);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
function save(store: Store, title: string, url: string, source = url) {
  return store.record(
    {
      title,
      organizer: '합성 기관',
      entryUrl: url,
      prize: '합성 기념품',
      winners: 1,
      deadline: null,
      requirements: [],
      blockers: [],
      evidenceKind: 'text',
      evidenceQuote: '합성 행사',
      effortMinutes: 1,
    },
    source,
    'original',
    'fixture.png',
  ).event;
}
test('protected entries outlive the prompt window and tracking aliases, and restoring a drop takes effect immediately', () =>
  fixture((store) => {
    const e = save(
      store,
      '12월 행사',
      'https://www.instagram.com/organizer/p/ABC12/?igsh=share',
      'https://www.suto.co.kr/cpevent/81234',
    );
    manageEntry(store, e, 'dropped');
    for (let i = 0; i < 101; i++) save(store, '다른 행사 ' + i, 'https://example.org/event/' + i);
    const j = { kind: 'discover' } as Job;
    const past = {
      kind: 'discover',
      discovery: {
        redirects: [
          { requested: 'https://example.org/short/abc', resolved: e.entryUrl },
          { requested: 'https://example.org/short/changed', resolved: e.entryUrl },
          { requested: 'https://example.org/short/changed', resolved: 'https://example.org/other' },
          { requested: 'https://example.org/events?page=2', resolved: e.entryUrl },
        ],
      },
    } as Job;
    const h = new DiscoveryEntryHistory(store, j, [past]);
    const aliases = [
      'https://instagram.com/reels/ABC12/?img_index=2',
      'https://example.org/short/abc',
      'https://suto.co.kr/bbs/link.php?bo_table=cpevent&wr_id=81234&no=1',
    ];
    for (const url of aliases) assert.equal(excludedSource(j, url), true);
    assert.ok(
      h.candidateReason({ ...e, entryUrl: 'https://elsewhere.example/notice', title: '12월-행사' }),
    );
    for (const url of [
      'https://instagram.com/organizer/',
      'https://instagram.com/p/ABC13/',
      'https://example.org/short/changed',
      'https://example.org/events?page=2',
      'https://www.suto.co.kr/cpevent',
    ])
      assert.equal(excludedSource(j, url), false);
    noteDiscoveryDestination(j, 'https://example.org/short/new', aliases[1]!);
    assert.ok(h.urlReason('https://example.org/short/new'));
    manageEntry(store, e, 'active');
    h.refresh();
    assert.equal(h.urlReason(aliases[0]!), undefined);
    assert.equal(h.urlReason('https://example.org/short/new'), undefined);
  }));
test('started, unknown, completed and manual entries are excluded; their shared listing and different rounds remain available', () =>
  fixture((store) => {
    const listing = 'https://example.org/board/list.do?page=2';
    const base = 'https://docs.google.com/forms/d/e/FORM/viewform';
    const h = new DiscoveryEntryHistory(store, { kind: 'discover' } as Job, []);
    for (const state of ['in_progress', 'unknown', 'completed', 'manual']) {
      const e = save(store, '개별 행사 ' + state, base + '?entry.1=' + state, listing);
      if (state === 'manual') manageEntry(store, e, 'manual');
      else {
        store.claimSubmission(e.id, 'apply-' + state);
        store.markSubmission(e.id, state);
      }
      h.refresh();
      assert.ok(
        h.urlReason(base.replace('/forms/d/', '/forms/u/2/d/') + '?usp=sharing&entry.1=' + state),
      );
    }
    assert.equal(h.urlReason(base + '?entry.1=next'), undefined);
    assert.equal(h.urlReason(listing), undefined);
    assert.equal(
      h.candidateReason({ title: '다른 회차', organizer: '합성 기관', entryUrl: base }),
      undefined,
    );
  }));

test('a protected short URL also excludes its observed form, but a source used by multiple events stays readable', () =>
  fixture((store) => {
    const short = 'https://forms.gle/shortTest',
      resolved = 'https://docs.google.com/forms/d/e/ABC_DEF/viewform';
    const source = 'https://example.org/events/2026';
    manageEntry(store, save(store, '첫 행사', short, source), 'dropped');
    save(
      store,
      '다른 행사',
      'https://form.naver.com/response/another',
      source + '?utm_medium=list',
    );
    const past = {
      kind: 'discover',
      discovery: { redirects: [{ requested: short, resolved }] },
    } as Job;
    const h = new DiscoveryEntryHistory(store, { kind: 'discover' } as Job, [past]);
    assert.ok(h.urlReason(resolved + '?usp=sharing'));
    assert.equal(h.urlReason(source), undefined);
  }));

test('Microsoft respondent hosts share the form identity while distinct round parameters stay eligible', () =>
  fixture((store) => {
    const base = 'https://forms.office.com/Pages/ResponsePage.aspx?id=ABC_def';
    manageEntry(store, save(store, '1차 퀴즈', base + '&round=1'), 'dropped');
    const h = new DiscoveryEntryHistory(store, { kind: 'discover' } as Job, []);
    assert.ok(
      h.urlReason(
        base.replace('forms.office.com', 'forms.cloud.microsoft') + '&origin=QRCode&round=1',
      ),
    );
    assert.equal(h.urlReason(base + '&round=2'), undefined);
  }));
