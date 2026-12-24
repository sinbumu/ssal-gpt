import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Browser } from '../../src/browser.js';
import { createApp } from '../../src/server.js';
import { discoveryState } from '../../src/discovery.js';
import { Runner } from '../../src/runner.js';
import type { Job } from '../../src/store.js';
import type { ModelClient } from '../../src/model.js';
import type { ObservationDiagnostic } from '../../src/job-notice.js';

async function fixture(
  run: (
    browser: Browser,
    rows: ObservationDiagnostic[],
    controller: AbortController,
    visits: string[],
  ) => Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), 'ssal-observe-recovery-'));
  const browser = new Browser(dir, undefined, true);
  const rows: ObservationDiagnostic[] = [],
    controller = new AbortController(),
    visits: string[] = [];
  try {
    await browser.open();
    browser.setManual(false);
    browser.setReadOnlyMode(true);
    browser.observationContext = { signal: controller.signal, report: (d) => rows.push(d) };
    await browser.context!.route('https://example.org/**', async (r) => {
      visits.push(r.request().method() + ' ' + r.request().url());
      assert.equal(r.request().method(), 'GET');
      await r.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: `<h1>${new URL(r.request().url()).pathname}</h1><a href="/destination">Read source</a>`,
      });
    });
    await browser.navigate('https://example.org/before');
    await run(browser, rows, controller, visits);
  } finally {
    await browser.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('actual navigation during screenshot discards mixed observation and reads the same tab again', async () =>
  fixture(async (browser, rows, _c, visits) => {
    const page = browser.page!,
      screenshot = page.screenshot.bind(page);
    let first = true;
    page.screenshot = async (options) => {
      if (first) {
        first = false;
        await page.goto('https://example.org/after');
      }
      return screenshot(options);
    };
    const o = await browser.observe();
    assert.equal(o.url, 'https://example.org/after');
    assert.match(o.text, /after/);
    assert.doesNotMatch(o.text, /before/);
    assert.deepEqual(
      rows.map((r) => r.outcome),
      ['retrying', 'recovered'],
    );
    assert.equal(rows[0].code, 'observation_navigation_changed');
    assert.equal(rows[0].stage, 'finalize');
    assert.equal(visits.length, 2, 'recovery does not reload or navigate');
    await browser.assertFresh(o.id, 'navigate');
  }));

test('real execution context destruction during observation recovers without replaying an action', async () =>
  fixture(async (browser, rows) => {
    const page = browser.page!,
      evaluate = page.evaluate.bind(page);
    let first = true;
    page.evaluate = (async (...args: any[]) => {
      if (first) {
        first = false;
        let started!: () => void;
        const ready = new Promise<void>((r) => (started = r));
        await page.exposeFunction('evaluationStarted', started);
        const result = evaluate(async () => {
          await (window as any).evaluationStarted();
          return new Promise((r) => setTimeout(r, 10_000));
        });
        const rejected = assert.rejects(result, /Execution context was destroyed/);
        await ready;
        await page.goto('https://example.org/after');
        await rejected;
        // Preserve the actual Playwright exception for the production handler.
        return result;
      }
      return (evaluate as any)(...args);
    }) as typeof page.evaluate;
    const o = await browser.observe();
    assert.match(o.url, /after$/);
    assert.equal(rows[0].code, 'observation_navigation_changed');
    assert.equal(rows.at(-1)?.outcome, 'recovered');
  }));

test('continuously redirecting document stops after exactly two retries; abort interrupts the wait', async () => {
  await fixture(async (browser, rows, _c, visits) => {
    const page = browser.page!,
      screenshot = page.screenshot.bind(page);
    let n = 0;
    page.screenshot = async (options) => {
      await page.goto('https://example.org/change-' + ++n);
      return screenshot(options);
    };
    await assert.rejects(browser.observe(), { code: 'browser_observation_unstable' });
    assert.deepEqual(
      rows.map((r) => r.outcome),
      ['retrying', 'retrying', 'stopped'],
    );
    assert.equal(visits.length, 4);
    await assert.rejects(browser.assertFresh('old', 'click'), { code: 'stale_observation' });
  });
  await fixture(async (browser, rows, controller, visits) => {
    await browser.page!.evaluate(() => document.body.remove());
    browser.observationContext!.report = (d) => {
      rows.push(d);
      controller.abort();
    };
    await assert.rejects(browser.observe(), { name: 'AbortError' });
    assert.equal(rows.length, 1);
    assert.equal(visits.length, 1);
  });
});

test('login and closed tab are not treated as transient navigation failures', async () =>
  fixture(async (browser, rows) => {
    await browser.navigate('https://example.org/login');
    await assert.rejects(browser.observe(), { code: 'needs_login_manual' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].outcome, 'stopped');
    await browser.navigate('https://example.org/before');
    const page = browser.page!,
      screenshot = page.screenshot.bind(page);
    page.screenshot = async (options) => {
      const image = await screenshot(options);
      await page.close();
      return image;
    };
    await assert.rejects(browser.observe(), { code: 'browser_closed' });
    assert.equal(rows.length, 2);
    assert.equal(rows[1].code, 'browser_closed');
  }));

test('runner skips an unstable read source and continues inside the original decision budget', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ssal-run-recovery-'));
  const app = await createApp({ dir, port: 0, headless: true });
  app.scheduler.stop();
  try {
    await app.browser.open();
    await app.browser.context!.route('**/*', (r) => r.abort());
    await app.browser.context!.route('https://example.org/**', (r) =>
      r.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: '<h1>Public source</h1><a href="/event-unstable">이벤트 1</a><a href="/event-stable">이벤트 2</a>',
      }),
    );
    const page = app.browser.page!,
      screenshot = page.screenshot.bind(page);
    page.screenshot = async (options) => {
      if (page.url().includes('/event-unstable')) await page.reload();
      return screenshot(options);
    };
    const j: Job = {
      id: randomUUID(),
      kind: 'discover',
      goal: 'fixture',
      provider: { kind: 'api', model: 'fixture' },
      startUrl: 'https://example.org/start',
      status: 'queued',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      candidateLimit: 1,
      maxSteps: 3,
      steps: 0,
      inputTokens: 0,
      outputTokens: 0,
      note: '',
      uncertain: false,
      allowedOrigins: ['https://example.org'],
      approvedTexts: [],
      history: [],
    };
    discoveryState(j).blockedEngines = ['google', 'naver'];
    let calls = 0;
    const model: ModelClient = {
      async decide(_p, _i, ctx: any) {
        calls++;
        return {
          step: {
            observationId: ctx.observation.id,
            action: calls === 1 ? 'navigate' : 'done',
            url: calls === 1 ? 'https://example.org/event-unstable' : undefined,
            reason: 'fixture',
          },
          inputTokens: 1,
          outputTokens: 1,
        };
      },
    };
    app.store.saveJob(j);
    const runner = new Runner(app.store, app.browser, model, app.origin);
    runner.start(j.id);
    await runner.finished();
    const result = app.store.job(j.id)!;
    assert.equal(result.status, 'completed');
    assert.equal(result.maxSteps, 3);
    assert.equal(calls, 2, 'observation recovery consumes no extra model calls');
    assert.equal(result.discovery?.switches, 1);
    assert.equal(result.currentUrl, 'https://example.org/event-stable');
    assert.equal(result.observationDiagnostics?.filter((d) => d.outcome === 'retrying').length, 2);
    assert.equal(result.observationDiagnostics?.at(-1)?.outcome, 'stopped');
    assert.equal(result.stopReason, undefined);
    assert.equal(app.browser.observationContext, undefined);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('untouched form retries a reset once, but ordinary navigation and policy blocks do not retry', async () => {
  await fixture(async (browser, rows) => {
    const url = 'https://example.org/quiz?private=secret';
    let calls = 0;
    await browser.context!.route(url, (route) => {
      calls++;
      assert.equal(route.request().method(), 'GET');
      if (calls === 1) return route.abort('connectionreset');
      return route.fulfill({ body: '<h1>Quiz</h1>', contentType: 'text/html' });
    });
    await browser.page!.goto('about:blank');
    await browser.navigate(url, true);
    assert.equal(calls, 2);
    assert.deepEqual(
      rows.map((r) => r.outcome),
      ['retrying', 'recovered'],
    );
    assert.doesNotMatch(JSON.stringify(rows), /secret/);
    await browser.context!.route(url, (r) => {
      calls++;
      return r.abort('blockedbyclient');
    });
    await assert.rejects(browser.navigate(url, true), /browser_navigation_err_blocked_by_client/);
    assert.equal(calls, 3);
    await browser.context!.route(url, (r) => {
      calls++;
      return r.abort('connectionreset');
    });
    await assert.rejects(browser.navigate(url), /browser_navigation_failed/);
    assert.equal(calls, 4);
  });
});

test('screenshot timeout retries one masked read without navigation, then stops on persistent failure or takeover', async () =>
  fixture(async (browser, rows, _c, visits) => {
    const page = browser.page!,
      capture = page.screenshot.bind(page);
    const timeouts: number[] = [];
    const timeout = Object.assign(new Error('capture failed'), { name: 'TimeoutError' });
    page.screenshot = async (options) => {
      assert.ok(options?.mask?.length);
      timeouts.push(options!.timeout!);
      if (timeouts.length === 1) throw timeout;
      return capture(options);
    };
    assert.ok((await browser.observe()).image.length);
    assert.deepEqual(timeouts, [10000, 30000]);
    assert.deepEqual(
      rows.map((r) => r.outcome),
      ['retrying', 'recovered'],
    );
    let calls = 0;
    page.screenshot = async () => {
      calls++;
      throw timeout;
    };
    await assert.rejects(browser.observe(), /browser_screenshot_timeout/);
    assert.equal(calls, 2);
    page.screenshot = async () => {
      browser.setManual(true);
      throw timeout;
    };
    await assert.rejects(browser.observe(), /observation_target_changed/);
    assert.equal(visits.length, 1);
  }));

test('idle close eligibility requires one untouched completed dedicated page without forms', async () =>
  fixture(async (b) => {
    const p = b.page!;
    await b.selectJob('demo');
    b.setManual(true);
    const later = Date.now() + 31 * 60_000;
    assert.equal(await b.mayCloseIdle(later), false);
    await p.evaluate("Object.defineProperty(document, 'hasFocus', {value:()=>false}); void 0");
    await p.waitForTimeout(10);
    b.releaseCompletedJob('demo');
    assert.equal(await b.mayCloseIdle(), false);
    assert.equal(await b.mayCloseIdle(later), true);
    await p.evaluate(() => document.body.append(document.createElement('textarea')));
    assert.equal(await b.mayCloseIdle(later), false);
    await p.evaluate(() => document.querySelector('textarea')!.remove());
    await p.keyboard.press('ArrowDown');
    assert.equal(await b.mayCloseIdle(later), false);
    b.setManual(true);
    assert.equal(await b.mayCloseIdle(later), false);
  }));
