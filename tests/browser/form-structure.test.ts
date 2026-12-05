import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium, type Page } from 'playwright';
import {
  inspectForm,
  applyAnswers,
  advanceForm,
  moaformSnapshot,
  formValuesHash,
} from '../../src/forms.js';
import {
  createAutonomy,
  syntheticSettings,
  resolveAnswer,
  otherTextCondition,
} from '../../src/autonomy.js';
import { ServiceError } from '../../src/auth.js';
import { errorNotice } from '../../src/job-notice.js';

test('Naver short answers enforce the widget limit before filling and return oversized approvals to review', async () => {
  const firstSentence = '가'.repeat(46) + '.';
  const original = firstSentence + ' ' + '나'.repeat(71) + '.';
  const html =
    '<label>다음 주제 제안<textarea class="nsv_survey_question_short_answer nsv_survey_question_input_text" oninput="this.value=this.value.slice(0,100)"></textarea></label><button>제출</button>';
  await fixture(
    html,
    async (page) => {
      const control = page.locator('textarea');
      await control.fill(original);
      assert.equal(await control.inputValue(), original.slice(0, 100));
      const { view } = await inspectForm(page);
      const q = view.questions[0]!;
      assert.equal(q.maxLength, 100);
      const a = createAutonomy(syntheticSettings, new URL(page.url()).origin);
      a.overrides[q.signature] = [original];
      const result = resolveAnswer(q, undefined, a, [], '');
      assert.equal(result.answer, undefined);
      assert.deepEqual(result.recommendation, [firstSentence]);
      assert.deepEqual(a.overrides[q.signature], [original]);
      const apply = (value: string) =>
        applyAnswers(
          page,
          view,
          new Map([[q.id, [value]]]),
          () => {},
          new AbortController().signal,
        );
      await assert.rejects(apply(original), /invalid_form_answer/);
      await apply(firstSentence);
      assert.equal(await control.inputValue(), firstSentence);
      await control.evaluate((e) => e.setAttribute('maxlength', '24'));
      assert.equal((await inspectForm(page)).view.questions[0]!.maxLength, 24);
      await control.evaluate((e) => {
        e.removeAttribute('maxlength');
        e.classList.remove('nsv_survey_question_short_answer');
      });
      assert.equal((await inspectForm(page)).view.questions[0]!.maxLength, undefined);
    },
    'https://form.naver.com/response/synthetic',
  );
  await fixture(html, async (page) => {
    assert.equal((await inspectForm(page)).view.questions[0]!.maxLength, undefined);
  });
});

async function fixture(
  html: string,
  run: (page: Page) => Promise<void>,
  url = 'https://example.org/event',
) {
  const b = await chromium.launch();
  try {
    const p = await b.newPage();
    await p.route(new URL(url).origin + '/**', (r) =>
      r.fulfill({ contentType: 'text/html; charset=utf-8', body: html }),
    );
    await p.goto(url);
    await run(p);
  } finally {
    await b.close();
  }
}
const signal = () => new AbortController().signal;

test('Naver exact-choice validation appears and clears during a batch without changing its definition', async () =>
  fixture(
    `<form><label>앞 문항<input name="first"></label><div role="group">
    <strong role="heading">관심 분야 (최대 3개)</strong>
    <p class="nsv_survey_question_guide">3개만 선택 가능</p>
    ${['A', 'B', 'C', 'D'].map((value) => `<label><input type="checkbox" name="choices" value="${value}">${value}</label>`).join('')}
    <p id="nsv-survey-question-guide-alert-1" class="nsv_survey_question_guide nsv_survey_question_guide_alert" hidden>3개만 선택 가능합니다.</p>
    </div><button>제출</button></form><script>
    document.querySelector('form').onsubmit=e=>e.preventDefault();
    document.querySelectorAll('[name=choices]').forEach(input=>input.onchange=()=>{
      document.querySelector('.nsv_survey_question_guide_alert').hidden=document.querySelectorAll('[name=choices]:checked').length===3;
    });</script>`,
    async (page) => {
      const { view } = await inspectForm(page);
      const q = view.questions[1]!;
      assert.equal(q.minChoices, 3);
      assert.equal(q.maxChoices, 3);
      let fields = 0;
      await applyAnswers(
        page,
        view,
        new Map([
          [view.questions[0]!.id, ['fixture']],
          [q.id, ['A', 'B', 'C']],
        ]),
        () => fields++,
        signal(),
      );
      assert.equal(fields, 2);
      assert.equal((await inspectForm(page)).view.fingerprint, view.fingerprint);
      assert.equal(await page.locator('input:checked').count(), 3);
      await page.getByLabel('A', { exact: true }).uncheck();
      assert.equal((await inspectForm(page)).view.fingerprint, view.fingerprint);
      await applyAnswers(page, view, new Map([[q.id, ['A', 'B', 'C']]]), () => {}, signal());
      assert.equal(await page.locator('.nsv_survey_question_guide_alert').isVisible(), false);
      await assert.rejects(
        applyAnswers(page, view, new Map([[q.id, ['A']]]), () => {}, signal()),
        /invalid_form_answer/,
      );
      assert.equal(
        await page.locator('input:checked').count(),
        3,
        'bad counts are rejected before input',
      );
      await page.locator('.nsv_survey_question_guide_alert').evaluate((el) => {
        el.removeAttribute('hidden');
        el.textContent = '개인정보를 다른 수신자에게 제공하며 2년 보관합니다.';
      });
      await assert.rejects(
        applyAnswers(page, view, new Map([[q.id, ['A', 'B', 'C']]]), () => {}, signal()),
        /form_structure_changed/,
      );
    },
    'https://form.naver.com/response/syntheticChoice',
  ));

test('Naver choice constraints and only exact prior validation signatures reuse valid explicit answers', async () =>
  fixture(
    `<div role="group"><strong role="heading">선호 (최대 2개)</strong><p class="nsv_survey_question_guide">3개만 선택 가능</p>${['A', 'B', 'C', 'D'].map((v) => `<label><input type="checkbox" name="c">${v}</label>`).join('')}</div>`,
    async (page) => {
      const { resolveAnswer, createAutonomy, syntheticSettings, hash } =
        await import('../../src/autonomy.js');
      const { view } = await inspectForm(page);
      const q = view.questions[0]!;
      assert.equal(q.minChoices, 3);
      assert.equal(
        q.maxChoices,
        3,
        'rendered provider constraint takes precedence over author title',
      );
      const oldSignature = hash({
        label: q.label,
        description: q.description + ' 3개만 선택 가능합니다.',
        kind: q.kind,
        options: q.options.map((o) => o.label),
      });
      assert.deepEqual(q.legacySignatures, [oldSignature]);
      const state = createAutonomy(syntheticSettings, 'https://form.naver.com');
      state.overrides[q.signature] = ['A'];
      state.overrides[oldSignature] = ['A', 'B', 'C'];
      assert.deepEqual(resolveAnswer(q, undefined, state, [], '').answer, ['A', 'B', 'C']);
      state.overrides[q.signature] = ['B', 'C', 'D'];
      assert.deepEqual(resolveAnswer(q, undefined, state, [], '').answer, ['B', 'C', 'D']);
      state.overrides[q.signature] = ['A'];
      assert.equal(
        resolveAnswer({ ...q, label: '개인정보 동의' }, undefined, state, [], '').answer,
        undefined,
      );
      await page
        .locator('.nsv_survey_question_guide')
        .evaluate((el) => (el.textContent = '최대 1개 선택 가능'));
      const changed = (await inspectForm(page)).view;
      assert.equal(changed.questions[0]!.maxChoices, 1);
      assert.equal(changed.questions[0]!.minChoices, undefined);
      assert.notEqual(changed.fingerprint, view.fingerprint);
    },
    'https://form.naver.com/response/syntheticConstraint',
  ));

test('Google dropdown opens visible choices, rebinds, verifies selection and binds other text without submitting', async () =>
  fixture(
    `<style>[role=listbox][aria-expanded=false] [role=option]:not([aria-selected=true]){display:none}[role=listbox][aria-expanded=true] [jsname=d9BH4c]{display:none}[role=listbox][aria-expanded=false] .popup{display:none}</style>
  <form><div role="listitem"><div role="heading" id="region">거주지역 *</div><p>현재 거주 시도를 선택하세요.</p>
  <div role="listbox" jsname="W85ice" aria-labelledby="region" aria-required="true" aria-expanded="false"><div jsname="d9BH4c">${['', '서울', '경기'].map((s, i) => `<div role="option" data-value="${s}" aria-selected="${i === 0}">${s || '선택'}</div>`).join('')}</div><div class="popup"></div></div></div>
  <div role="listitem"><div role="heading" id="route">알게 된 경로 *</div><div role="list" aria-labelledby="route"><div role="listitem"><div role="checkbox" aria-label="기타:" aria-checked="false">기타:</div><input aria-label="기타 응답"></div></div></div><button type="submit">제출</button></form>
  <script>window.posts=0;document.querySelector('form').onsubmit=e=>{e.preventDefault();window.posts++};const list=document.querySelector('[role=listbox]');list.onclick=e=>{if(list.getAttribute('aria-expanded')==='false'){list.querySelector('.popup').innerHTML=list.querySelector('[jsname=d9BH4c]').innerHTML;list.setAttribute('aria-expanded','true')}else if(e.target.matches('[role=option]')){const text=e.target.textContent;list.querySelectorAll('[jsname=d9BH4c] [role=option]').forEach(o=>o.setAttribute('aria-selected',String(o.textContent===text)));list.setAttribute('aria-expanded','false')}};</script>`,
    async (page) => {
      const { view } = await inspectForm(page);
      const region = view.questions.find((q) => q.label === '거주지역 *')!;
      assert.deepEqual(
        region.options.map((o) => o.label),
        ['서울', '경기'],
      );
      const other = view.questions.find((q) => q.kind === 'text')!;
      const parent = view.questions.find((q) => q.kind === 'checkbox')!;
      assert.deepEqual(otherTextCondition(other, view.questions), {
        questionId: parent.id,
        optionId: '기타:',
      });
      const before = await formValuesHash(page);
      await applyAnswers(page, view, new Map([[region.id, ['경기']]]), () => {}, signal());
      assert.notEqual(await formValuesHash(page), before);
      assert.equal((await inspectForm(page)).view.fingerprint, view.fingerprint);
      assert.deepEqual(
        (await moaformSnapshot(page))[0]!.fields.find((f) => f.label === region.label)?.value,
        ['경기'],
      );
      assert.equal(await page.evaluate(() => (window as any).posts), 0);
      await page
        .locator('[jsname=d9BH4c] [data-value=서울]')
        .evaluate((e) => (e.textContent = '새 선택지'));
      await assert.rejects(
        applyAnswers(page, view, new Map([[region.id, ['경기']]]), () => {}, signal()),
        /form_structure_changed/,
      );
    },
    'https://docs.google.com/forms/d/e/fixture_google_dropdown/viewform',
  ));

test('Google loading choices settle before inspection instead of producing empty duplicate questions', async () =>
  fixture(
    '<form><div role="radiogroup" aria-label="질문"><div role="radio" aria-disabled="true" aria-checked="false">가</div><div role="radio" aria-disabled="true" aria-checked="false">나</div></div></form><script>setTimeout(()=>document.querySelectorAll("[role=radio]").forEach(e=>e.setAttribute("aria-disabled","false")),150)</script>',
    async (page) => {
      const { view } = await inspectForm(page);
      assert.equal(view.questions.length, 1);
      assert.equal(view.questions[0]!.options.length, 2);
    },
    'https://docs.google.com/forms/d/e/fixture_google_loading/viewform',
  ));

for (const mode of [
  'delayed',
  'already-open',
  'changed',
  'duplicate',
  'never-opens',
  'selection-not-applied',
] as const) {
  test(`Google dropdown ${mode}: wait for the menu, preserve identity and never repeat an opening click`, async () =>
    fixture(
      `<style>[jsname=d9BH4c] [role=option]:not([aria-selected=true]){display:none}.popup{display:none}[aria-expanded=true] .popup{display:block}[aria-expanded=true] [jsname=d9BH4c]{display:none}</style>
      <form><div role="listitem"><h3 id="region">거주지역</h3>
      <div role="listbox" jsname="W85ice" aria-labelledby="region" aria-expanded="false"><div jsname="d9BH4c">${['', '서울', '경기'].map((s, i) => `<div role="option" data-value="${s}" aria-selected="${i === 0}">${s || '선택'}</div>`).join('')}</div><div class="popup"></div></div><div role="alert" jsname="Rfh2Tc"></div></div><button>제출</button></form>
      <script>
      window.openClicks=0;window.optionClicks=0;window.posts=0;
      const mode=${JSON.stringify(mode)}, list=document.querySelector('[role=listbox]'), popup=list.querySelector('.popup');
      function open(){
        popup.innerHTML=list.querySelector('[jsname=d9BH4c]').innerHTML;
        list.querySelector('[jsname=d9BH4c]').setAttribute('aria-hidden','true');
        list.querySelectorAll('[jsname=d9BH4c] [data-value]').forEach(o=>o.removeAttribute('role'));
        if(mode==='changed')document.querySelector('#region').textContent='배송 희망 지역';
        if(mode==='duplicate')popup.append(popup.querySelector('[data-value="경기"]').cloneNode(true));
        list.setAttribute('aria-expanded','true');
      }
      if(mode==='already-open')open();
      list.onclick=e=>{
        if(list.getAttribute('aria-expanded')!=='true'){
          window.openClicks++;
          if(mode!=='never-opens')setTimeout(open,180);
        }else if(e.target.closest('.popup [role=option]')){
          window.optionClicks++;
          const text=e.target.textContent;
          document.querySelector('[role=alert]').textContent='필수 질문입니다.';
          if(mode!=='selection-not-applied')setTimeout(()=>{
            list.querySelectorAll('[jsname=d9BH4c] [data-value]').forEach(o=>{o.setAttribute('aria-selected',String(o.textContent===text));o.setAttribute('role','option')});
            list.querySelector('[jsname=d9BH4c]').removeAttribute('aria-hidden');
            list.setAttribute('aria-expanded','false');
            setTimeout(()=>document.querySelector('[role=alert]').textContent='',50);
          },120);
        }
      };
      document.querySelector('form').onsubmit=e=>{e.preventDefault();window.posts++};
      </script>`,
      async (page) => {
        const { view } = await inspectForm(page);
        let fields = 0;
        const run = () =>
          applyAnswers(
            page,
            view,
            new Map([[view.questions[0]!.id, ['경기']]]),
            () => fields++,
            signal(),
          );
        if (mode === 'delayed' || mode === 'already-open') {
          await run();
          assert.equal(fields, 1);
          // A resume with the same verified selection does not toggle it back.
          await run();
          assert.equal(await page.evaluate(() => (window as any).optionClicks), 1);
        } else {
          await assert.rejects(run, {
            code:
              mode === 'changed'
                ? 'form_structure_changed'
                : mode === 'duplicate'
                  ? 'ambiguous_form_options'
                  : mode === 'selection-not-applied'
                    ? 'field_verification_failed'
                    : 'form_controls_not_ready',
          });
          assert.equal(fields, 0);
          assert.equal(
            await page.evaluate(() => (window as any).optionClicks),
            mode === 'selection-not-applied' ? 1 : 0,
          );
        }
        assert.equal(
          await page.evaluate(() => (window as any).openClicks),
          mode === 'already-open' ? 0 : 1,
        );
        assert.equal(await page.evaluate(() => (window as any).posts), 0);
      },
      'https://docs.google.com/forms/d/e/fixture_delayed_dropdown/viewform',
    ));
}

test('nested checkbox option listitems bind to their labelled question list and preserve separate groups', async () =>
  fixture(
    `<form>${['처음 알게 된 경로', '더 필요한 서비스']
      .map(
        (title, i) =>
          `<div role="listitem"><div role="heading" id="title${i}">${title} *</div>
    <div role="list" aria-labelledby="title${i}" aria-required="true">${['홈페이지', '기타']
      .map(
        (label) =>
          `<div role="listitem"><div role="checkbox" aria-label="${label}" aria-checked="false" tabindex="0">${label}</div></div>`,
      )
      .join('')}</div></div>`,
      )
      .join('')}
    <button type="submit">제출</button></form><script>document.querySelectorAll('[role=checkbox]').forEach(c=>c.onclick=()=>c.setAttribute('aria-checked',String(c.getAttribute('aria-checked')!=='true')))</script>`,
    async (page) => {
      const { view } = await inspectForm(page);
      assert.equal(view.questions.length, 2);
      assert.deepEqual(
        view.questions.map((q) => q.label),
        ['처음 알게 된 경로 *', '더 필요한 서비스 *'],
      );
      assert.ok(view.questions.every((q) => q.required && q.multiple));
      await applyAnswers(
        page,
        view,
        new Map([
          [view.questions[0]!.id, ['홈페이지', '기타']],
          [view.questions[1]!.id, ['기타']],
        ]),
        () => {},
        signal(),
      );
      assert.deepEqual(
        await page
          .locator('[role=checkbox]')
          .evaluateAll((els) => els.map((c) => c.getAttribute('aria-checked'))),
        ['true', 'true', 'false', 'true'],
      );
      assert.equal((await inspectForm(page)).view.fingerprint, view.fingerprint);
      await page.locator('#title0').evaluate((el) => (el.textContent = '다른 질문'));
      await assert.rejects(
        applyAnswers(
          page,
          view,
          new Map([[view.questions[0]!.id, ['홈페이지']]]),
          () => {},
          signal(),
        ),
        /form_structure_changed/,
      );
    },
  ));

test('unlabelled option lists fail with a bounded technical code without borrowing an unrelated heading', async () =>
  fixture(
    '<form><h1>다른 질문</h1><div role="list"><div role="listitem"><div role="checkbox" aria-checked="false">선택지</div></div></div></form>',
    async (page) => {
      await assert.rejects(inspectForm(page), (error: unknown) => {
        assert.ok(error instanceof ServiceError);
        assert.equal(error.code, 'unlabelled_custom_choice');
        const notice = errorNotice(error, 'form_inspection');
        assert.equal(notice.category, 'technical');
        assert.match(notice.reason, /질문 제목/);
        assert.ok(!JSON.stringify(notice).includes('다른 질문'));
        return true;
      });
    },
  ));
const scales = ['정보를 찾기 편한가요?', '디자인에 만족하시나요?']
  .map(
    (label, i) =>
      `<dl><dt><span>${label}</span></dt><dd><ul>${['매우만족', '만족', '보통']
        .map(
          (answer, n) =>
            `<li><input type="radio" name="rating${i}" id="r${i}-${n === 2 ? 1 : n}" value="${n}"><label for="r${i}-${n}">${answer}</label></li>`,
        )
        .join('')}</ul></dd></dl>`,
  )
  .join('');

test('legacy definition lists distinguish identical scales and broken label IDs; bounded phone parts fill once', async () =>
  fixture(
    `<form>${scales}<dl><dt>홈페이지 개선 의견</dt><textarea title="개선사항"></textarea></dl>
    <fieldset><li><label for="name">이름</label><input id="name"></li>
    <li><label for="p1">휴대폰번호</label><input id="p1" maxlength="3"> - <input id="p2" maxlength="4"> - <input id="p3" maxlength="4"><input type="hidden" name="phone"></li></fieldset>
    <button type="submit">제출</button></form>`,
    async (page) => {
      const { view } = await inspectForm(page);
      assert.equal(view.questions.length, 7);
      assert.deepEqual(
        view.questions.slice(0, 2).map((q) => q.label),
        ['정보를 찾기 편한가요?', '디자인에 만족하시나요?'],
      );
      assert.deepEqual(
        view.questions[0]!.options.map((o) => o.label),
        ['매우만족', '만족', '보통'],
      );
      const state = createAutonomy(syntheticSettings, 'https://example.org');
      const answers = new Map(
        view.questions
          .filter((q) => /휴대폰/.test(q.label))
          .map((q) => [q.id, resolveAnswer(q, undefined, state, [], '').answer!]),
      );
      assert.equal(answers.size, 3);
      assert.deepEqual([...answers.values()], [['010'], ['0000'], ['0000']]);
      answers.set(view.questions[0]!.id, ['만족']);
      answers.set(view.questions[1]!.id, ['보통']);
      await applyAnswers(page, view, answers, () => {}, signal());
      assert.equal(await page.locator('#p1').inputValue(), '010');
      assert.equal(await page.locator('#p2').inputValue(), '0000');
      assert.equal(await page.locator('[name=rating1]:checked').getAttribute('value'), '2');
      assert.match(JSON.stringify(await moaformSnapshot(page)), /세 번째 4자리/);
      assert.equal((await inspectForm(page)).view.fingerprint, view.fingerprint);
    },
  ));

test('normal input hides placeholder, adds clear button and inserts hidden controls without invalidating or misbinding answers', async () =>
  fixture(
    `<form action="/submit"><div role="listitem"><div role="heading">이름</div><input aria-label="이름"><span aria-hidden="true">내 답변</span><output></output></div>
  <div role="listitem"><div role="heading">개인정보 동의</div><p class="notice">받는 자: 예시기관. 이름을 경품 발송에 이용, 7일 보관.</p>
  <div role="radiogroup" aria-label="개인정보 동의"><div role="radio" aria-label="동의" aria-checked="false">동의</div><div role="radio" aria-label="미동의" aria-checked="false">미동의</div></div></div><button type="submit">제출</button></form>
  <script>window.posts=0;document.querySelector('form').onsubmit=e=>{e.preventDefault();window.posts++};
  document.querySelector('input').oninput=e=>{document.querySelector('span').style.display='none';document.querySelector('output').textContent=e.target.value;document.querySelector('form').insertAdjacentHTML('afterbegin','<input type="hidden"><button type="button">선택 해제</button>');};
  document.querySelectorAll('[role=radio]').forEach(el=>el.onclick=()=>{el.parentElement.querySelectorAll('[role=radio]').forEach(c=>c.setAttribute('aria-checked',String(c===el)));document.body.insertAdjacentHTML('afterbegin','<div role="radio" style="display:none"></div>')});</script>`,
    async (page) => {
      const { view } = await inspectForm(page);
      assert.match(view.questions[1]!.description!, /예시기관.*7일/);
      const answers = new Map([
        [view.questions[0]!.id, ['가상 참가자']],
        [view.questions[1]!.id, ['동의']],
      ]);
      await applyAnswers(page, view, answers, () => {}, signal());
      assert.equal((await inspectForm(page)).view.fingerprint, view.fingerprint);
      assert.equal(await page.locator('[aria-label=동의]').getAttribute('aria-checked'), 'true');
      assert.doesNotMatch(JSON.stringify((await inspectForm(page)).view), /가상 참가자/);
      await advanceForm(page, view, view.buttons[0]!.id, signal());
      assert.equal(await page.evaluate(() => (window as any).posts), 1);
      await page
        .locator('.notice')
        .evaluate((el) => (el.textContent = '받는 자: 다른 회사. 영구 보관.'));
      await assert.rejects(
        applyAnswers(page, view, answers, () => {}, signal()),
        /form_structure_changed/,
      );
      await assert.rejects(
        advanceForm(page, view, view.buttons[0]!.id, signal()),
        /form_structure_changed/,
      );
      assert.equal(await page.evaluate(() => (window as any).posts), 1);
    },
  ));

test('real question, option, validation, destination changes still invalidate a batch', async () => {
  for (const mutation of [
    "document.querySelector('legend').textContent='새 질문'",
    "document.querySelector('label').lastChild.textContent='새 선택지'",
    "document.querySelector('input').value='changed-wire-value'",
    "document.querySelector('input').required=true",
    "document.querySelector('form').action='/different'",
    "document.querySelector('form').target='_blank'",
  ])
    await fixture(
      '<form action="/submit"><fieldset><legend>평가</legend><label><input type="radio" name="r" value="yes">만족</label></fieldset><button>제출</button></form>',
      async (page) => {
        const { view } = await inspectForm(page);
        await page.evaluate(mutation);
        await assert.rejects(
          applyAnswers(
            page,
            view,
            new Map([[view.questions[0]!.id, ['만족']]]),
            () => {},
            signal(),
          ),
          /form_structure_changed/,
        );
      },
    );
});

test('genuinely ambiguous repeated groups remain blocked instead of receiving positional identities', async () =>
  fixture(
    '<form><label><input type="radio" name="a">만족</label><label><input type="radio" name="b">만족</label></form>',
    async (page) => {
      await assert.rejects(inspectForm(page), /ambiguous_form_questions/);
    },
  ));

test('visible local image participation control is clickable once; handler or destination change invalidates it', async () =>
  fixture(
    '<label>이름<input></label><a href="#this" onclick="window.posts=(window.posts||0)+1"><img alt="참여하기" src="data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%22100%22 height=%2250%22/%3E"></a><a href="https://elsewhere.invalid" onclick="window.posts=100">참여하기</a>',
    async (page) => {
      const { view } = await inspectForm(page);
      assert.equal(view.buttons.length, 1);
      await advanceForm(page, view, view.buttons[0]!.id, signal());
      assert.equal(await page.evaluate(() => (window as any).posts), 1);
      await page
        .locator('a')
        .first()
        .evaluate((el) => el.setAttribute('onclick', 'window.posts=200'));
      await assert.rejects(
        advanceForm(page, view, view.buttons[0]!.id, signal()),
        /form_structure_changed/,
      );
    },
  ));
