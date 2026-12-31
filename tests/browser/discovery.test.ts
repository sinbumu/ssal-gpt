import { selectionKey } from '../../src/selection.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createApp } from '../../src/server.js';
import { Runner } from '../../src/runner.js';
import { manageEntry } from '../../src/entry-lifecycle.js';
import type { ModelClient, Step } from '../../src/model.js';
import type { Job } from '../../src/store.js';
import { searchUrl } from '../../src/evidence.js';
import {
  discoveryState,
  noteDiscoveryDestination,
  rejectSource,
  excludedSource,
} from '../../src/discovery.js';

function job(startUrl: string): Job {
  return {
    id: randomUUID(),
    kind: 'discover',
    goal: '무료 인스타 이벤트',
    provider: { kind: 'api', model: 'synthetic' },
    startUrl,
    status: 'queued',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    candidateLimit: 1,
    maxSteps: 10,
    steps: 0,
    inputTokens: 0,
    outputTokens: 0,
    note: '',
    uncertain: false,
    allowedOrigins: [new URL(startUrl).origin],
    approvedTexts: [],
    history: [],
    searchEngine: 'naver',
  };
}
function model(fn: (ctx: any) => Partial<Step>): ModelClient {
  return {
    async decide(_p, _i, ctx: any, image) {
      assert.ok(image.length > 1000);
      assert.equal(ctx.searchEngineOverride, undefined);
      return {
        step: { observationId: ctx.observation.id, reason: '합성 탐색 검증', ...fn(ctx) } as Step,
        inputTokens: 0,
        outputTokens: 0,
      };
    },
  };
}
async function fixture(
  run: (app: Awaited<ReturnType<typeof createApp>>, visits: string[]) => Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), 'ssal-discovery-'));
  const app = await createApp({ dir, port: 0, headless: true });
  const visits: string[] = [];
  try {
    await app.browser.open();
    await app.browser.page!.context().route('**/*', async (r) => {
      // Let the production read-only guard reject writes, including navigation
      // attempted by a page script. Synthetic GET fixtures must not mask it.
      if (!['GET', 'HEAD', 'OPTIONS'].includes(r.request().method())) return r.fallback();
      if (r.request().resourceType() !== 'document') return r.abort();
      const url = r.request().url();
      visits.push(url);
      assert.equal(r.request().method(), 'GET', 'discovery never writes');
      const content = url.includes('/event')
        ? '<h1>가상 이벤트</h1><p>무료 댓글 이벤트, 마감 2099년 12월 1일, 가상 경품 10명.</p>'
        : `<h1>이벤트 목록</h1><a href="${app.origin}/demo/event">새 인스타 이벤트</a>`;
      await r.fulfill({ contentType: 'text/html; charset=utf-8', body: content });
    });
    await run(app, visits);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
test('default Naver does not override an explicit model choice of Google', async () =>
  fixture(async (app, visits) => {
    const j = job(searchUrl('첫 검색'));
    let calls = 0;
    const runner = new Runner(
      app.store,
      app.browser,
      model(() =>
        ++calls === 1
          ? { action: 'search', text: '다른 검색', searchEngine: 'google' }
          : { action: 'done' },
      ),
      app.origin,
    );
    app.store.saveJob(j);
    runner.start(j.id);
    await runner.finished();
    assert.equal(visits[1], searchUrl('다른 검색', 'google'));
    assert.equal(app.store.job(j.id)!.searchEngine, 'google');
  }));

test('directory row context observes the primary link only and masks private echoes without reading response rows', async () =>
  fixture(async (app) => {
    await app.browser.context!.route('**/demo/rows', (r) =>
      r.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: `<table><tr><td>설문/투표</td><td><a href="/demo/survey">기관 의견</a></td><td>private-recipient <a href="/demo/gift">커피 경품</a></td></tr>
      <tr><td><a href="/demo/response">응답 링크</a></td><td><input value="never-read"></td></tr>
      <tr><td><a href="/demo/private">개인 링크</a></td><td data-private>never-read</td></tr></table>`,
      }),
    );
    await app.browser.navigate(app.origin + '/demo/rows');
    const o = await app.browser.observe(false, ['private-recipient']);
    assert.match(o.elements.find((e) => e.label === '기관 의견')!.context!, /설문\/투표/);
    assert.ok(!JSON.stringify(o.elements).includes('private-recipient'));
    for (const label of ['커피 경품', '응답 링크', '개인 링크'])
      assert.equal(o.elements.find((e) => e.label === label)!.context, undefined);
  }));

test('rejecting the observed original prevents reopening its directory detail and selects a fresh multi-page form', async () =>
  fixture(async (app, visits) => {
    const list = app.origin + '/demo/catalog';
    const detail = 'https://www.suto.co.kr/cpevent/42';
    const link = 'https://www.suto.co.kr/bbs/link.php?bo_table=cpevent&wr_id=42&no=1';
    const original = 'https://example.org/event/social';
    const form = 'https://form.naver.com/response/new_fixture';
    await app.browser.context!.route('**/*', async (r) => {
      if (r.request().method() !== 'GET') return r.fallback();
      const url = r.request().url();
      if (![list, detail, link, original, form].includes(url)) return r.fallback();
      visits.push(url);
      if (url === link)
        return r.fulfill({
          contentType: 'text/html',
          body: `<script>location.replace(${JSON.stringify(original)})</script>`,
        });
      const body =
        url === list
          ? `<h1>행사 목록</h1><a href="${detail}">퀴즈 이벤트</a><a href="${form}">설문 참여</a>`
          : url === detail
            ? `<h1>퀴즈 이벤트 안내</h1><a href="${link}">응모하기</a>`
            : url === original
              ? '<h1>공식 행사 원문</h1><p>댓글로만 참여합니다.</p>'
              : '<h1>무료 설문 이벤트</h1><p>1/2 · 누구나 참여, 마감 2099년 12월 1일, 커피 10명</p><label>이름<input required></label><button type="button" id="nsv_page_control_next">다음</button>';
      await r.fulfill({ contentType: 'text/html; charset=utf-8', body });
    });
    const j = job(list);
    j.goal = '새 다중페이지 네이버폼 이벤트';
    let calls = 0;
    const runner = new Runner(
      app.store,
      app.browser,
      model((ctx) => {
        calls++;
        assert.equal(ctx.discovery.formSearch.preferred, 'naver');
        if (calls === 1) return { action: 'navigate', url: detail };
        if (calls === 2) return { action: 'navigate', url: link };
        if (calls === 3) {
          assert.equal(ctx.observation.url, original);
          assert.ok(ctx.observation.text.includes('댓글로만 참여합니다.'));
          return {
            action: 'skip_source',
            skipCategory: 'requirements',
            reason: '댓글형 행사여서 폼 조건과 다릅니다.',
            url: list,
          };
        }
        if (calls === 4) return { action: 'navigate', url: detail }; // stale model choice must be intercepted
        assert.equal(ctx.observation.url, form);
        assert.ok(ctx.observation.text.includes('1/2'));
        return {
          action: 'record_event',
          candidate: {
            title: '가상 다중페이지 폼',
            organizer: '가상 기관',
            entryUrl: form,
            deadline: null,
            deadlineDate: '2099-12-01',
            prize: '커피',
            winners: 10,
            requirements: ['설문'],
            blockers: [],
            evidenceQuote: '무료 설문 이벤트',
            evidenceKind: 'text',
            effortMinutes: 3,
          },
        };
      }),
      app.origin,
    );
    app.store.saveJob(j);
    runner.start(j.id);
    await runner.finished();
    const result = app.store.job(j.id)!;
    assert.equal(result.status, 'completed', result.note);
    assert.equal(calls, 5);
    assert.equal(result.maxSteps, 10);
    assert.deepEqual(visits, [list, detail, link, original, list, form]);
    assert.ok(excludedSource(result, detail));
    assert.equal(excludedSource(result, list), false);
    assert.ok(result.history.some((h) => h.action === 'discovery_repeat_prevented'));
    assert.equal(app.store.events()[0]!.entryUrl, form);
    assert.equal(result.uncertain, false);
  }));

test('candidate evidence remains bound to its screenshot despite decorative DOM changes, never another URL', async () => {
  for (const changeUrl of [false, true])
    await fixture(async (app) => {
      const j = job(`${app.origin}/demo/event`);
      j.maxSteps = 1;
      const runner = new Runner(
        app.store,
        app.browser,
        {
          async decide(_p, _i, c: any) {
            if (changeUrl) await app.browser.navigate(`${app.origin}/demo/other`);
            else
              await app.browser.page!.evaluate(() =>
                document.body.append(document.createElement('span')),
              );
            return {
              step: {
                action: 'record_event',
                observationId: c.observation.id,
                reason: '관찰한 원문 보관',
                candidate: {
                  title: '가상 이벤트',
                  organizer: '가상 주최',
                  entryUrl: c.observation.url,
                  deadline: null,
                  deadlineDate: '2099-12-01',
                  prize: '가상 경품',
                  winners: 10,
                  requirements: ['댓글'],
                  blockers: [],
                  evidenceQuote: '무료 댓글 이벤트',
                  evidenceKind: 'text',
                  effortMinutes: 2,
                },
              },
              inputTokens: 1,
              outputTokens: 1,
            };
          },
        },
        app.origin,
      );
      app.store.saveJob(j);
      runner.start(j.id);
      await runner.finished();
      assert.equal(app.store.events().length, changeUrl ? 0 : 1);
      assert.equal(app.store.job(j.id)!.status, changeUrl ? 'paused' : 'completed');
      assert.ok(app.store.job(j.id)!.readTraces?.length);
    });
});
test('automatic discovery counts preparable candidates, preserves unready leads and never extends its budget', async () => {
  for (const mode of ['automatic', 'collect', 'capped'])
    await fixture(async (app, visits) => {
      const first = 'https://form.naver.com/response/unready';
      const next = 'https://form.naver.com/response/ready';
      await app.browser.page!.context().route('https://form.naver.com/**', async (r) => {
        visits.push(r.request().url());
        assert.equal(r.request().method(), 'GET');
        await r.fulfill({
          contentType: 'text/html; charset=utf-8',
          body: `<h1>무료 설문 이벤트</h1><p>국내 한정. 마감 2099년 12월 1일, 커피 10명.</p><a href="${next}">다른 이벤트</a>`,
        });
      });
      const j = job(first);
      if (mode !== 'collect') j.prepareOne = { revision: 'fixture', expires: Date.now() + 10000 };
      j.maxSteps = mode === 'capped' ? 1 : 3;
      let calls = 0;
      const runner = new Runner(
        app.store,
        app.browser,
        model((ctx) => {
          calls++;
          if (calls === 2) {
            assert.equal(ctx.history.at(-1).action, 'candidate_unready');
            assert.match(ctx.history.at(-1).reason, /저장하지 않은 자격/);
            return { action: 'navigate', url: next };
          }
          return {
            action: 'record_event',
            candidate: {
              title: calls === 1 ? '자격 미확인 후보' : '준비 가능한 후보',
              organizer: '가상 주최',
              entryUrl: ctx.observation.url,
              deadline: null,
              deadlineDate: '2099-12-01',
              prize: '커피',
              winners: 10,
              requirements: ['설문'],
              blockers: [],
              evidenceQuote: '무료 설문 이벤트',
              evidenceKind: 'text',
              effortMinutes: 2,
              ...(calls === 1
                ? {
                    eligibility: [
                      { key: 'region', acceptedValues: ['대한민국'], quote: '국내 한정.' },
                    ],
                  }
                : {}),
            },
          };
        }),
        app.origin,
      );
      app.store.saveJob(j);
      runner.start(j.id);
      await runner.finished();
      const result = app.store.job(j.id)!;
      assert.equal(result.maxSteps, mode === 'capped' ? 1 : 3);
      assert.equal(result.steps, mode === 'automatic' ? 3 : 1);
      assert.equal(result.status, mode === 'capped' ? 'paused' : 'completed');
      assert.equal(app.store.events().length, mode === 'automatic' ? 2 : 1);
      assert.equal(app.store.jobs().filter((j) => j.kind === 'apply').length, 0);
      assert.equal(
        app.store.events().find((e) => e.title === '자격 미확인 후보')!.eligibility![0]!.key,
        'region',
      );
      assert.equal(result.approval, undefined);
      assert.equal(result.uncertain, false);
    });
});

test('a prior rejected carousel redirect is skipped and an observed next page is read without manual recovery', async () =>
  fixture(async (app, visits) => {
    const source = 'https://example.org/catalog',
      next = source + '?page=2';
    const post = 'https://www.instagram.com/p/old/?img_index=2';
    const wrapper = 'https://example.org/link?id=old';
    await app.browser.page!.context().route('https://example.org/**', async (r) => {
      assert.equal(r.request().method(), 'GET');
      visits.push(r.request().url());
      await r.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: `<h1>이벤트 목록</h1><a href="${wrapper}">이벤트 원문</a><a href="${next}">2</a>`,
      });
    });
    const prior = job(source);
    prior.selectionKey = selectionKey(app.store);
    prior.status = 'completed';
    prior.prepareOne = { revision: 'same', expires: Date.now() + 10000 };
    rejectSource(prior, post, '친구 태그 필수');
    noteDiscoveryDestination(prior, wrapper, post);
    prior.history = [{ action: 'skip_source', url: post, reason: '친구 태그 필수' }];
    app.store.saveJob(prior);
    const j = job(source);
    j.prepareOne = { ...prior.prepareOne };
    j.maxSteps = 3;
    discoveryState(j).blockedEngines = ['google', 'naver'];
    const runner = new Runner(
      app.store,
      app.browser,
      model((ctx) =>
        ctx.observation.url === source ? { action: 'navigate', url: wrapper } : { action: 'done' },
      ),
      app.origin,
    );
    app.store.saveJob(j);
    runner.start(j.id);
    await runner.finished();
    const result = app.store.job(j.id)!;
    assert.deepEqual(visits, [source, next]);
    assert.equal(result.status, 'completed');
    assert.equal(result.steps, 2);
    assert.equal(result.maxSteps, 3);
    assert.equal(result.discovery?.reusedRejections?.length, 1);
    assert.equal(result.discovery?.switches, 1);
    assert.equal(result.approval, undefined);
    assert.equal(app.store.events().length, 0);
    assert.equal(result.uncertain, false);
  }));

test('repeated search switches engine then follows observed frontier and records a new candidate without intervention', async () =>
  fixture(async (app, visits) => {
    const query = '인스타 이벤트 좋아요 댓글 팔로우';
    const j = job(searchUrl(query));
    const runner = new Runner(
      app.store,
      app.browser,
      model((ctx) => {
        if (ctx.observation.url === `${app.origin}/demo/event`)
          return {
            action: 'record_event',
            candidate: {
              title: '가상 이벤트',
              organizer: '가상 주최',
              entryUrl: ctx.observation.url,
              deadline: null,
              deadlineDate: '2099-12-01',
              prize: '가상 경품',
              winners: 10,
              requirements: ['댓글'],
              blockers: [],
              evidenceQuote: '무료 댓글 이벤트',
              evidenceKind: 'text',
              effortMinutes: 2,
            },
          };
        return { action: 'search', text: query, searchEngine: 'naver' };
      }),
      app.origin,
    );
    app.store.saveJob(j);
    runner.start(j.id);
    await runner.finished();
    const result = app.store.job(j.id)!;
    assert.equal(result.status, 'completed', result.note);
    assert.equal(result.steps, 3);
    assert.equal(result.maxSteps, 10);
    assert.deepEqual(visits, [
      searchUrl(query),
      searchUrl(query, 'google'),
      `${app.origin}/demo/event`,
    ]);
    assert.equal(result.discovery!.switches, 2);
    assert.equal(app.store.events().length, 1);
    assert.equal(result.history.filter((h) => h.action === 'discovery_repeat_prevented').length, 2);
  }));
test('search challenge is left untouched and switches engine without showing challenge content to the model', async () =>
  fixture(async (app, visits) => {
    const j = job('https://www.google.com/sorry/index');
    j.searchEngine = 'google';
    const runner = new Runner(
      app.store,
      app.browser,
      model((ctx) => {
        assert.ok(ctx.observation.url.startsWith('https://search.naver.com/'));
        assert.deepEqual(ctx.discovery.blockedEngines, ['google']);
        return { action: 'done' };
      }),
      app.origin,
    );
    app.store.saveJob(j);
    runner.start(j.id);
    await runner.finished();
    assert.equal(app.store.job(j.id)!.status, 'completed');
    assert.equal(visits.length, 2);
    assert.equal(app.store.job(j.id)!.discovery!.rejected.length, 1);
    assert.deepEqual(app.store.settings('connectionNeeds', []), []);
    assert.deepEqual(app.store.settings('siteConnections', []), []);
  }));
test('exhausted persisted source budget pauses without approval, submission or extending maxSteps', async () =>
  fixture(async (app, visits) => {
    const j = job(searchUrl('무료 이벤트'));
    j.discovery = {
      searches: [{ engine: 'naver', query: '무료 이벤트', step: 0 }],
      visited: [],
      frontier: [],
      rejected: [],
      blockedEngines: [],
      lastProgressStep: 0,
      switches: 6,
    };
    const runner = new Runner(
      app.store,
      app.browser,
      model(() => ({ action: 'search', text: '무료 이벤트' })),
      app.origin,
    );
    app.store.saveJob(j);
    runner.start(j.id);
    await runner.finished();
    const result = app.store.job(j.id)!;
    assert.equal(result.status, 'paused');
    assert.equal(result.maxSteps, 10);
    assert.equal(result.approval, undefined);
    assert.equal(result.uncertain, false);
    assert.equal(visits.length, 1);
  }));

test('source exclusion keeps the reason and moves only to a rendered new link', async () =>
  fixture(async (app, visits) => {
    const j = job(`${app.origin}/demo/expired`);
    const runner = new Runner(
      app.store,
      app.browser,
      model((ctx) => {
        if (ctx.observation.url.endsWith('/expired'))
          return { action: 'skip_source', reason: '마감이 지난 가상 이벤트' };
        assert.equal(ctx.discovery.rejectedSources[0].reason, '마감이 지난 가상 이벤트');
        return { action: 'done' };
      }),
      app.origin,
    );
    app.store.saveJob(j);
    runner.start(j.id);
    await runner.finished();
    const result = app.store.job(j.id)!;
    assert.deepEqual(visits, [`${app.origin}/demo/expired`, `${app.origin}/demo/event`]);
    assert.equal(result.status, 'completed');
    assert.equal(result.discovery!.switches, 1);
    assert.deepEqual(result.skippedUrls, [j.startUrl]);
  }));

test('model selects the next observed source while excluding an unsuitable page, without spending an automatic recovery', async () =>
  fixture(async (app, visits) => {
    const j = job(`${app.origin}/demo/expired`);
    const runner = new Runner(
      app.store,
      app.browser,
      model((ctx) =>
        ctx.observation.url.endsWith('/expired')
          ? {
              action: 'skip_source',
              reason: '조건 불일치',
              skipCategory: 'requirements',
              url: `${app.origin}/demo/event`,
            }
          : { action: 'done' },
      ),
      app.origin,
    );
    app.store.saveJob(j);
    runner.start(j.id);
    await runner.finished();
    const result = app.store.job(j.id)!;
    assert.equal(result.status, 'completed');
    assert.deepEqual(visits, [`${app.origin}/demo/expired`, `${app.origin}/demo/event`]);
    assert.equal(result.discovery!.switches, 0);
    assert.equal(result.steps, 2);
    assert.ok(result.history.some((h) => h.action === 'skip_source'));
  }));

test('reading a long unproductive source is bounded and switches to another observed source without manual restart', async () =>
  fixture(async (app, visits) => {
    const j = job(`${app.origin}/demo/list`);
    const runner = new Runner(
      app.store,
      app.browser,
      model((ctx) =>
        ctx.observation.url === j.startUrl ? { action: 'scroll', delta: 500 } : { action: 'done' },
      ),
      app.origin,
    );
    app.store.saveJob(j);
    runner.start(j.id);
    await runner.finished();
    const result = app.store.job(j.id)!;
    assert.equal(result.status, 'completed', result.note);
    assert.deepEqual(visits, [j.startUrl, `${app.origin}/demo/event`]);
    assert.equal(result.steps, 10);
    assert.equal(result.maxSteps, 10);
    assert.equal(result.history.filter((h) => h.action === 'scroll').length, 8);
    assert.ok(result.history.some((h) => h.action === 'discovery_read_stalled'));
  }));

test('an observed iframe redirect loop is abandoned after two attempts without widening navigation permissions', async () =>
  fixture(async (app, visits) => {
    const j = job(`${app.origin}/demo/list`),
      frame = `${app.origin}/demo/loop-target`;
    await app.browser.context!.route('**/demo/list', (r) =>
      r.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: `<a href="${frame}">본문 보기</a><a href="${app.origin}/demo/event">다른 이벤트</a>`,
      }),
    );
    let loops = 0;
    await app.browser.context!.route('**/demo/loop-target', (r) => {
      loops++;
      return r.fulfill({ status: 302, headers: { location: j.startUrl } });
    });
    const runner = new Runner(
      app.store,
      app.browser,
      model((ctx) =>
        ctx.observation.url === j.startUrl
          ? { action: 'navigate', url: frame }
          : { action: 'done' },
      ),
      app.origin,
    );
    app.store.saveJob(j);
    runner.start(j.id);
    await runner.finished();
    const result = app.store.job(j.id)!;
    assert.equal(result.status, 'completed', result.note);
    assert.equal(loops, 2);
    assert.equal(result.steps, 4);
    assert.equal(result.discovery!.switches, 1);
    assert.ok(visits.includes(`${app.origin}/demo/event`));
  }));

test('an exhausted frontier requests a new model search within the existing budget instead of stopping early', async () =>
  fixture(async (app, visits) => {
    const j = job(`${app.origin}/demo/empty`);
    j.discovery = {
      searches: [],
      visited: [],
      frontier: [],
      rejected: [],
      blockedEngines: ['google'],
      lastProgressStep: 0,
      switches: 0,
    };
    await app.browser.context!.route('**/demo/empty', (r) =>
      r.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: '<p>종료된 행사. 다른 링크 없음.</p>',
      }),
    );
    const runner = new Runner(
      app.store,
      app.browser,
      model((ctx) => {
        if (ctx.discovery.needsFreshSearch)
          return { action: 'search', searchEngine: 'naver', text: '다른 주최자 온라인 경품' };
        return ctx.observation.url === j.startUrl
          ? { action: 'skip_source', reason: '종료된 행사' }
          : { action: 'done' };
      }),
      app.origin,
    );
    app.store.saveJob(j);
    runner.start(j.id);
    await runner.finished();
    const result = app.store.job(j.id)!;
    assert.equal(result.status, 'completed', result.note);
    assert.equal(result.steps, 3);
    assert.equal(result.maxSteps, 10);
    assert.equal(result.discovery!.replans, 1);
    assert.equal(result.discovery!.needsFreshSearch, false);
    assert.ok(visits.includes(searchUrl('다른 주최자 온라인 경품')));
  }));

test('irrelevant survey links and three rejected notices lead to a new search and a real multi-page Google form', async () =>
  fixture(async (app, visits) => {
    const list = app.origin + '/demo/survey-list';
    const notices = [1, 2, 3, 4].map((n) => app.origin + '/demo/survey-' + n);
    const form = 'https://docs.google.com/forms/d/e/new_fixture/viewform';
    const query = '공공 문화 홈페이지 이용자 만족도 커피 추첨';
    const search = searchUrl(query);
    const junk = 'https://workspace.google.com/intl/ko/products/forms/';
    await app.browser.context!.route('**/*', async (r) => {
      const url = r.request().url();
      if (![list, ...notices, form, search].includes(url)) return r.fallback();
      assert.equal(r.request().method(), 'GET');
      visits.push(url);
      const body =
        url === list
          ? notices.map((href, i) => `<a href="${href}">기관 ${i + 1} 만족도 조사</a>`).join('') +
            `<a href="${junk}">Google Forms 온라인 설문조사</a><a href="https://blog.example/tag/survey/">설문조사</a>`
          : notices.includes(url)
            ? '<h1>기관 만족도 조사 종료</h1><p>지난 행사입니다.</p>'
            : url === search
              ? `<h1>새 검색 결과</h1><a href="${form}">새 공공기관 설문 참여</a>`
              : '<h1>가상 무료 설문 이벤트</h1><p>1/2 · 누구나 참여, 마감 2099년 12월 1일, 커피 10명</p><label>이름<input required></label><button type="button">다음</button>';
      await r.fulfill({ contentType: 'text/html; charset=utf-8', body });
    });
    const j = job(list);
    j.goal = '새 다중페이지 Google Forms 경품 이벤트';
    discoveryState(j).blockedEngines = ['google'];
    const runner = new Runner(
      app.store,
      app.browser,
      model((ctx) => {
        assert.equal(ctx.discovery.formSearch.preferred, 'google');
        assert.ok(!ctx.discovery.freshLinks.some((v: any) => v.url === junk));
        if (ctx.discovery.needsFreshSearch) {
          assert.equal(ctx.discovery.rejectedSinceSearch, 3);
          return { action: 'search', searchEngine: 'naver', text: query };
        }
        if (ctx.observation.url === list) return { action: 'navigate', url: notices[0] };
        const index = notices.indexOf(ctx.observation.url);
        if (index >= 0)
          return {
            action: 'skip_source',
            skipCategory: 'ended',
            reason: '마감된 행사입니다.',
            url: notices[index + 1],
          };
        if (ctx.observation.url === search) return { action: 'navigate', url: form };
        assert.equal(ctx.observation.url, form);
        assert.match(ctx.observation.text, /1\/2/);
        return {
          action: 'record_event',
          candidate: {
            title: '가상 다중페이지 Google Forms 이벤트',
            organizer: '가상 기관',
            entryUrl: form,
            deadline: null,
            deadlineDate: '2099-12-01',
            prize: '커피',
            winners: 10,
            requirements: ['설문'],
            blockers: [],
            evidenceQuote: '가상 무료 설문 이벤트',
            evidenceKind: 'text',
            effortMinutes: 3,
          },
        };
      }),
      app.origin,
    );
    app.store.saveJob(j);
    runner.start(j.id);
    await runner.finished();
    const result = app.store.job(j.id)!;
    assert.equal(result.status, 'completed', result.note);
    assert.equal(result.steps, 7);
    assert.equal(result.maxSteps, 10);
    assert.equal(result.discovery!.replans, 1);
    assert.equal(result.discovery!.rejectedSinceSearch, 0);
    assert.equal(result.discovery!.rejected.length, 3);
    assert.ok(!visits.includes(notices[3]!));
    assert.ok(!visits.includes(junk));
    assert.equal(result.approval, undefined);
    assert.equal(app.store.events().length, 1);
  }));

test('a stale model suggestion cannot navigate a filtered form product link', async () =>
  fixture(async (app, visits) => {
    const list = app.origin + '/demo/source';
    const junk = 'https://workspace.google.com/intl/ko/products/forms/';
    const form = 'https://forms.gle/freshFixture';
    await app.browser.context!.route('**/demo/source', (r) =>
      r.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: `<a href="${junk}">온라인 설문</a><a href="${form}">참여하기</a>`,
      }),
    );
    const j = job(list);
    j.goal = '구글폼 설문 이벤트';
    const runner = new Runner(
      app.store,
      app.browser,
      model((ctx) =>
        ctx.observation.url === list ? { action: 'navigate', url: junk } : { action: 'done' },
      ),
      app.origin,
    );
    app.store.saveJob(j);
    runner.start(j.id);
    await runner.finished();
    const result = app.store.job(j.id)!;
    assert.equal(result.status, 'completed', result.note);
    assert.ok(!visits.includes(junk));
    assert.ok(visits.includes(form));
    assert.ok(result.history.some((h) => h.action === 'discovery_irrelevant_link'));
    assert.equal(result.steps, 2);
  }));

test('failed replanning remains bounded after resume and reports missing sources separately from decision exhaustion', async () =>
  fixture(async (app) => {
    const j = job(`${app.origin}/demo/empty`);
    j.discovery = {
      searches: [],
      visited: [],
      frontier: [],
      rejected: [],
      blockedEngines: ['google'],
      lastProgressStep: 0,
      switches: 0,
      replans: 2,
    };
    await app.browser.context!.route('**/demo/empty', (r) =>
      r.fulfill({ contentType: 'text/html; charset=utf-8', body: '<p>다른 링크 없음.</p>' }),
    );
    const runner = new Runner(
      app.store,
      app.browser,
      model(() => ({ action: 'skip_source', reason: '조건 불일치' })),
      app.origin,
    );
    app.store.saveJob(j);
    runner.start(j.id);
    await runner.finished();
    const result = app.store.job(j.id)!;
    assert.equal(result.status, 'paused');
    assert.equal(result.steps, 1);
    assert.equal(result.discovery!.replans, 2);
    assert.match(result.note, /출처/);
    assert.doesNotMatch(result.note, /판단 한도에 도달/);
    assert.equal(result.approval, undefined);
  }));

test('a model-suggested older list cannot bypass the remaining direct form after repeated exclusions', async () =>
  fixture(async (app, visits) => {
    const source = app.origin + '/demo/expired',
      older = app.origin + '/demo/older',
      form = 'https://forms.gle/directRemaining';
    await app.browser.context!.route('**/demo/expired', (r) =>
      r.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: `<p>종료된 행사</p><a href="${older}">이전 설문 모음</a><a href="${form}">구글폼 설문 참여</a>`,
      }),
    );
    const j = job(source);
    j.goal = '새 Google Forms 설문';
    discoveryState(j).rejectedSinceSearch = 2;
    const runner = new Runner(
      app.store,
      app.browser,
      model((ctx) =>
        ctx.observation.url === source
          ? { action: 'skip_source', reason: '종료', skipCategory: 'ended', url: older }
          : { action: 'done' },
      ),
      app.origin,
    );
    app.store.saveJob(j);
    runner.start(j.id);
    await runner.finished();
    const result = app.store.job(j.id)!;
    assert.equal(result.status, 'completed', result.note);
    assert.equal(result.steps, 2);
    assert.ok(visits.includes(form));
    assert.ok(!visits.includes(older));
    assert.equal(result.discovery!.switches, 1);
    assert.equal(result.maxSteps, 10);
  }));

test('a model-selected next source uses the normal read failure recovery instead of asking the user to repair it', async () =>
  fixture(async (app, visits) => {
    const j = job(`${app.origin}/demo/expired`),
      blocked = 'https://example.org:8443/event';
    await app.browser.context!.route('**/demo/expired', (r) =>
      r.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: `<a href="${blocked}">다음 이벤트</a><a href="${app.origin}/demo/event">다른 이벤트</a>`,
      }),
    );
    const runner = new Runner(
      app.store,
      app.browser,
      model((ctx) =>
        ctx.observation.url === j.startUrl
          ? {
              action: 'skip_source',
              reason: '종료된 행사',
              url: ctx.skippedUrls.includes(blocked) ? `${app.origin}/demo/event` : blocked,
            }
          : { action: 'done' },
      ),
      app.origin,
    );
    app.store.saveJob(j);
    runner.start(j.id);
    await runner.finished();
    const result = app.store.job(j.id)!;
    assert.equal(result.status, 'completed', result.note);
    assert.ok(result.skippedUrls!.includes(blocked));
    assert.equal(result.approval, undefined);
    assert.equal(visits.includes(blocked), false);
    assert.ok(visits.includes(`${app.origin}/demo/event`));
  }));

test('search challenge with no fresh links replans from the last readable page without requesting login', async () =>
  fixture(async (app, visits) => {
    const oldQuery = '오늘 커피',
      newQuery = '공공기관 문화 설문 안내';
    await app.browser.context!.route('https://search.naver.com/**', async (r) => {
      visits.push(r.request().url());
      await r.fulfill({ contentType: 'text/html; charset=utf-8', body: '<h1>공개 검색 결과</h1>' });
    });
    await app.browser.context!.route('https://www.google.com/search?**', async (r) => {
      visits.push(r.request().url());
      await r.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: '<div id="challenge-running">추가 인증이 필요합니다</div>',
      });
    });
    const j = job(searchUrl(oldQuery));
    let calls = 0;
    const runner = new Runner(
      app.store,
      app.browser,
      model((ctx) => {
        calls++;
        assert.ok(ctx.observation.url.startsWith('https://search.naver.com/'));
        if (calls === 1) return { action: 'search', text: oldQuery, searchEngine: 'google' };
        assert.deepEqual(ctx.discovery.blockedEngines, ['google']);
        if (calls === 2) {
          assert.equal(ctx.discovery.needsFreshSearch, true);
          return { action: 'search', text: newQuery, searchEngine: 'naver' };
        }
        assert.equal(ctx.observation.url, searchUrl(newQuery));
        return { action: 'done' };
      }),
      app.origin,
    );
    app.store.saveJob(j);
    runner.start(j.id);
    await runner.finished();
    const result = app.store.job(j.id)!;
    assert.equal(result.status, 'completed', result.note);
    assert.equal(calls, 3);
    assert.equal(result.discovery!.replans, 1);
    assert.equal(result.maxSteps, 10);
    assert.deepEqual(app.store.settings('connectionNeeds', []), []);
    assert.deepEqual(visits, [
      searchUrl(oldQuery),
      searchUrl(oldQuery, 'google'),
      searchUrl(oldQuery),
      searchUrl(newQuery),
    ]);
  }));

test('a blocked read with no fresh links replans from a fresh public observation without permitting the POST', async () => {
  for (const limit of ['none', 'decisions', 'replans', 'switches', 'engines'] as const)
    await fixture(async (app, visits) => {
      const first = searchUrl('기존 설문 경품'),
        next = searchUrl('공공기관 새 퀴즈'),
        blocked = `${app.origin}/demo/blocked-read`,
        write = `${app.origin}/demo/write`;
      await app.browser.context!.route('https://search.naver.com/**', (r) => {
        visits.push(r.request().url());
        return r.fulfill({
          contentType: 'text/html; charset=utf-8',
          body:
            r.request().url() === first
              ? `<h1>공개 검색 결과</h1><a href="${blocked}">설문 이벤트 원문</a>`
              : '<h1>새 공개 검색 결과</h1>',
        });
      });
      await app.browser.context!.route('**/demo/blocked-read', (r) => {
        visits.push(r.request().url());
        return r.fulfill({
          contentType: 'text/html; charset=utf-8',
          body: `<h1>공개 안내</h1><iframe name="target"></iframe>
            <form method="post" action="${write}" target="target"></form>
            <script>document.querySelector('form').submit()</script>`,
        });
      });
      const failures: string[] = [];
      app.browser.context!.on('requestfailed', (request) => {
        if (request.url() === write) failures.push(request.failure()?.errorText || '');
      });
      const j = job(first);
      j.maxSteps = limit === 'decisions' ? 1 : 10;
      discoveryState(j).blockedEngines = limit === 'engines' ? ['google', 'naver'] : ['google'];
      discoveryState(j).replans = limit === 'replans' ? 2 : 0;
      discoveryState(j).switches = limit === 'switches' ? 6 : 0;
      let calls = 0;
      let beforeRead: string | undefined;
      const runner = new Runner(
        app.store,
        app.browser,
        model((ctx) => {
          calls++;
          if (calls === 1) {
            beforeRead = ctx.observation.id;
            return { action: 'navigate', url: blocked };
          }
          assert.equal(limit, 'none', 'an exhausted limit must stop before another AI call');
          if (calls === 2) {
            assert.equal(ctx.observation.url, first);
            assert.notEqual(ctx.observation.id, beforeRead, 'fallback re-observes the public page');
            assert.equal(ctx.discovery.needsFreshSearch, true);
            assert.ok(ctx.skippedUrls.includes(blocked));
            return { action: 'search', searchEngine: 'naver', text: '공공기관 새 퀴즈' };
          }
          assert.equal(ctx.observation.url, next);
          return { action: 'done' };
        }),
        app.origin,
      );
      app.store.saveJob(j);
      runner.start(j.id);
      await runner.finished();
      const result = app.store.job(j.id)!;
      assert.equal(result.maxSteps, j.maxSteps);
      assert.equal(result.uncertain, false);
      assert.deepEqual(app.store.settings('connectionNeeds', []), []);
      assert.ok(result.readTraces?.some((t) => t.reason === 'read_only_request_blocked'));
      assert.deepEqual(failures, ['net::ERR_BLOCKED_BY_CLIENT']);
      assert.equal(visits.includes(write), false, 'no POST reaches the synthetic destination');
      assert.equal(
        visits.filter((url) => url === blocked).length,
        1,
        'blocked source is not retried',
      );
      if (limit === 'none') {
        assert.equal(result.status, 'completed', result.note);
        assert.equal(calls, 3);
        assert.equal(result.discovery!.replans, 1);
        assert.equal(result.discovery!.needsFreshSearch, false);
        assert.deepEqual(visits, [first, blocked, first, next]);
      } else {
        assert.equal(result.status, 'paused', result.note);
        assert.equal(calls, 1);
        assert.equal(result.discovery!.replans, limit === 'replans' ? 2 : 0);
        assert.equal(result.discovery!.needsFreshSearch, false);
        assert.deepEqual(visits, [first, blocked]);
      }
    });
});

test('dashboard operations increase resumes the same exhausted discovery with counters and exclusions retained', async () =>
  fixture(async (app, visits) => {
    app.scheduler.stop();
    const query = '무료 이벤트',
      j = job(searchUrl(query));
    j.steps = 3;
    const d = discoveryState(j);
    d.switches = 6;
    d.searches = [{ engine: 'naver', query, step: 0 }];
    rejectSource(j, 'https://example.org/expired', '이미 제외한 행사');
    const priorSelection = app.store.settings('selectionPolicy', {});
    app.runner.model.decide = model((ctx) =>
      ctx.observation.url.includes('google.com/search')
        ? { action: 'done' }
        : { action: 'search', text: query, searchEngine: 'naver' },
    ).decide;
    app.store.saveJob(j);
    async function post(path: string, body: unknown) {
      const s = await fetch(app.origin + '/api/state').then((r) => r.json());
      const r = await fetch(app.origin + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Ssal-Token': s.csrf },
        body: JSON.stringify(body),
      });
      assert.equal(r.status, 200, await r.text());
    }
    await post(`/api/jobs/${j.id}/resume`, {});
    await app.runner.finished();
    let result = app.store.job(j.id)!;
    assert.equal(result.status, 'paused');
    assert.equal(result.steps, 4);
    assert.match(result.stopReason!.nextAction, /운영탭/);
    assert.equal(result.discovery!.switches, 6);
    const s = await fetch(app.origin + '/api/state').then((r) => r.json());
    await post('/api/operations', { ...s.operations, discoverySwitches: 20 });
    await post(`/api/jobs/${j.id}/resume`, {});
    await app.runner.finished();
    result = app.store.job(j.id)!;
    assert.equal(result.status, 'completed', result.note);
    assert.equal(result.maxSteps, 10);
    assert.equal(result.steps, 6);
    assert.equal(result.discovery!.switches, 7);
    assert.equal(result.discovery!.switchLimit, 20);
    assert.ok(excludedSource(result, 'https://example.org/expired'));
    assert.ok(
      result.history.some(
        (h) => h.action === 'discovery_limit_updated' && h.reason.includes('6→20'),
      ),
    );
    assert.equal(visits.at(-1), searchUrl(query, 'google'));
    assert.deepEqual(app.store.settings('selectionPolicy', {}), priorSelection);
    const updated = app.store.settings<any>('operations', {});
    assert.deepEqual(
      { ...updated, discoverySwitches: s.operations.discoverySwitches },
      s.operations,
    );
  }));

test('generic discovery rejects a model-selected shopping bridge before navigation and switches to the observed event', async () =>
  fixture(async (app, visits) => {
    const source = app.origin + '/demo/catalog',
      product = 'https://cr3.shopping.naver.com/v2/bridge/searchGate?query=event',
      event = app.origin + '/demo/event';
    await app.browser.context!.route('**/demo/catalog', (r) =>
      r.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: `<a href="${product}">무료 이벤트 상품</a><a href="${event}">온라인 응모 이벤트</a>`,
      }),
    );
    const j = job(source);
    j.goal = '누구나 참여 가능한 온라인 이벤트';
    const runner = new Runner(
      app.store,
      app.browser,
      model((c) =>
        c.observation.url === source ? { action: 'navigate', url: product } : { action: 'done' },
      ),
      app.origin,
    );
    app.store.saveJob(j);
    runner.start(j.id);
    await runner.finished();
    const result = app.store.job(j.id)!;
    assert.equal(result.status, 'completed', result.note);
    assert.ok(!visits.includes(product));
    assert.ok(visits.includes(event));
    assert.ok(result.discovery?.filteredLinks?.some((l) => l.url === product));
    assert.equal(result.maxSteps, 10);
  }));

for (const timing of ['before discovery', 'while deciding'] as const)
  test(
    'dashboard discovery bypasses a duplicate dropped ' + timing + ' and records the next event',
    async () =>
      fixture(async (app, visits) => {
        const list = 'https://example.org/list',
          old = 'https://example.org/event/old',
          fresh = 'https://example.org/event/new';
        const previous = {
          title: '합성 지난 회차',
          organizer: '합성 주최',
          entryUrl: old,
          deadline: null,
          prize: '가상 경품',
          winners: 1,
          requirements: [],
          blockers: [],
          evidenceQuote: '가상 행사 원문',
          evidenceKind: 'text' as const,
          effortMinutes: 1,
        };
        const e = app.store.record(previous, list, 'old-job', 'old.png').event;
        if (timing === 'before discovery') manageEntry(app.store, e, 'dropped');
        await app.browser.context!.route('https://example.org/**', async (r) => {
          const url = r.request().url();
          visits.push(url);
          await r.fulfill({
            contentType: 'text/html; charset=utf-8',
            body:
              url === list
                ? `<h1>행사 목록</h1><a href="${old}?utm_source=list">지난 회차 이벤트</a><a href="${fresh}">새 회차 이벤트</a>`
                : '<h1>가상 행사 원문</h1>',
          });
        });
        const j = job(list);
        const runner = new Runner(
          app.store,
          app.browser,
          model((ctx) => {
            if (ctx.observation.url === list) {
              if (timing === 'while deciding') {
                const link = ctx.observation.elements.find((v: any) => v.href?.startsWith(old));
                assert.ok(link);
                manageEntry(app.store, e, 'dropped');
                return { action: 'click', ref: link.ref };
              }
              assert.ok(
                ctx.discovery.filteredLinks.some(
                  (v: any) => v.url.startsWith(old) && v.reason.includes('드랍'),
                ),
              );
              assert.ok(!ctx.observation.elements.some((v: any) => v.href?.startsWith(old)));
              assert.ok(!ctx.discovery.freshLinks.some((v: any) => v.url.startsWith(old)));
              return { action: 'navigate', url: old };
            }
            assert.equal(ctx.observation.url, fresh);
            return {
              action: 'record_event',
              candidate: { ...previous, entryUrl: fresh, title: '합성 새 회차' },
            };
          }),
          app.origin,
        );
        app.store.saveJob(j);
        runner.start(j.id);
        await runner.finished();
        const result = app.store.job(j.id)!;
        assert.equal(result.status, 'completed', result.note);
        assert.deepEqual(visits, [list, fresh]);
        assert.equal(app.store.events().filter((e) => e.jobId === j.id).length, 1);
        assert.ok(result.history.some((h) => h.action === 'discovery_known_entry_skipped'));
      }),
  );

test('an unseen redirect to a submitted event leaves before a model call on it; a saved alias is skipped on the next start', async () =>
  fixture(async (app, visits) => {
    const list = 'https://example.org/list',
      wrapper = 'https://example.org/short/5',
      past = 'https://example.org/event/5',
      fresh = 'https://example.org/event/6';
    const e = app.store.record(
      {
        title: '합성 행사',
        organizer: '합성 주최',
        entryUrl: past,
        deadline: null,
        prize: '가상 경품',
        winners: 1,
        requirements: [],
        blockers: [],
        evidenceQuote: '가상',
        evidenceKind: 'text',
        effortMinutes: 1,
      },
      past,
      'old-job',
      'old.png',
    ).event;
    app.store.claimSubmission(e.id, 'old-entry');
    app.store.markSubmission(e.id, 'completed');
    await app.browser.context!.route('https://example.org/**', async (r) => {
      const url = r.request().url();
      visits.push(url);
      if (url === wrapper) return r.fulfill({ status: 302, headers: { location: past } });
      await r.fulfill({
        contentType: 'text/html; charset=utf-8',
        body:
          url === list
            ? `<a href="${wrapper}">첫 이벤트</a><a href="${fresh}">다른 이벤트</a>`
            : '<h1>가상 행사</h1>',
      });
    });
    const observed: string[] = [];
    const runner = new Runner(
      app.store,
      app.browser,
      model((ctx) => {
        observed.push(ctx.observation.url);
        return ctx.observation.url === list
          ? { action: 'navigate', url: wrapper }
          : { action: 'done' };
      }),
      app.origin,
    );
    const j = job(list);
    app.store.saveJob(j);
    runner.start(j.id);
    await runner.finished();
    assert.deepEqual(observed, [list, fresh]);
    assert.equal(app.store.job(j.id)!.status, 'completed');
    const second = job(wrapper);
    app.store.saveJob(second);
    visits.length = 0;
    runner.start(second.id);
    await runner.finished();
    assert.ok(!visits.includes(wrapper) && !visits.includes(past));
    assert.equal(app.store.job(second.id)!.status, 'completed');
  }));

test('a search never evaluates the old document but still rejects a mismatched observation', async () =>
  fixture(async (app, visits) => {
    const j = job(app.origin + '/demo/list');
    const b = app.browser;
    let calls = 0;
    const runner = new Runner(
      app.store,
      b,
      model(() => {
        if (++calls === 1) {
          const p = b.page!,
            evaluate = p.evaluate.bind(p);
          p.evaluate = (async (fn: any, arg: any) => {
            if (String(fn).includes('__ssalRevision') && p.url() === j.startUrl)
              throw new Error('Execution context was destroyed');
            return evaluate(fn, arg);
          }) as typeof p.evaluate;
          return { action: 'search', text: '새 검색' };
        }
        return { action: 'done' };
      }),
      app.origin,
    );
    app.store.saveJob(j);
    runner.start(j.id);
    await runner.finished();
    assert.equal(app.store.job(j.id)?.status, 'completed');
    assert.equal(visits[1], searchUrl('새 검색'));
    await assert.rejects(b.assertFresh('old', 'search'), /stale_observation/);
  }));

test('document replacement during the freshness check cancels the click and observes again', async () =>
  fixture(async (app, visits) => {
    const j = job(app.origin + '/demo/list');
    let calls = 0;
    const runner = new Runner(
      app.store,
      app.browser,
      model((ctx) => {
        if (++calls === 1) {
          const p = app.browser.page!,
            evaluate = p.evaluate.bind(p);
          p.evaluate = (async () => {
            p.evaluate = evaluate;
            return evaluate(async () => {
              location.reload();
              await new Promise((r) => setTimeout(r, 500));
              return 0;
            });
          }) as typeof p.evaluate;
          return { action: 'click', ref: ctx.observation.elements.find((e: any) => e.href)?.ref };
        }
        return { action: 'done' };
      }),
      app.origin,
    );
    app.store.saveJob(j);
    runner.start(j.id);
    await runner.finished();
    const saved = app.store.job(j.id)!;
    assert.equal(saved.status, 'completed', saved.note);
    assert.equal(saved.steps, 2);
    assert.ok(saved.history.some((h) => h.action === 'stale_observation'));
    assert.ok(!visits.some((url) => url.endsWith('/event')));
  }));

test('resume skips repeated challenge hosts using distinct saved pages without reopening them', async () =>
  fixture(async (app, visits) => {
    const j = job('https://directory.example/list');
    j.currentUrl = 'https://directory.example/b';
    j.sourceEvidence = ['a', 'b', 'b'].map((id) => ({
      id,
      url: 'https://directory.example/' + id,
      title: '잠시만 기다리십시오',
      text: '보안 확인 수행 중 Cloudflare Ray ID',
      screenshot: 'fixture',
      observedAt: Date.now(),
    }));
    j.steps = 3;
    const runner = new Runner(
      app.store,
      app.browser,
      model(() => ({ action: 'done' })),
      app.origin,
    );
    app.store.saveJob(j);
    runner.start(j.id);
    await runner.finished();
    const saved = app.store.job(j.id)!;
    assert.equal(saved.status, 'completed', saved.note);
    assert.equal(saved.steps, 4);
    assert.equal(saved.maxSteps, 10);
    assert.equal(saved.discovery?.switches, 1);
    assert.ok(excludedSource(saved, 'https://directory.example/c'));
    assert.ok(!excludedSource(job(j.startUrl), j.currentUrl));
    assert.equal(visits.length, 1);
    assert.match(visits[0]!, /^https:\/\/search.naver.com/);
  }));

test('discovery reads a long form once without exposing private controls or adding offscreen click targets', async () =>
  fixture(async (app) => {
    const b = app.browser;
    await b.navigate(app.origin + '/demo/event');
    const p = b.page!;
    await p.setContent(`<article><h1>공식 설문</h1><form><div style="height:2500px"></div>
<label><input type=radio name=a>이용 경험 없음</label>
<input value="privateValue"><textarea>privateValue</textarea><div contenteditable>privateValue</div>
<div data-private>privateValue</div><p hidden>privateValue</p><p style="opacity:0">privateValue</p>
<p>storedSecret</p><p>경품 커피 30명</p><button>제출하기</button></form></article>`);
    assert.doesNotMatch((await b.observe()).text, /경품/);
    const o = await b.observe(false, ['storedSecret'], undefined, true);
    assert.equal(o.documentCoverage, 'complete');
    assert.match(o.text, /이용 경험 없음/);
    assert.match(o.text, /경품 커피 30명/);
    assert.doesNotMatch(o.text, /privateValue|storedSecret/);
    assert.ok(!o.elements.some((e) => e.label === '제출하기'));
    assert.equal(await p.evaluate(() => scrollY), 0);
    await p.evaluate(() =>
      document.querySelector('h1')!.after(document.createTextNode('x'.repeat(15000))),
    );
    assert.equal((await b.observe(false, [], undefined, true)).documentCoverage, 'partial');
  }));

test('discovery discards a model-selected past event before navigation and proceeds to a valid source', async () =>
  fixture(async (app, visits) => {
    const list = app.origin + '/demo/expired-list',
      old = app.origin + '/demo/expired',
      next = app.origin + '/demo/event';
    await app.browser.context!.route(list, (r) =>
      r.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: `<li><a href="${old}">이벤트 참여하기</a> 마감 2020년 12월 21일</li><a href="${next}">다음 퀴즈 이벤트</a>`,
      }),
    );
    const j = job(list);
    const runner = new Runner(
      app.store,
      app.browser,
      model((ctx) => {
        if (ctx.observation.url !== list) return { action: 'done' };
        assert.ok(!ctx.observation.elements.some((e: any) => e.href === old));
        return { action: 'navigate', url: old };
      }),
      app.origin,
    );
    app.store.saveJob(j);
    runner.start(j.id);
    await runner.finished();
    assert.equal(app.store.job(j.id)!.status, 'completed');
    assert.deepEqual(visits, [next]);
  }));
