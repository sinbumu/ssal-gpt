import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { createApp } from '../../src/server.js';
import { createAutonomy, syntheticSettings } from '../../src/autonomy.js';
import type { Job } from '../../src/store.js';

type App = Awaited<ReturnType<typeof createApp>>;
function waitingJob(app: App, status: Job['status'] = 'needs_user') {
  const id = randomUUID(),
    now = new Date().toISOString();
  const job: Job = {
    id,
    kind: 'autonomy_demo',
    goal: 'synthetic status fixture',
    provider: { kind: 'api', model: 'fixture' },
    startUrl: app.origin + '/demo/event',
    status,
    createdAt: now,
    updatedAt: now,
    maxSteps: 30,
    candidateLimit: 1,
    steps: 6,
    inputTokens: 0,
    outputTokens: 0,
    uncertain: status === 'submission_unknown',
    allowedOrigins: [app.origin],
    approvedTexts: [],
    history: [],
    note: '브라우저를 직접 조작할 수 있습니다. 재개 시 새 화면부터 확인합니다.',
    autonomy: createAutonomy(syntheticSettings, app.origin, true),
  };
  job.autonomy!.inbox = {
    id: randomUUID(),
    fingerprint: 'fixture',
    createdAt: Date.now(),
    items: [
      {
        id: 'consent',
        signature: 'consent',
        label: '개인정보 동의',
        kind: 'radio',
        required: true,
        multiple: false,
        category: 'consent',
        reason: '수신자 확인 필요',
        options: [
          { id: 'yes', label: '동의합니다' },
          { id: 'no', label: '동의하지 않습니다' },
        ],
      },
    ],
  };
  job.autonomy!.consents = [
    {
      signature: 'consent',
      question: '개인정보 동의',
      notice: '합성 동의 안내',
      decision: 'ask',
      reason: '수신자 확인 필요',
      mode: 'adaptive',
      revision: 'synthetic-v1',
      origin: app.origin,
      at: now,
      actor: 'policy',
    },
  ];
  app.store.saveJob(job);
  return job;
}

test('legacy stopped/completed inboxes remain history; only actionable jobs expose review forms', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ssal-status-'));
  const app = await createApp({ dir, port: 0, headless: true });
  app.scheduler.stop();
  const ui = await chromium.launch({ headless: true });
  try {
    const stopped = waitingJob(app, 'stopped'),
      completed = waitingJob(app, 'completed');
    // Old data can also contain an obsolete task/content approval. Neither is actionable.
    stopped.tasks = [
      {
        id: 'old',
        kind: 'comment',
        url: app.origin + '/demo/event',
        instruction: '과거 댓글',
        quote: '가상 과제',
        dependsOn: [],
        state: 'review',
      },
    ];
    stopped.approval = {
      id: 'old',
      action: { action: 'click', reason: '가상' },
      url: app.origin,
    } as any;
    app.store.saveJob(stopped);
    const paused = waitingJob(app, 'paused'),
      unknown = waitingJob(app, 'submission_unknown');
    const page = await ui.newPage();
    await page.goto(app.origin);
    await page.locator(`#jobs #job-${stopped.id}`).waitFor({ state: 'attached' });
    assert.equal(await page.locator('#active-jobs [data-inbox]').count(), 0);
    assert.equal(
      await page
        .locator('#jobs [data-inbox],#jobs [data-task-review],#jobs [data-action=approve]')
        .count(),
      0,
    );
    assert.equal(await page.locator('#pending-count').textContent(), '2');
    assert.equal(await page.locator(`#jobs #job-${completed.id}`).count(), 1);
    assert.match(
      (await page.locator(`#jobs #job-${stopped.id}`).textContent()) || '',
      /작업을 중지했습니다/,
    );
    assert.equal(await page.locator(`#jobs #job-${stopped.id} .consent-audit`).count(), 1);
    assert.equal(
      await page.locator(`#active-jobs #job-${paused.id} [data-action=resume-current]`).count(),
      1,
    );
    assert.equal(
      await page.locator(`#active-jobs #job-${unknown.id} [data-action=verify-result]`).count(),
      1,
    );
    await page.reload();
    await page.locator(`#jobs #job-${stopped.id}`).waitFor({ state: 'attached' });
    assert.equal(await page.locator(`[data-inbox="${stopped.id}"]`).count(), 0);
    assert.ok(app.store.job(stopped.id)!.autonomy!.inbox, 'keep original question/audit data');
  } finally {
    await ui.close();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('polling removes a stopped inbox even while its answer has focus', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ssal-status-focus-'));
  const app = await createApp({ dir, port: 0, headless: true });
  app.scheduler.stop();
  const ui = await chromium.launch({ headless: true });
  try {
    const job = waitingJob(app),
      page = await ui.newPage();
    await page.goto(app.origin);
    const form = page.locator(`[data-inbox="${job.id}"]`);
    await form.getByLabel('동의하지 않습니다', { exact: true }).check();
    await app.runner.pause(job.id, true);
    await form.waitFor({ state: 'detached', timeout: 8000 });
    assert.equal(await page.locator(`#jobs #job-${job.id}`).count(), 1);
    assert.equal(await page.locator('#pending-count').textContent(), '0');
    assert.match(app.store.job(job.id)!.note, /작업을 중지했습니다/);
    assert.deepEqual(app.store.job(job.id)!.autonomy!.overrides, {});
  } finally {
    await ui.close();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a stop racing an inbox submission returns a useful message and refreshes obsolete controls', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ssal-status-race-'));
  const app = await createApp({ dir, port: 0, headless: true });
  app.scheduler.stop();
  const ui = await chromium.launch({ headless: true });
  try {
    const job = waitingJob(app),
      page = await ui.newPage();
    const snapshot = await fetch(app.origin + '/api/state').then((r) => r.json());
    let stale = true;
    await page.route('**/api/state', (route) =>
      stale ? route.fulfill({ json: snapshot }) : route.continue(),
    );
    await page.route(`**/api/jobs/${job.id}/inbox`, (route) => {
      stale = false;
      return route.continue();
    });
    await page.goto(app.origin);
    const form = page.locator(`[data-inbox="${job.id}"]`);
    await form.getByLabel('동의하지 않습니다', { exact: true }).check();
    await app.runner.pause(job.id, true);
    await form.getByRole('button', { name: '한 번에 답변하고 재개' }).click();
    await form.waitFor({ state: 'detached' });
    await page.waitForFunction(() =>
      document
        .querySelector('#toast')
        ?.textContent?.includes('현재 이 확인함에 답변할 수 없습니다'),
    );
    assert.equal(await page.locator('#pending-count').textContent(), '0');
    assert.equal(app.store.job(job.id)!.status, 'stopped');
    assert.deepEqual(app.store.job(job.id)!.autonomy!.overrides, {});
    assert.equal(app.runner.isBusy(), false);
  } finally {
    await ui.close();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dashboard separates expected stops, technical faults and actionable user inboxes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ssal-notices-'));
  const app = await createApp({ dir, port: 0, headless: true });
  app.scheduler.stop();
  const ui = await chromium.launch({ headless: true });
  try {
    const normal = waitingJob(app, 'paused'),
      technical = waitingJob(app),
      user = waitingJob(app),
      unknown = waitingJob(app, 'submission_unknown');
    delete normal.autonomy;
    normal.note = '행동 한도에 도달했습니다. 실행 기록을 확인하세요.';
    delete technical.autonomy;
    technical.kind = 'discover';
    technical.note = '작업을 완료하지 못했습니다. 연결 상태와 실행 기록을 확인해 주세요.';
    technical.observationDiagnostics = [
      {
        at: Date.now(),
        stage: 'text',
        code: 'observation_navigation_changed',
        attempt: 1,
        outcome: 'retrying',
      },
    ];
    app.store.saveJob(normal);
    app.store.saveJob(technical);
    const page = await ui.newPage();
    await page.goto(app.origin);
    await page.locator('#active-jobs-more').click();
    const root = (j: Job) => page.locator(`#active-jobs #job-${j.id}`);
    await root(technical).waitFor();
    assert.match(await root(technical).innerText(), /기술 오류/);
    assert.match(await root(technical).innerText(), /당시 세부 원인은 기록되지 않았습니다/);
    assert.equal(await root(technical).locator('[data-job-context]').count(), 0);
    assert.match(
      await root(technical).locator('[data-action=resume]').innerText(),
      /남은 최대 24회로 탐색 재개/,
    );
    await root(technical).locator('.job-diagnostics summary').click();
    assert.match(await root(technical).innerText(), /observation_navigation_changed/);
    assert.match(await root(normal).innerText(), /정상 중단/);
    assert.equal(await root(normal).locator('[data-job-context]').count(), 0);
    assert.match(await root(user).innerText(), /사용자 확인 필요/);
    assert.equal(await root(user).locator('[data-inbox]').count(), 1);
    assert.match(await root(unknown).innerText(), /자동 재시도하지 않습니다/);
    assert.equal(await root(unknown).locator('[data-action=verify-result]').count(), 1);
  } finally {
    await ui.close();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('attention defaults to two latest jobs, shows hidden reviews and expands without losing edits through polling', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ssal-attention-page-'));
  const app = await createApp({ dir, port: 0, headless: true });
  app.scheduler.stop();
  const browser = await chromium.launch({ headless: true });
  try {
    const jobs = Array.from({ length: 14 }, () => waitingJob(app));
    const old = jobs[0]!;
    const page = await browser.newPage();
    await page.goto(app.origin + '/#attention');
    await page.locator('#active-jobs-summary').filter({ hasText: '2 / 14' }).waitFor();
    assert.equal(await page.locator('#active-jobs > article:visible').count(), 2);
    assert.ok(await page.locator('#job-' + jobs[13]!.id).isVisible());
    assert.match(
      await page.locator('#active-jobs-summary').innerText(),
      /접힌 항목 12건.*사용자 확인 대기 12건/,
    );
    await page.locator('#active-jobs-more').click();
    assert.equal(await page.locator('#active-jobs > article:visible').count(), 12);
    await page.locator('#active-jobs-more').click();
    assert.equal(await page.locator('#active-jobs > article:visible').count(), 14);
    const answer = page.locator('#job-' + old.id).getByLabel('동의하지 않습니다', { exact: true });
    await answer.check();
    await page.locator('#active-jobs-less').click();
    assert.equal(await page.locator('#active-jobs > article:visible').count(), 2);
    assert.ok(await answer.isChecked(), 'collapse changes visibility only');
    // Changing another job forces a rerender on the normal polling path.
    const recent = jobs[13]!;
    recent.steps++;
    app.store.saveJob(recent);
    await page.waitForFunction(
      (id) => document.querySelector('#job-' + id)?.textContent?.includes('판단 7/30'),
      recent.id,
    );
    await page.locator('#active-jobs-more').click();
    await page.locator('#active-jobs-more').click();
    assert.ok(await answer.isChecked());
    recent.steps++;
    app.store.saveJob(recent);
    await page.waitForFunction(
      (id) => document.querySelector('#job-' + id)?.textContent?.includes('판단 8/30'),
      recent.id,
    );
    assert.equal(
      await page.locator('#active-jobs > article:visible').count(),
      14,
      'polling keeps expanded range',
    );
    assert.ok(await answer.isChecked());
    await page.reload();
    await page.locator('#active-jobs-summary').filter({ hasText: '2 / 14' }).waitFor();
    assert.equal(
      await page.locator('#active-jobs > article:visible').count(),
      2,
      'new visit defaults to recent two',
    );
    await page.locator('#active-jobs-more').click();
    await page.locator('#active-jobs-more').click();
    assert.ok(await answer.isChecked(), 'existing answer draft persistence survives a reload');
  } finally {
    await browser.close();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an older poll arriving after completion cannot restore an obsolete review card', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ssal-status-poll-'));
  const app = await createApp({ dir, port: 0, headless: true });
  app.scheduler.stop();
  const ui = await chromium.launch();
  const release = Promise.withResolvers<void>();
  try {
    const job = waitingJob(app);
    const page = await ui.newPage();
    await page.goto(app.origin);
    const inbox = page.locator('[data-inbox="' + job.id + '"]');
    await inbox.waitFor();
    // Hold the next poll after its snapshot was taken. A normal dashboard action
    // triggers an independent refresh while this response is still in flight.
    const captured = Promise.withResolvers<void>();
    await page.route(
      '**/api/state',
      async (route) => {
        // Force a complete old snapshot, not the new unchanged (204) response.
        const saved = await route.fetch({ headers: { 'x-ssal-version': 'force-snapshot' } });
        assert.equal(saved.status(), 200);
        captured.resolve();
        await release.promise;
        await route.fulfill({
          response: saved,
          headers: { ...saved.headers(), 'x-old-poll': '1' },
        });
      },
      { times: 1 },
    );
    await captured.promise;
    app.store.complete(job, { quote: '가상 접수 확인' });
    await page.locator('#reload-profile').click();
    const done = page.locator('#jobs #job-' + job.id);
    await done.waitFor({ state: 'attached' });
    const oldResponse = page.waitForResponse((r) => r.headers()['x-old-poll'] === '1');
    release.resolve();
    await (await oldResponse).finished();
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    assert.equal(await done.count(), 1);
    assert.equal(await inbox.count(), 0);
    assert.equal(await page.locator('#pending-count').textContent(), '0');
  } finally {
    release.resolve();
    await ui.close();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('history pages keep open approvals, reuse unchanged state and send only changed sections', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ssal-pages-'));
  const app = await createApp({ dir, port: 0, headless: true });
  app.scheduler.stop();
  const ui = await chromium.launch();
  try {
    const active = waitingJob(app);
    const oldest = waitingJob(app, 'completed');
    for (let i = 0; i < 20; i++) waitingJob(app, 'stopped');
    const read = (version = '') =>
      fetch(app.origin + '/api/state', {
        headers: { 'X-Ssal-History-Page': '0', 'X-Ssal-Version': version },
      });
    const first = await read(),
      tag = first.headers.get('x-ssal-version')!;
    assert.ok(tag);
    const data = await first.json();
    assert.equal(data.jobs.length, 21);
    assert.equal(data.historyPage.pages, 2);
    assert.ok(data.jobs.some((j: Job) => j.id === active.id));
    const next = await read(tag);
    // A time bucket boundary may invalidate the validator.
    const stableTag = next.headers.get('x-ssal-version')!;
    assert.equal((await read(stableTag)).status, 204);
    active.note = '수정된 안내';
    app.store.saveJob(active);
    const response = await read(stableTag);
    assert.equal(response.headers.get('x-ssal-partial'), '1');
    const delta = await response.json();
    assert.equal(delta.events, undefined);
    assert.equal(delta.jobs.find((j: Job) => j.id === active.id).note, active.note);
    const page = await ui.newPage();
    await page.goto(app.origin);
    await page.locator('#runs > details > summary').click();
    await page.locator('#history-next').click();
    await page.locator('#job-' + oldest.id).waitFor({ state: 'attached' });
    assert.equal(await page.locator('#jobs article.job').count(), 1);
    assert.equal(await page.locator('#active-jobs #job-' + active.id).count(), 1);
    await page.locator('#history-prev').click();
    await page.locator('#job-' + oldest.id).waitFor({ state: 'detached' });
    assert.equal(await page.locator('#jobs article.job').count(), 20);
  } finally {
    await ui.close();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a hidden dashboard suspends polling and refreshes immediately when shown', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ssal-hidden-'));
  const app = await createApp({ dir, port: 0, headless: true });
  app.scheduler.stop();
  const ui = await chromium.launch();
  try {
    const job = waitingJob(app);
    const page = await ui.newPage();
    let reads = 0;
    page.on('request', (r) => {
      if (r.url() === app.origin + '/api/state') reads++;
    });
    await page.goto(app.origin);
    await page.locator('#job-' + job.id).waitFor({ state: 'attached' });
    await page.evaluate(
      "Object.defineProperty(document,'hidden',{configurable:true,value:true});document.dispatchEvent(new Event('visibilitychange'))",
    );
    const before = reads;
    await app.runner.pause(job.id, true);
    await page.waitForTimeout(2250);
    assert.equal(reads, before);
    await page.evaluate(
      "delete document.hidden;document.dispatchEvent(new Event('visibilitychange'))",
    );
    await page.locator('#jobs #job-' + job.id).waitFor({ state: 'attached', timeout: 5000 });
    assert.ok(reads > before);
  } finally {
    await ui.close();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
