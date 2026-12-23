import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { Browser } from '../../src/browser.js';
import { holdLocalForm, releaseLocalForm } from '../../src/local-form.js';

test('manual popup reads pass URL checks, while ambiguous writes, private addresses and review stay blocked', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ssal-popup-'));
  const received: string[] = [];
  const server = createServer((req, res) => {
    received.push(req.method + ' ' + req.url);
    res.setHeader('Content-Type', 'text/html');
    res.end('<title>view</title>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = 'http://127.0.0.1:' + address.port;
  const b = new Browser(dir, origin, true);
  try {
    await b.open();
    const page = b.page!;
    const open = async (path: string, post = false) => {
      await page.setContent(
        post
          ? '<form action="' +
              origin +
              path +
              '" target="_blank" method="post"><input name="name" value="secret"><button>open</button></form>'
          : '<a href="' + new URL(path, origin).href + '" target="_blank">open</a>',
      );
      const [popup] = await Promise.all([
        page.waitForEvent('popup', { timeout: 20000 }),
        page.click('a,button', { timeout: 15000 }),
      ]);
      await popup.waitForLoadState('domcontentloaded', { timeout: 15000 });
      const title = await popup.title();
      await popup.close();
      return title;
    };
    assert.equal(await open('/demo/view?menuNo=123'), 'view');
    assert.equal(b.info().lastBlock, undefined);
    await open('/demo/send', true);
    assert.match(b.info().lastBlock!.reason, /새 탭/);
    await open('/demo/send?name=secret');
    assert.doesNotMatch(JSON.stringify(b.info().lastBlock), /secret|send/);
    await open('/private');
    assert.match(b.info().lastBlock!.reason, /포트/);
    await open('http://127.0.0.1/private');
    assert.match(b.info().lastBlock!.reason, /내부 네트워크/);
    b.setManual(false);
    await open('/demo/agent');
    assert.match(b.info().lastBlock!.reason, /새 탭/);
    b.setManual(true);
    await holdLocalForm(page);
    await open('/demo/leak');
    assert.match(b.info().lastBlock!.reason, /응모창/);
    await releaseLocalForm(page);
    assert.deepEqual(
      received.filter((x) => !x.includes('favicon')),
      ['GET /demo/view?menuNo=123'],
    );
  } finally {
    await b.close();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
