import { applyNativeFile, verifiedFileName, fileSurface } from './file-controls.js';
import type { Page } from 'playwright';
import {
  applyRank,
  applyPicker,
  rankOrder,
  rankLists,
  pickerContainer,
  type Upload,
} from './complex-controls.js';
import { microsoftFormId } from './microsoft-forms.js';
import { hash, validateAnswer, type Question } from './autonomy.js';
import { ServiceError } from './auth.js';
import { googleFormId, googleFormState } from './google-form-dom.js';

export type FormView = {
  url: string;
  fingerprint: string;
  inputFingerprint?: string;
  hasNumberedChoices?: boolean;
  questions: Question[];
  buttons: {
    id: string;
    label: string;
    action: string;
    form: number;
    reveals?: string;
    providerControl?:
      | 'naver-next'
      | 'naver-submit'
      | 'google-next'
      | 'google-submit'
      | 'microsoft-next'
      | 'microsoft-submit';
  }[];
  googlePage?: NonNullable<Awaited<ReturnType<typeof googleFormState>>>;
  dialog?: string;
  // Transient UI is diagnostic, never part of the question definition hash.
  ui?: { invalidFields: number; validationAlerts: number; busy: boolean };
};
type Binding = {
  indices: number[];
  optionValues: string[];
  custom?:
    | 'moa-radio'
    | 'notice'
    | 'aria-choice'
    | 'google-select'
    | 'rank'
    | 'picker'
    | 'ox-choice'
    | 'numbered-choice';
};
export const isMoaform = (page: Page) => new URL(page.url()).hostname === 'answer.moaform.com';
// Bind rendered controls only; never read provider-private response state.
export async function inspectForm(page: Page) {
  if (googleFormId(page.url())) {
    await page
      .waitForFunction(
        () => {
          const choices = [
            ...document.querySelectorAll('[role=radio],[role=checkbox],[role=listbox]'),
          ].filter((e) => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden');
          const options = choices.filter((e) => e.matches('[role=radio],[role=checkbox]'));
          const readiness = options.length ? options : choices;
          return (
            !readiness.length || readiness.some((e) => e.getAttribute('aria-disabled') !== 'true')
          );
        },
        undefined,
        { timeout: 3000 },
      )
      .catch(() => {
        throw new ServiceError('form_controls_not_ready');
      });
  }
  const pending = page.evaluate((microsoft: boolean) => {
    const moa = location.hostname === 'answer.moaform.com';
    const naver = location.hostname === 'form.naver.com' && /^\/response\//.test(location.pathname);
    const scope = {
      shown(el: Element) {
        const s = getComputedStyle(el);
        return !!el.getClientRects().length && s.display !== 'none' && s.visibility !== 'hidden';
      },
      dialogId(el: Element) {
        return `dialog-${[...document.querySelectorAll('dialog,[role=dialog]')].indexOf(el)}:${el.id}`;
      },
    };
    const dialogs = [
      ...document.querySelectorAll('dialog:modal,[role=dialog][aria-modal=true]'),
    ].filter(scope.shown);
    if (dialogs.length > 1) throw new Error('multiple_active_form_dialogs');
    const activeDialog = dialogs[0];
    const hiddenForms = [...document.querySelectorAll('dialog,[role=dialog]')].filter(
      (el) => !scope.shown(el) && el.querySelector('form input,form textarea,form select'),
    );
    const all = [
      ...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
        'input,textarea,select',
      ),
    ];
    const helpers = {
      visible(el: Element) {
        return (!activeDialog || activeDialog.contains(el)) && scope.shown(el);
      },
      label(el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement) {
        // Some legacy lists have duplicated/broken for/id pairs. A sole visible
        // label next to a sole choice still has an unambiguous rendered owner.
        const item = el.closest('li');
        const localLabels = item?.querySelectorAll('label');
        const localChoice =
          ['radio', 'checkbox'].includes(el.type) &&
          item?.querySelectorAll('input,textarea,select').length === 1 &&
          localLabels?.length === 1 &&
          helpers.visible(localLabels[0]!)
            ? localLabels[0]!.textContent?.trim()
            : '';
        return (
          el.getAttribute('aria-label') ||
          (el.getAttribute('aria-labelledby') || '')
            .split(' ')
            .map((id) => document.getElementById(id)?.textContent || '')
            .join(' ')
            .trim() ||
          localChoice ||
          (['checkbox', 'radio'].includes(el.type)
            ? el.closest(`[role=${el.type}]`)?.getAttribute('aria-label') ||
              el.closest(`[role=${el.type}]`)?.textContent?.trim()
            : '') ||
          [...(el.labels || [])].map((l) => l.textContent?.trim()).join(' ') ||
          el.getAttribute('placeholder') ||
          el.getAttribute('title') ||
          el.name
        );
      },
    };
    // Definition text excludes input values and control chrome. Keep visible
    // instructions/consent, including the outer question card, in the signature.
    const definitions = {
      validation(el: Element) {
        if (
          !naver ||
          !el.matches('p.nsv_survey_question_guide_alert[id^="nsv-survey-question-guide-alert-"]')
        )
          return false;
        const group = el.closest('[role=group]');
        const guide = group?.querySelector(
          '.nsv_survey_question_guide:not(.nsv_survey_question_guide_alert)',
        );
        const exact =
          guide && helpers.visible(guide)
            ? guide.textContent?.trim().match(/^(\d+)개만 선택 가능$/)?.[1]
            : undefined;
        return (
          !!exact &&
          el.textContent?.trim() === `${exact}개만 선택 가능합니다.` &&
          !!group?.querySelector('input[type=checkbox]') &&
          !el.querySelector('input,button,a')
        );
      },
      text(root: Element, fileChrome = false) {
        const parts: string[] = [];
        const nodes = {
          walk(node: Node) {
            if (
              node instanceof Element &&
              (!helpers.visible(node) ||
                definitions.validation(node) ||
                (fileChrome && /^\d+\s*\/\s*\d+$/.test(node.textContent?.trim() || '')) ||
                (location.hostname === 'docs.google.com' &&
                  /^\/forms\/d\//.test(location.pathname) &&
                  node.matches('[role=alert][jsname=Rfh2Tc]')) ||
                node.matches(
                  'input,textarea,select,output,button,[role=button],[role=listbox],script,style,[aria-hidden=true]',
                ))
            )
              return;
            if (node.nodeType === Node.TEXT_NODE) parts.push(node.textContent || '');
            else node.childNodes.forEach((child) => nodes.walk(child));
          },
        };
        nodes.walk(root);
        return parts.join(' ').replace(/\s+/g, ' ').trim();
      },
      material(root: Element | null | undefined | false) {
        if (!root || !helpers.visible(root) || root.matches('body,html,main,form')) return;
        const text = definitions.text(root);
        const links = [...root.querySelectorAll<HTMLAnchorElement>('a[href]')]
          .filter((a) => helpers.visible(a) && /^https?:/.test(a.href))
          .map((a) => ({ label: definitions.text(a).slice(0, 200), url: a.href }))
          .slice(0, 8);
        const imageAlts = [...root.querySelectorAll<HTMLImageElement>('img')]
          .filter(helpers.visible)
          .map((img) => img.alt.slice(0, 200))
          .slice(0, 8);
        return { text: text.slice(0, 6000), links, imageAlts, truncated: text.length > 6000 };
      },
    };
    const groups: {
      label: string;
      description: string;
      material?: Question['material'];
      kind: 'text' | 'radio' | 'checkbox' | 'select' | 'file' | 'rank';
      required: boolean;
      multiple: boolean;
      maxLength?: number;
      options: { label: string; value: string }[];
      indices: number[];
      form: number;
      choiceBounds?: { min?: number; max: number };
      custom?:
        | 'moa-radio'
        | 'notice'
        | 'aria-choice'
        | 'google-select'
        | 'rank'
        | 'picker'
        | 'ox-choice'
        | 'numbered-choice';
    }[] = [];
    const forms = [...document.forms];
    // A bounded rendered widget contract: one heading, sequential numbered
    // buttons with adjacent answer text, and a visible .select state. Never
    // read a site's answer key or invoke its handlers instead of real clicks.
    const numbered = [
      ...document.querySelectorAll<HTMLButtonElement>('section .chk_wrap .answer > button.num'),
    ];
    const numberedControls = new Set<Element>();
    // A visible O/X question opens a local dialog which repeats the same choice.
    const quiz = document.querySelector('section#quiz');
    const oxButtons = [
      ...document.querySelectorAll<HTMLButtonElement>('section#quiz [role=group] > button.opt'),
    ];
    const prompt = quiz?.querySelector<HTMLElement>('p.q');
    const hint = quiz?.querySelector<HTMLElement>('.hint-line');
    const link = quiz?.querySelector<HTMLAnchorElement>('a[href]');
    const modal = document.querySelector('#applyModal[role=dialog][aria-modal=true]');
    const opener = quiz?.querySelector('button#openApply[type=button]');
    const ox =
      prompt &&
      scope.shown(prompt) &&
      prompt.innerText.trim() &&
      modal &&
      opener &&
      /^정답\s*응모하기/.test(opener.textContent?.trim() || '') &&
      !opener.closest('form') &&
      oxButtons.length === 2 &&
      oxButtons.every(
        (b, i) =>
          scope.shown(b) &&
          !b.form &&
          !b.disabled &&
          b.type === 'button' &&
          b.textContent?.trim() === 'OX'[i] &&
          ['true', 'false'].includes(b.getAttribute('aria-pressed') || ''),
      ) &&
      oxButtons.filter((b) => b.getAttribute('aria-pressed') === 'true').length <= 1
        ? {
            label: prompt.innerText.trim(),
            description: hint && scope.shown(hint) ? hint.innerText.trim() : '',
            material: {
              text: prompt.innerText.trim(),
              imageAlts: [],
              truncated: false,
              links:
                link && scope.shown(link) && /^https?:/.test(link.href)
                  ? [{ label: link.innerText.trim(), url: link.href }]
                  : [],
            },
          }
        : undefined;
    if (ox && !activeDialog) {
      groups.push({
        ...ox,
        kind: 'radio',
        required: true,
        multiple: false,
        form: -1,
        custom: 'ox-choice',
        indices: [0, 1],
        options: ['O', 'X'].map((label) => ({ label, value: label })),
      });
    }
    const numberedSections = new Set(
      numbered.filter(helpers.visible).map((b) => b.closest('section')!),
    );
    for (const section of numberedSections) {
      const heading = section.querySelector<HTMLElement>(':scope > h3');
      const choices = [
        ...section.querySelectorAll<HTMLButtonElement>(':scope > .chk_wrap > .answer > button.num'),
      ];
      const labels = choices.map((b) => {
        const copy = b.parentElement!.cloneNode(true) as HTMLElement;
        copy.querySelector('button')?.remove();
        return copy.textContent?.trim() || '';
      });
      if (
        !heading ||
        !helpers.visible(heading) ||
        !heading.innerText.trim() ||
        choices.length < 2 ||
        choices.length > 10 ||
        section.querySelectorAll('button,input,textarea,select').length !== choices.length ||
        choices.some(
          (b, i) =>
            b.form ||
            b.disabled ||
            !helpers.visible(b) ||
            b.textContent?.trim() !== String(i + 1) ||
            b.parentElement?.querySelectorAll('button,a,input,textarea,select').length !== 1 ||
            !labels[i],
        ) ||
        new Set(labels).size !== labels.length ||
        choices.filter((b) => b.classList.contains('select')).length > 1
      )
        throw new Error('unsupported_numbered_choice');
      choices.forEach((b) => numberedControls.add(b));
      groups.push({
        label: heading.innerText.trim(),
        description: definitions.text(section).slice(0, 3000),
        material: definitions.material(section),
        kind: 'radio',
        required: true,
        multiple: false,
        form: -1,
        custom: 'numbered-choice',
        indices: choices.map((b) => numbered.indexOf(b)),
        options: choices.map((b, i) => ({ label: `${i + 1}. ${labels[i]}`, value: String(i + 1) })),
      });
    }
    if (location.hostname === 'docs.google.com' && /^\/forms\/d\//.test(location.pathname)) {
      const lists = [...document.querySelectorAll<HTMLElement>('[role=listbox][jsname=W85ice]')];
      lists.forEach((list, index) => {
        if (!helpers.visible(list)) return;
        const label = (list.getAttribute('aria-labelledby') || '')
          .split(/\s+/)
          .map((id) => document.getElementById(id)?.textContent || '')
          .join(' ')
          .trim();
        const options = [
          // Opening the popup strips role=option from these original nodes;
          // their public labels/data-value/selection state remain in place.
          ...list.querySelectorAll<HTMLElement>('[jsname=d9BH4c] [data-value]'),
        ].filter(
          (e) => e.getAttribute('data-value') !== '' && e.getAttribute('aria-disabled') !== 'true',
        );
        if (
          !label ||
          !options.length ||
          options.some(
            (e) =>
              !e.textContent?.trim() ||
              !['true', 'false'].includes(e.getAttribute('aria-selected') || ''),
          )
        )
          throw new Error('unsupported_google_dropdown');
        groups.push({
          label,
          description: definitions.text(list.closest('[role=listitem]') || list),
          material: definitions.material(list.closest('[role=listitem]') || list),
          kind: 'select',
          required: list.getAttribute('aria-required') === 'true',
          multiple: false,
          options: options.map((e) => ({
            label: e.textContent!.trim(),
            value: e.textContent!.trim(),
          })),
          indices: [index],
          form: forms.indexOf(list.closest('form')!),
          custom: 'google-select',
        });
      });
    }
    // Some native forms place their sole consent immediately before the form.
    // Only bind this explicit adjacent pair, never arbitrary outside controls.
    const precedingConsent = forms.length === 1 ? forms[0]!.previousElementSibling : null;
    const standalone = precedingConsent?.querySelector<HTMLInputElement>('input[type=checkbox]');
    const notice = precedingConsent?.previousElementSibling;
    const linkedConsent =
      standalone &&
      !standalone.form &&
      helpers.visible(standalone) &&
      precedingConsent!.querySelectorAll('input,textarea,select,button').length === 1 &&
      /동의|consent|agree/i.test(helpers.label(standalone)) &&
      notice instanceof HTMLElement &&
      helpers.visible(notice) &&
      /개인정보|personal information/i.test(notice.innerText)
        ? { element: standalone, text: notice.innerText.slice(0, 3000), form: 0 }
        : undefined;
    const lists = [...document.querySelectorAll('[role=listbox],[role=list],ol,ul')];
    for (let index = 0; index < lists.length; index++) {
      const list = lists[index]!;
      const label =
        list.getAttribute('aria-label') ||
        list.closest('fieldset')?.querySelector('legend')?.textContent?.trim() ||
        '';
      const items = [...list.querySelectorAll(':scope > [draggable=true],:scope > [role=option]')];
      if (
        !helpers.visible(list) ||
        !/순위|순서|우선|rank|order/i.test(label) ||
        !items.length ||
        !items.every((el) => el.getAttribute('draggable') === 'true' && helpers.visible(el))
      )
        continue;
      groups.push({
        label,
        description: '모든 항목을 원하는 순서로 배치',
        kind: 'rank',
        required: true,
        multiple: true,
        options: items
          .map((el) => ({
            label: el.getAttribute('aria-label') || (el as HTMLElement).innerText.trim(),
            value: '',
          }))
          .sort((a, b) => a.label.localeCompare(b.label)),
        indices: [index],
        form: forms.indexOf(list.closest('form')!),
        custom: 'rank',
      });
    }
    if (location.hostname === 'docs.google.com' || location.pathname.startsWith('/demo/')) {
      const controls = [
        ...document.querySelectorAll<HTMLElement>('button,[role=button],input[type=button]'),
      ];
      for (let index = 0; index < controls.length; index++) {
        const button = controls[index]!;
        if (
          !helpers.visible(button) ||
          !/^(파일 추가|파일 업로드|add file|upload file)$/i.test(button.innerText.trim())
        )
          continue;
        const block = button.closest('[role=listitem],fieldset');
        if (!block || block.querySelector('input[type=file]')) continue;
        const label =
          block.getAttribute('aria-label') ||
          block.querySelector('legend,[role=heading]')?.textContent?.trim();
        if (!label) throw new Error('unlabelled_file_picker');
        groups.push({
          label,
          description: '파일이 Google Drive 및 폼 주최자에게 전달될 수 있습니다.',
          kind: 'file',
          required: block.getAttribute('aria-required') === 'true' || /\*/.test(label),
          multiple: false,
          options: [],
          indices: [index],
          form: forms.indexOf(block.closest('form')!),
          custom: 'picker',
        });
      }
    }

    const seen = new Set<number>();
    for (let index = 0; index < all.length; index++) {
      const el = all[index]!;
      if (
        seen.has(index) ||
        (el.disabled && el.type !== 'file') ||
        ['hidden', 'submit', 'image', 'button', 'reset', 'password'].includes(el.type)
      )
        continue;
      if (!helpers.visible(el) && ![...(el.labels || [])].some(helpers.visible)) continue;
      // Some forms place an unlabelled native mirror beside the labelled ARIA
      // choice. Within one small container, one mirror and one explicit choice
      // are a single widget; bind only the visible, labelled control.
      if (['radio', 'checkbox'].includes(el.type) && !helpers.label(el).trim()) {
        let block = el.parentElement;
        let mirrored = false;
        for (let depth = 0; block && depth < 4; depth++, block = block.parentElement) {
          if (block.matches('form,body,html,main')) break;
          const natives = [
            ...block.querySelectorAll<HTMLInputElement>(`input[type=${el.type}]`),
          ].filter(
            (e) =>
              !e.disabled && (helpers.visible(e) || [...(e.labels || [])].some(helpers.visible)),
          );
          const choices = [
            ...block.querySelectorAll<HTMLElement>(`[role=${el.type}]:not(input)`),
          ].filter(
            (e) =>
              helpers.visible(e) &&
              e.getAttribute('aria-disabled') !== 'true' &&
              ['true', 'false'].includes(e.getAttribute('aria-checked') || '') &&
              (e.getAttribute('aria-label') || e.innerText).trim(),
          );
          if (natives.length > 1 || choices.length > 1) break;
          if (natives[0] === el && choices.length === 1 && !choices[0]!.contains(el)) {
            mirrored = true;
            break;
          }
        }
        if (mirrored) {
          seen.add(index);
          continue;
        }
      }
      // An unnamed aggregate checkbox is a UI shortcut, not an independent
      // consent answer. Plan/verify the individual notices to avoid accepting
      // optional terms or conflicting with the site's derived checked state.
      if (
        el.type === 'checkbox' &&
        !el.name &&
        !el.required &&
        el.form &&
        /^(?:모두|전체)\s*동의(?:하기)?$/.test(helpers.label(el).trim()) &&
        all.filter(
          (other) =>
            other !== el &&
            other.form === el.form &&
            other.type === 'checkbox' &&
            other.name &&
            helpers.visible(other) &&
            /동의|consent/i.test(helpers.label(other)),
        ).length >= 2
      )
        continue;
      const kind =
        el.type === 'file'
          ? 'file'
          : el instanceof HTMLSelectElement
            ? 'select'
            : ['radio', 'checkbox'].includes(el.type)
              ? (el.type as 'radio' | 'checkbox')
              : 'text';
      const group =
        (kind === 'radio' || kind === 'checkbox') && el.name
          ? all.filter(
              (other) =>
                other.type === el.type &&
                other.name === el.name &&
                other.form === el.form &&
                !other.disabled &&
                (helpers.visible(other) || [...(other.labels || [])].some(helpers.visible)),
            )
          : [el];
      const indices = group.map((e) => all.indexOf(e));
      indices.forEach((i) => seen.add(i));
      const msItem = microsoft
        ? el.closest<HTMLElement>('[data-automation-id=questionItem]')
        : null;
      if (microsoft && !msItem) throw new Error('unsupported_microsoft_question');
      const fieldset =
        msItem ||
        el.closest(
          'fieldset,[role=group],[role=radiogroup],[role=listitem]' + (moa ? ',.js-question' : ''),
        );
      const otherList = fieldset?.matches('[role=listitem]') ? fieldset.parentElement : undefined;
      const otherTitle =
        kind === 'text' &&
        /기타|other/i.test(helpers.label(el)) &&
        otherList?.matches('[role=list][aria-labelledby]') &&
        fieldset?.querySelector(
          '[role=checkbox][aria-label="기타:"],[role=radio][aria-label="Other:"]',
        )
          ? (otherList.getAttribute('aria-labelledby') || '')
              .split(/\s+/)
              .map((id) => document.getElementById(id)?.textContent || '')
              .join(' ')
              .trim()
          : '';
      const dl = el.closest('dl');
      const dd = el.closest('dd');
      const term =
        dd?.parentElement === dl
          ? dd.previousElementSibling
          : el.parentElement === dl
            ? el.previousElementSibling
            : null;
      const termHeading =
        term?.matches('dt') && helpers.visible(term) ? definitions.text(term) : '';
      // Three adjacent, length-bounded phone inputs are distinct parts, not
      // three copies of the full phone. Never infer parts from index alone.
      let phonePart = '';
      let phoneBlock = el.parentElement;
      for (
        let depth = 0;
        kind === 'text' && phoneBlock && depth < 3;
        depth++, phoneBlock = phoneBlock.parentElement
      ) {
        if (phoneBlock.matches('body,html,main,form,fieldset')) break;
        const inputs = [
          ...phoneBlock.querySelectorAll<HTMLInputElement>(
            'input:not([type=hidden]),textarea,select',
          ),
        ].filter(helpers.visible);
        if (inputs.length !== 3 || !inputs.every((e) => ['text', 'tel'].includes(e.type))) continue;
        const label = phoneBlock.querySelector('label');
        if (
          !label ||
          !/휴대|전화|phone|mobile/i.test(label.textContent || '') ||
          !label.control ||
          !inputs.includes(label.control as HTMLInputElement) ||
          inputs.map((e) => e.maxLength).join(',') !== '3,4,4'
        )
          continue;
        const ordinal = inputs.indexOf(el as HTMLInputElement);
        if (ordinal >= 0)
          phonePart = `${label.textContent?.trim()} ${['첫 번째 3자리', '두 번째 4자리', '세 번째 4자리'][ordinal]}`;
        break;
      }
      const describedBy = (el.getAttribute('aria-describedby') || '')
        .split(/\s+/)
        .map((id) => document.getElementById(id))
        .filter((node): node is HTMLElement => !!node && helpers.visible(node))
        .map((node) => node.innerText)
        .join('\n');
      const msTitle = msItem?.querySelector<HTMLElement>('[data-automation-id=questionTitle]');
      if (msItem && (!msTitle || !helpers.visible(msTitle)))
        throw new Error('unsupported_microsoft_question');
      const heading = msTitle
        ? msTitle.innerText.trim().split('\n')[0]?.trim()
        : fieldset
            ?.querySelector('legend,h1,h2,h3,h4,[role=heading],.js-question-content')
            ?.textContent?.trim();
      // Plain HTML often groups a question in a div instead of a fieldset.
      // Use only a small visible container with this one control, never the
      // page-wide text (which can mix separate questions and private values).
      const localBlock = !fieldset && el.parentElement;
      const localText =
        localBlock &&
        !localBlock.matches('body,html,main,form') &&
        localBlock.querySelectorAll('input:not([type=hidden]),textarea,select').length === 1 &&
        helpers.visible(localBlock)
          ? definitions.text(localBlock).slice(0, 3000)
          : '';
      let nearbyConsent = '';
      if (
        kind === 'radio' &&
        group.every((choice) => /동의|agree|consent/i.test(helpers.label(choice)))
      ) {
        let block = el.closest('table')?.parentElement;
        for (let depth = 0; block && depth < 3; depth++, block = block.parentElement) {
          if (block.matches('body,html,main,form')) break;
          const previous = block.previousElementSibling;
          if (
            previous instanceof HTMLElement &&
            helpers.visible(previous) &&
            !previous.querySelector('input,textarea,select,button') &&
            /개인정보.{0,20}수집|privacy|personal information/i.test(previous.innerText)
          ) {
            nearbyConsent = previous.innerText.slice(0, 3000);
            break;
          }
        }
      }
      if (kind === 'checkbox' && group.length === 1 && /동의|consent/i.test(helpers.label(el))) {
        let block = el.parentElement;
        for (let depth = 0; block && depth < 3; depth++, block = block.parentElement) {
          if (
            block.matches('body,html,main,form') ||
            block.querySelectorAll('input:not([type=hidden]),textarea,select').length !== 1
          )
            break;
          const notice = definitions.text(block);
          if (
            notice.length > helpers.label(el).length &&
            /개인정보.{0,20}(?:수집|이용|위탁|제공)|privacy|personal information/i.test(notice) &&
            block.querySelector('dl,table,p')
          ) {
            nearbyConsent = notice.slice(0, 3000);
            break;
          }
          const previous = block.previousElementSibling;
          if (
            previous instanceof HTMLElement &&
            helpers.visible(previous) &&
            !previous.querySelector('input,textarea,select,button') &&
            /개인정보.{0,20}(?:수집|이용)|privacy|personal information/i.test(previous.innerText)
          ) {
            nearbyConsent = previous.innerText.slice(0, 3000);
            break;
          }
        }
      }
      const questionLabel = (
        (otherTitle ? `${otherTitle} — 기타` : '') ||
        phonePart ||
        (kind === 'text' &&
        fieldset?.matches('fieldset') &&
        fieldset.querySelectorAll('input:not([type=hidden]),textarea,select').length > 1
          ? helpers.label(el)
          : '') ||
        heading ||
        (kind === 'text' && helpers.label(el) && termHeading
          ? `${termHeading} — ${helpers.label(el)}`
          : termHeading) ||
        (group.length > 1 ? fieldset?.getAttribute('aria-label') : '') ||
        helpers.label(el) ||
        `입력 ${index + 1}`
      ).slice(0, 1000);
      const options =
        kind === 'select'
          ? [...(el as HTMLSelectElement).options]
              .filter((o) => !o.disabled && o.value !== '')
              .map((o) => ({ label: o.label, value: o.value }))
          : kind === 'radio' || kind === 'checkbox'
            ? group.map((e) => ({ label: helpers.label(e).slice(0, 500), value: e.value }))
            : [];
      const guide =
        naver && kind === 'checkbox'
          ? fieldset?.querySelector(
              '.nsv_survey_question_guide:not(.nsv_survey_question_guide_alert)',
            )
          : undefined;
      const countGuide =
        guide && helpers.visible(guide)
          ? guide.textContent?.trim().match(/^(?:(최대)\s*)?(\d+)개(만)? 선택 가능$/)
          : undefined;
      const count = Number(countGuide?.[2]);
      const choiceBounds =
        count > 0 && count <= options.length && (countGuide?.[1] || countGuide?.[3])
          ? { min: countGuide?.[3] ? count : undefined, max: count }
          : undefined;
      const nativeLimit =
        (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) && el.maxLength >= 0
          ? el.maxLength
          : undefined;
      // This Naver widget clips input in its change handler without setting maxlength.
      const naverShort =
        location.origin === 'https://form.naver.com' &&
        /^\/response\/[A-Za-z0-9_-]{5,100}\/?$/.test(location.pathname) &&
        el.matches('textarea.nsv_survey_question_short_answer.nsv_survey_question_input_text');
      groups.push({
        label: questionLabel,
        material: definitions.material(fieldset || (localText ? localBlock : undefined)),
        description: [
          msTitle?.innerText.trim(),
          describedBy,
          localText && localText !== helpers.label(el) ? localText : '',
          nearbyConsent,
          el.getAttribute('title') || '',
          el.getAttribute('placeholder') !== helpers.label(el)
            ? el.getAttribute('placeholder') || ''
            : '',
          linkedConsent?.element === el ? linkedConsent.text : '',
          linkedConsent &&
          el.form === forms[linkedConsent.form] &&
          /주소|배송|우편번호|address|postal/i.test(questionLabel)
            ? linkedConsent.text.match(/경품\s*(?:배송|발송)/)?.[0] || ''
            : '',
          el.type === 'file'
            ? `허용 파일: ${el.getAttribute('accept') || '형식 안내 없음'}; ${(el as HTMLInputElement).multiple ? '복수 파일 입력' : '단일 파일 입력'}`
            : '',
          moa && fieldset?.matches('.js-question')
            ? [
                heading,
                fieldset.querySelector('.wf-style-textanswer__placeholder')?.textContent?.trim(),
              ]
                .filter(Boolean)
                .join('\n')
            : fieldset instanceof HTMLElement &&
                !(
                  kind === 'text' &&
                  fieldset.matches('fieldset') &&
                  fieldset.querySelectorAll('input:not([type=hidden]),textarea,select').length > 1
                )
              ? definitions.text(fieldset, kind === 'file')
              : '',
        ]
          .filter(Boolean)
          .join('\n')
          .slice(0, 3000),
        kind,
        maxLength: naverShort ? Math.min(nativeLimit ?? 100, 100) : nativeLimit,
        required:
          group.some((e) => e.required || e.getAttribute('aria-required') === 'true') ||
          fieldset?.getAttribute('aria-required') === 'true' ||
          !!msTitle?.querySelector('[data-automation-id=requiredStar]') ||
          (!!msTitle &&
            /동의를\s*거부할\s*경우.{0,40}참여하실\s*수\s*없습니다/.test(msTitle.innerText)) ||
          (moa && !!fieldset?.querySelector('.wf-icon-required')) ||
          (linkedConsent?.element === el &&
            /동의를\s*거부할\s*경우[\s\S]{0,120}(?:이용|참여|응모)[\s\S]{0,60}(?:없|불가|제한)/.test(
              linkedConsent.text,
            )) ||
          /동의하지\s*않을\s*경우[\s\S]{0,80}(?:추첨|참여|응모)[\s\S]{0,40}(?:제외|불가|제한)/.test(
            nearbyConsent,
          ) ||
          /답변\s*필수/.test(questionLabel),
        multiple: kind === 'checkbox' || (el instanceof HTMLSelectElement && el.multiple),
        choiceBounds,
        options,
        indices,
        form: linkedConsent?.element === el ? linkedConsent.form : forms.indexOf(el.form!),
      });
    }
    // ARIA choice groups, including grids, bind by visible labels and checked state.
    // No private framework state or hidden response payload is inspected.
    const aria = [...document.querySelectorAll<HTMLElement>('[role=radio],[role=checkbox]')];
    const visited = new Set<Element>();
    for (const control of aria) {
      if (
        !helpers.visible(control) ||
        control.matches('input') ||
        visited.has(control) ||
        // A labelled ARIA wrapper and its native control are one choice.
        [...control.querySelectorAll<HTMLInputElement>('input')].some(
          (el) => el.type === control.getAttribute('role') && seen.has(all.indexOf(el)),
        )
      )
        continue;
      const ariaHelpers = {
        labelBy(el: Element) {
          return (el.getAttribute('aria-labelledby') || '')
            .split(/\s+/)
            .map((id) => document.getElementById(id)?.textContent || '')
            .join(' ')
            .trim();
        },
        block(el: Element) {
          const nearest = el.closest('[role=radiogroup],fieldset,[role=group],[role=listitem]');
          // Google checkbox options are themselves listitems. Their immediate
          // labelled list owns the question; an individual option does not.
          const list = nearest?.parentElement;
          if (
            nearest?.getAttribute('role') === 'listitem' &&
            list?.matches('[role=list][aria-labelledby]') &&
            helpers.visible(list) &&
            ariaHelpers.labelBy(list)
          )
            return list;
          return nearest;
        },
      };
      const block = ariaHelpers.block(control);
      if (!block) throw new Error('unlabelled_custom_choice');
      const label =
        block.getAttribute('aria-label') ||
        ariaHelpers.labelBy(block) ||
        block.querySelector('legend,[role=heading],h1,h2,h3,h4')?.textContent?.trim();
      if (!label) throw new Error('unlabelled_custom_choice');
      const kind = control.getAttribute('role') === 'radio' ? 'radio' : 'checkbox';
      const options = aria.filter(
        (c) =>
          c.getAttribute('role') === kind &&
          ariaHelpers.block(c) === block &&
          helpers.visible(c) &&
          c.getAttribute('aria-disabled') !== 'true',
      );
      if (options.some((o) => !['true', 'false'].includes(o.getAttribute('aria-checked') || '')))
        throw new Error('unsupported_choice_state');
      options.forEach((o) => visited.add(o));
      groups.push({
        label,
        description: definitions.text(block.closest('[role=listitem]') || block).slice(0, 3000),
        material: definitions.material(block.closest('[role=listitem]') || block),
        kind,
        required:
          block.getAttribute('aria-required') === 'true' ||
          options.some((o) => o.getAttribute('aria-required') === 'true') ||
          /\*|답변\s*필수/.test(label),
        multiple: kind === 'checkbox',
        indices: options.map((o) => aria.indexOf(o)),
        form: forms.indexOf(block.closest('form')!),
        custom: 'aria-choice',
        options: options.map((o) => ({
          label: o.getAttribute('aria-label') || ariaHelpers.labelBy(o) || o.innerText.trim(),
          value: String(aria.indexOf(o)),
        })),
      });
    }
    if (moa) {
      const choices = [...document.querySelectorAll('.js-question .select-one-and-many')];
      for (const block of document.querySelectorAll<HTMLElement>('.js-question')) {
        if (!helpers.visible(block)) continue;
        const options = [...block.querySelectorAll('.select-one-and-many')];
        if (!options.length) {
          const native = [...block.querySelectorAll('textarea,input:not([type=hidden]),select')];
          if (
            native.length !== 1 ||
            !groups.some((g) => g.indices.includes(all.indexOf(native[0] as HTMLInputElement)))
          )
            throw new Error('unsupported_moaform_question');
          continue;
        }
        // Other, multiple, rank and media choices need their own verified binding.
        if (
          options.some(
            (e) => !e.querySelector('.wf-radio .fi-radio-btn-no,.wf-radio .fi-radio-btn-yes-dot'),
          ) ||
          block.querySelector('input,textarea,select')
        )
          throw new Error('unsupported_moaform_question');
        const label = block.querySelector<HTMLElement>('.js-question-content')?.innerText.trim();
        if (!label) throw new Error('unlabelled_moaform_question');
        if (
          options.some(
            (e) => !e.querySelector<HTMLElement>('.wf-style-mutiplechoice-text')?.innerText.trim(),
          )
        )
          throw new Error('unlabelled_moaform_option');
        groups.push({
          label,
          description: label,
          material: definitions.material(block),
          kind: 'radio',
          required: !!block.querySelector('.wf-icon-required'),
          multiple: false,
          options: options.map((e) => ({
            label:
              e.querySelector<HTMLElement>('.wf-style-mutiplechoice-text')?.innerText.trim() || '',
            value: String(choices.indexOf(e)),
          })),
          indices: options.map((e) => choices.indexOf(e)),
          form: forms.indexOf(block.closest('form')!),
          custom: 'moa-radio',
        });
      }
      const notice = document.body.innerText
        .split('\n')
        .map((s) => s.trim())
        .filter((s) => /개인정보|수집.{0,20}이용|보관|폐기|동의/.test(s))
        .join('\n')
        .slice(0, 3000);
      if (
        /수집/.test(notice) &&
        /동의/.test(notice) &&
        !groups.some((g) => /동의|consent/i.test(g.label))
      ) {
        groups.push({
          label: '개인정보 수집·이용 안내 동의',
          description: notice,
          kind: 'radio',
          required: true,
          multiple: false,
          options: [
            { label: '안내에 동의하고 진행', value: 'accept' },
            { label: '동의하지 않음', value: 'decline' },
          ],
          indices: [],
          form: groups[0]?.form ?? -1,
          custom: 'notice',
        });
      }
    }
    if (microsoft) {
      const items = [...document.querySelectorAll('[data-automation-id=questionItem]')].filter(
        helpers.visible,
      );
      if (
        items.length !== groups.length ||
        items.some(
          (item) =>
            groups.filter(
              (g) =>
                g.indices.length &&
                !g.custom &&
                ['text', 'radio', 'checkbox'].includes(g.kind) &&
                g.indices.every((i) => item.contains(all[i]!)),
            ).length !== 1,
        )
      )
        throw new Error('unsupported_microsoft_question');
    }
    if (ox && activeDialog && activeDialog === modal) {
      const mirror = groups.find(
        (g) =>
          g.kind === 'radio' &&
          g.label === '정답 선택' &&
          g.options.length === 2 &&
          g.options.every((v, i) => v.label === 'OX'[i]),
      );
      if (!mirror) throw new Error('unsupported_choice_state');
      Object.assign(mirror, ox, { required: true });
      for (const group of groups) {
        if (/^\s*\*|\[필수\]/.test(group.label)) group.required = true;
      }
    }
    const buttons = [
      ...document.querySelectorAll<HTMLButtonElement | HTMLInputElement>(
        'button,input[type=submit],input[type=image],[role=button],a[onclick]',
      ),
    ]
      .map((b, index) => ({
        index,
        label: (
          b.textContent?.trim() ||
          b.value ||
          b.getAttribute('alt') ||
          b.querySelector('img')?.alt ||
          ''
        ).trim(),
        action: b.hasAttribute('formaction')
          ? b.formAction
          : (b.form || b.closest('form'))?.action || location.href,
        form: forms.indexOf(b.form || b.closest('form')!),
        handler: b.getAttribute('onclick'),
        anchor: b.matches('a'),
        href: b.matches('a') ? b.getAttribute('href') : undefined,
        localAnchor:
          b.matches('a[onclick]') &&
          b.getAttribute('href')?.startsWith('#') &&
          (!!b.closest('form') || forms.length === 0),
        reveals:
          ox && !activeDialog && b === opener && groups.length === 1
            ? scope.dialogId(modal!)
            : !activeDialog &&
                hiddenForms.length === 1 &&
                groups.length > 0 &&
                groups.every((g) => g.form === -1 && g.kind === 'text') &&
                b.matches('a[role=button][href^="#"],button[type=button]') &&
                (b.hasAttribute('data-join') ||
                  (hiddenForms[0]!.id && b.getAttribute('aria-controls') === hiddenForms[0]!.id))
              ? scope.dialogId(hiddenForms[0]!)
              : undefined,
        visible: helpers.visible(b),
        disabled: b.disabled,
        type: b.type,
        explicitType: b.getAttribute('type'),
        numberedChoice: numberedControls.has(b),
        role: b.getAttribute('role'),
        jsname: b.getAttribute('jsname'),
        providerControl:
          microsoft &&
          b.matches('button[data-automation-id=submitButton]') &&
          /^(제출|submit)$/i.test(b.textContent?.trim() || '')
            ? ('microsoft-submit' as const)
            : microsoft &&
                b.matches('button[data-automation-id=nextButton]') &&
                /^(다음|next)$/i.test(b.textContent?.trim() || '')
              ? ('microsoft-next' as const)
              : location.origin === 'https://form.naver.com' &&
                  /^\/response\/[A-Za-z0-9_-]{5,100}\/?$/.test(location.pathname) &&
                  b instanceof HTMLButtonElement &&
                  b.type === 'button' &&
                  ['nsv_page_control_next', 'nsv_page_control_submit'].includes(b.id) &&
                  document.querySelectorAll('#' + b.id).length === 1 &&
                  ((b.id === 'nsv_page_control_next' &&
                    /^(다음|next)$/i.test(b.textContent?.trim() || '')) ||
                    (b.id === 'nsv_page_control_submit' &&
                      /^(제출|submit)$/i.test(b.textContent?.trim() || '')))
                ? b.id === 'nsv_page_control_next'
                  ? ('naver-next' as const)
                  : ('naver-submit' as const)
                : undefined,
      }))
      .filter(
        (b) =>
          b.visible &&
          !b.disabled &&
          (!microsoft || !!b.providerControl) &&
          !b.numberedChoice &&
          (b.reveals ||
            (b.anchor
              ? b.localAnchor && /^(참여하기|응모하기|제출하기)$/i.test(b.label)
              : (['submit', 'image'].includes(b.type) &&
                  (b.form !== -1 || ['submit', 'image'].includes(b.explicitType || ''))) ||
                /^(다음|next|continue|제출(?:하기)?|응모하기|submit)$/i.test(b.label))),
      );
    return {
      groups,
      buttons,
      dialog: activeDialog ? scope.dialogId(activeDialog) : undefined,
      forms: forms.map((f) => ({ action: f.action, method: f.method, target: f.target })),
      constraints: groups.map((g) =>
        g.custom
          ? undefined
          : g.indices.map((i) => {
              const e = all[i]!;
              return [
                'type',
                'name',
                'id',
                'maxlength',
                'minlength',
                'pattern',
                'min',
                'max',
                'readonly',
              ].map((a) => e.getAttribute(a));
            }),
      ),
    };
  }, !!microsoftFormId(page.url()));
  const raw = await pending.catch((error: unknown) => {
    // Only bounded parser codes cross the page boundary, never page content or
    // arbitrary Playwright exception text (which can contain entered values).
    const code =
      error instanceof Error &&
      error.message.match(
        /^(?:page\.evaluate: )?(?:Error: )?(unsupported_microsoft_question|multiple_active_form_dialogs|unlabelled_custom_choice|unsupported_choice_state|unsupported_numbered_choice|unsupported_google_dropdown|unlabelled_file_picker|unsupported_moaform_question|unlabelled_moaform_question|unlabelled_moaform_option)(?:\n|$)/,
      )?.[1];
    if (code) throw new ServiceError(code);
    throw error;
  });
  const bindings = new Map<string, Binding>();
  const questions: Question[] = raw.groups.map((g, i) => {
    const options = g.options.map((o) => ({ id: o.label, label: o.label }));
    if (new Set(options.map((o) => o.id)).size !== options.length)
      throw new ServiceError('ambiguous_form_options');
    const signature = hash({
      label: g.label.replace(/\s+/g, ' ').trim(),
      description: g.description.replace(/\s+/g, ' ').trim(),
      kind: g.kind,
      options: options.map((o) => o.label),
    });
    const id = `q${i + 1}-${signature.slice(0, 12)}`;
    bindings.set(id, {
      indices: g.indices,
      optionValues: g.options.map((o) => o.value),
      custom: g.custom,
    });
    return {
      id,
      signature,
      label: g.label,
      description: g.description,
      material: g.material,
      kind: g.kind,
      required: g.required,
      multiple: g.multiple,
      picker: g.custom === 'picker' || undefined,
      maxLength: g.kind === 'text' ? g.maxLength : undefined,
      maxChoices: g.multiple
        ? g.choiceBounds?.max ||
          Number((g.label + ' ' + g.description).match(/(?:최대|max(?:imum)?)\s*(\d+)/i)?.[1]) ||
          undefined
        : 1,
      minChoices: g.choiceBounds?.min,
      legacySignatures: g.choiceBounds?.min
        ? [
            hash({
              label: g.label.replace(/\s+/g, ' ').trim(),
              description: `${g.description} ${g.choiceBounds.min}개만 선택 가능합니다.`
                .replace(/\s+/g, ' ')
                .trim(),
              kind: g.kind,
              options: options.map((o) => o.label),
            }),
          ]
        : undefined,
      options,
    };
  });
  if (new Set(questions.map((q) => q.signature)).size !== questions.length)
    throw new ServiceError('ambiguous_form_questions');
  if (new Set(raw.groups.map((g) => g.form)).size > 1)
    throw new ServiceError('multiple_forms_require_manual_selection');
  const googlePage = await googleFormState(page);
  const buttons: FormView['buttons'] = raw.buttons.map((b, i) => ({
    id: `b${i}`,
    label: b.label,
    action: b.action,
    form: b.form,
    reveals: b.reveals,
    providerControl:
      b.providerControl ||
      (googlePage && b.form === googlePage.form
        ? googlePage.next &&
          b.role === 'button' &&
          b.jsname === 'OCpkoe' &&
          /^(다음|next)$/i.test(b.label)
          ? 'google-next'
          : googlePage.submit && /^(제출|submit)$/i.test(b.label)
            ? 'google-submit'
            : undefined
        : undefined),
  }));
  const view: FormView = {
    url: page.url(),
    questions,
    buttons,
    googlePage,
    dialog: raw.dialog,
    hasNumberedChoices: raw.groups.some((g) => g.custom === 'numbered-choice') || undefined,
    inputFingerprint: hash({
      url: page.url(),
      questions: questions.map(({ material: _material, ...q }) => q),
      dialog: raw.dialog,
      forms: raw.forms,
      constraints: raw.constraints,
      bindings: [...bindings].map(([id, b]) => [
        id,
        b.custom,
        ['aria-choice', 'moa-radio'].includes(b.custom || '') ? undefined : b.optionValues,
      ]),
    }),
    fingerprint: hash({
      url: page.url(),
      questions: questions.map(({ material: _material, ...q }) => q),
      buttons,
      googlePage,
      dialog: raw.dialog,
      forms: raw.forms,
      constraints: raw.constraints,
      buttonHandlers: raw.buttons.map((b) => [b.handler, b.href]),
      // Bindings are re-read before every action; hidden input insertions and
      // unrelated ARIA nodes must not invalidate an unchanged question.
      bindings: [...bindings].map(([id, b]) => [
        id,
        b.custom,
        b.custom === 'aria-choice' || b.custom === 'moa-radio' ? undefined : b.optionValues,
      ]),
    }),
  };
  view.ui = await page.evaluate(() => {
    const visible = [
      ...document.querySelectorAll('[aria-invalid=true],[role=alert],[aria-busy=true]'),
    ].filter((e) => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden');
    return {
      invalidFields: visible.filter((e) => e.getAttribute('aria-invalid') === 'true').length,
      validationAlerts: visible.filter(
        (e) => e.getAttribute('role') === 'alert' && e.textContent?.trim(),
      ).length,
      busy: visible.some((e) => e.getAttribute('aria-busy') === 'true'),
    };
  });
  return { view, bindings, buttonBindings: new Map(raw.buttons.map((b, i) => [`b${i}`, b.index])) };
}
export async function applyAnswers(
  page: Page,
  expected: FormView,
  answers: Map<string, string[]>,
  onField: () => void,
  signal: AbortSignal,
  attachment?: (ref: string, question: Question) => Promise<Upload>,
  inputOnly = false,
) {
  const initial = await inspectForm(page);
  const matches = (view: FormView) =>
    inputOnly
      ? !!expected.inputFingerprint && view.inputFingerprint === expected.inputFingerprint
      : view.fingerprint === expected.fingerprint;
  if (!matches(initial.view)) throw new ServiceError('form_structure_changed');
  for (const q of expected.questions) {
    const answer = answers.get(q.id);
    if (answer && !validateAnswer(q, answer)) throw new ServiceError('invalid_form_answer');
  }
  for (const q of expected.questions) {
    if (
      initial.bindings.get(q.id)?.custom === 'notice' &&
      answers.get(q.id)?.[0] !== '안내에 동의하고 진행'
    )
      throw new ServiceError('privacy_notice_not_accepted');
  }
  for (const question of expected.questions) {
    const answer = answers.get(question.id);
    if (!answer) continue;
    const fresh = await inspectForm(page);
    if (!matches(fresh.view)) throw new ServiceError('form_structure_changed');
    const binding = fresh.bindings.get(question.id)!;
    const rebind = async () => {
      const current = await inspectForm(page);
      if (!matches(current.view)) throw new ServiceError('form_structure_changed');
      return current.bindings.get(question.id)!;
    };
    if (binding.custom === 'notice') continue;
    if (binding.custom === 'numbered-choice' || binding.custom === 'ox-choice') {
      signal.throwIfAborted();
      const selected = question.options.findIndex((o) => o.id === answer[0]);
      if (answer.length !== 1 || selected < 0) throw new ServiceError('invalid_form_answer');
      const choices = page.locator(
        binding.custom === 'ox-choice'
          ? 'section#quiz [role=group] > button.opt'
          : 'section .chk_wrap .answer > button.num',
      );
      const selectedState = (b: Element) =>
        b.matches('button.opt')
          ? b.getAttribute('aria-pressed') === 'true'
          : b.classList.contains('select');
      const target = choices.nth((await rebind()).indices[selected]!);
      if (!(await target.evaluate(selectedState))) await target.click({ timeout: 3000 });
      const current = await rebind();
      for (let i = 0; i < current.indices.length; i++)
        if ((await choices.nth(current.indices[i]!).evaluate(selectedState)) !== (i === selected))
          throw new ServiceError('field_verification_failed');
      onField();
      continue;
    }
    if (binding.custom === 'google-select') {
      signal.throwIfAborted();
      if (answer.length !== 1 || !question.options.some((o) => o.id === answer[0]))
        throw new ServiceError('invalid_form_answer');
      const list = page.locator('[role=listbox][jsname=W85ice]').nth(binding.indices[0]!);
      const selected = async () =>
        (
          await list.locator('[jsname=d9BH4c] [data-value][aria-selected=true]').allTextContents()
        ).map((s) => s.trim());
      if ((await selected()).join('') !== answer[0]) {
        if ((await list.getAttribute('aria-expanded')) !== 'true')
          await list.click({ timeout: 3000 });
        const target = list
          .getByRole('option', { name: answer[0], exact: true })
          .filter({ visible: true });
        // Google mounts the popup asynchronously after the opening click.
        // Wait for presence only; never use first() to choose among duplicates.
        await target
          .first()
          .waitFor({ state: 'visible', timeout: 3000 })
          .catch(() => {
            signal.throwIfAborted();
            throw new ServiceError('form_controls_not_ready');
          });
        await rebind();
        signal.throwIfAborted();
        if ((await target.count()) !== 1) throw new ServiceError('ambiguous_form_options');
        await target.click({ timeout: 3000 });
        await page
          .waitForFunction(
            ({ index, value }) => {
              const current = document.querySelectorAll('[role=listbox][jsname=W85ice]')[index];
              const values = [
                ...(current?.querySelectorAll('[jsname=d9BH4c] [data-value][aria-selected=true]') ||
                  []),
              ].map((el) => el.textContent?.trim());
              return values.length === 1 && values[0] === value;
            },
            { index: binding.indices[0]!, value: answer[0] },
            { timeout: 3000 },
          )
          .catch(() => {
            signal.throwIfAborted();
            throw new ServiceError('field_verification_failed');
          });
      }
      signal.throwIfAborted();
      await rebind();
      if ((await selected()).length !== 1 || (await selected())[0] !== answer[0])
        throw new ServiceError('field_verification_failed');
      onField();
      continue;
    }
    if (binding.custom === 'rank') {
      await applyRank(page, binding.indices[0]!, answer, signal);
      onField();
      continue;
    }
    if (binding.custom === 'picker') {
      if (!answer.length && !question.required) continue;
      if (!attachment) throw new ServiceError('attachment_resolver_required');
      await applyPicker(page, binding.indices[0]!, await attachment(answer[0]!, question), signal);
      onField();
      continue;
    }
    if (binding.custom === 'aria-choice') {
      const controls = page.locator('[role=radio],[role=checkbox]');
      // Select radio target first; clicking the old radio would reselect it.
      const order = binding.indices
        .map((_, i) => i)
        .sort(
          (a, b) =>
            Number(answer.includes(question.options[b]!.id)) -
            Number(answer.includes(question.options[a]!.id)),
        );
      for (const i of order) {
        signal.throwIfAborted();
        const control = controls.nth((await rebind()).indices[i]!);
        const desired = answer.includes(question.options[i]!.id);
        const checked = (await control.getAttribute('aria-checked')) === 'true';
        if (desired !== checked && (question.multiple || desired)) await control.click();
      }
      for (let i = 0; i < binding.indices.length; i++) {
        if (
          ((await controls.nth((await rebind()).indices[i]!).getAttribute('aria-checked')) ===
            'true') !==
          answer.includes(question.options[i]!.id)
        )
          throw new ServiceError('field_verification_failed');
      }
      onField();
      continue;
    }
    if (binding.custom === 'moa-radio') {
      signal.throwIfAborted();
      const selected = question.options.findIndex((o) => o.id === answer[0]);
      if (answer.length !== 1 || selected < 0) throw new ServiceError('invalid_form_answer');
      const options = page.locator('.js-question .select-one-and-many');
      const target = options.nth(binding.indices[selected]!);
      if (
        !(await target.evaluate(
          (e) => e.classList.contains('clicked') && !!e.querySelector('.fi-radio-btn-yes-dot'),
        ))
      )
        await target.click({ timeout: 3000 });
      for (let i = 0; i < binding.indices.length; i++) {
        const checked = await options
          .nth((await rebind()).indices[i]!)
          .evaluate(
            (e) => e.classList.contains('clicked') && !!e.querySelector('.fi-radio-btn-yes-dot'),
          );
        if (checked !== (i === selected)) throw new ServiceError('field_verification_failed');
      }
      onField();
      continue;
    }
    const controls = page.locator('input,textarea,select');
    for (let i = 0; i < binding.indices.length; i++) {
      signal.throwIfAborted();
      // Every action rebinds and checks structure; never replay stale element references.
      const currentBinding = await rebind();
      let control = controls.nth(currentBinding.indices[i]!);
      if (question.kind === 'file') {
        if (!answer.length) continue;
        if (!attachment) throw new ServiceError('attachment_resolver_required');
        const file = await attachment(answer[0]!, question);
        if (file.fromDrive) throw new ServiceError('drive_file_requires_picker');
        const accepted = ((await control.getAttribute('accept')) || '')
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean);
        if (
          accepted.length &&
          !accepted.some((a) =>
            a.startsWith('.')
              ? file.name.toLowerCase().endsWith(a)
              : a.endsWith('/*')
                ? file.mimeType.startsWith(a.slice(0, -1))
                : a === file.mimeType,
          )
        )
          throw new ServiceError('attachment_type_not_accepted');
        await applyNativeFile(page, control, question.signature, file, signal);
      } else if (question.kind === 'text') {
        if ((await control.inputValue()) !== answer[0]) await control.fill(answer[0] || '');
        control = controls.nth((await rebind()).indices[i]!);
        if ((await control.inputValue()) !== answer[0])
          throw new ServiceError('field_verification_failed');
      } else if (question.kind === 'select') {
        const values = answer.map(
          (a) => currentBinding.optionValues[question.options.findIndex((o) => o.id === a)]!,
        );
        await control.selectOption(values);
        control = controls.nth((await rebind()).indices[i]!);
        const selected = await control.evaluate((el) =>
          [...(el as HTMLSelectElement).selectedOptions].map((o) => o.value),
        );
        if (hash(selected.slice().sort()) !== hash(values.slice().sort()))
          throw new ServiceError('field_verification_failed');
      } else {
        const checked = answer.includes(question.options[i]!.id);
        if (question.kind === 'radio' && !checked) continue;
        if ((await control.isChecked()) !== checked) {
          try {
            await control.setChecked(checked, { timeout: 1200 });
          } catch {
            // A styled input can be covered by its label. Check state before fallback.
            control = controls.nth((await rebind()).indices[i]!);
            if ((await control.isChecked()) !== checked) {
              if (!matches((await inspectForm(page)).view))
                throw new ServiceError('form_structure_changed');
              const label = await control.evaluateHandle(
                (el) => (el as HTMLInputElement).labels?.[0],
              );
              try {
                const element = label.asElement();
                if (!element) throw new ServiceError('field_not_actionable');
                await element.click({ timeout: 1500 });
              } finally {
                await label.dispose();
              }
            }
          }
        }
        control = controls.nth((await rebind()).indices[i]!);
        if ((await control.isChecked()) !== checked)
          throw new ServiceError('field_verification_failed');
      }
    }
    if (question.kind === 'radio' && !binding.custom) {
      for (let i = 0; i < binding.indices.length; i++)
        if (
          (await controls.nth((await rebind()).indices[i]!).isChecked()) !==
          answer.includes(question.options[i]!.id)
        )
          throw new ServiceError('field_verification_failed');
    }
    onField();
  }
}
export async function formValuesHash(page: Page) {
  const uploadSurfaces = await Promise.all(
    (await page.locator('input[type=file]').all()).map(fileSurface),
  );
  return hash([
    uploadSurfaces,
    await page
      .locator(
        'input,textarea,select,.js-question .select-one-and-many,[role=radio],[role=checkbox],[role=listbox][jsname=W85ice],[draggable=true],[role=listitem] a,fieldset a,section .chk_wrap .answer > button.num',
      )
      .evaluateAll((els) =>
        els
          .filter((el) => !['hidden', 'password'].includes((el as HTMLInputElement).type))
          .map((el) => ({
            value: (el as HTMLInputElement).value,
            checked: (el as HTMLInputElement).checked,
            ariaChecked: el.getAttribute('aria-checked'),
            dropdown: el.matches('[role=listbox][jsname=W85ice]')
              ? [...el.querySelectorAll('[jsname=d9BH4c] [data-value][aria-selected=true]')].map(
                  (e) => e.textContent?.trim(),
                )
              : undefined,
            text: el.matches('[draggable=true],a')
              ? el.getAttribute('aria-label') || el.textContent
              : undefined,
            files: Array.from((el as HTMLInputElement).files || []).map((f) => ({
              name: f.name,
              size: f.size,
              lastModified: f.lastModified,
            })),
            selected: el.matches('.select-one-and-many')
              ? el.classList.contains('clicked')
              : el.matches('section .chk_wrap .answer > button.num')
                ? el.classList.contains('select')
                : undefined,
          })),
      ),
  ]);
}
export async function moaformSnapshot(page: Page) {
  const { view, bindings } = await inspectForm(page);
  const fields = [];
  for (const q of view.questions) {
    const b = bindings.get(q.id)!;
    if (b.custom === 'notice') continue;
    if (b.custom === 'google-select') {
      fields.push({
        label: q.label,
        type: q.kind,
        group: q.id,
        value: await page
          .locator('[role=listbox][jsname=W85ice]')
          .nth(b.indices[0]!)
          .locator('[jsname=d9BH4c] [data-value][aria-selected=true]')
          .allTextContents(),
      });
      continue;
    }
    if (b.custom === 'rank') {
      fields.push({
        label: q.label,
        type: q.kind,
        group: q.id,
        value: (await rankOrder(page.locator(rankLists).nth(b.indices[0]!))).join(' → '),
      });
      continue;
    }
    if (b.custom === 'picker') {
      const { container } = await pickerContainer(page, b.indices[0]!);
      fields.push({
        label: q.label,
        type: q.kind,
        group: q.id,
        value: await container.locator('a').allTextContents(),
      });
      continue;
    }
    if (
      b.custom === 'moa-radio' ||
      b.custom === 'aria-choice' ||
      b.custom === 'ox-choice' ||
      b.custom === 'numbered-choice'
    ) {
      for (let i = 0; i < b.indices.length; i++)
        fields.push({
          label: q.label,
          type: q.kind,
          group: q.id,
          optionLabel: q.options[i]!.label,
          value: q.options[i]!.label,
          checked: await page
            .locator(
              b.custom === 'aria-choice'
                ? '[role=radio],[role=checkbox]'
                : b.custom === 'ox-choice'
                  ? 'section#quiz [role=group] > button.opt'
                  : b.custom === 'numbered-choice'
                    ? 'section .chk_wrap .answer > button.num'
                    : '.js-question .select-one-and-many',
            )
            .nth(b.indices[i]!)
            .evaluate((e) =>
              e.hasAttribute('aria-checked')
                ? e.getAttribute('aria-checked') === 'true'
                : e.matches('button.opt')
                  ? e.getAttribute('aria-pressed') === 'true'
                  : e.matches('button.num')
                    ? e.classList.contains('select')
                    : e.classList.contains('clicked'),
            ),
        });
    } else {
      for (let i = 0; i < b.indices.length; i++) {
        const control = page.locator('input,textarea,select').nth(b.indices[i]!);
        const choice = ['radio', 'checkbox'].includes(q.kind);
        fields.push({
          label: q.label,
          type: q.kind,
          group: q.id,
          optionLabel: choice ? q.options[i]?.label : undefined,
          checked: choice ? await control.isChecked() : undefined,
          value:
            q.kind === 'file'
              ? (await verifiedFileName(page, control, q.signature)) ||
                (await control.evaluate((el) =>
                  Array.from((el as HTMLInputElement).files || [])
                    .map((f) => f.name)
                    .join(', '),
                ))
              : await control.inputValue(),
          displayValue:
            q.kind === 'select'
              ? await control.evaluate((el) =>
                  Array.from((el as HTMLSelectElement).selectedOptions).map((o) => o.label),
                )
              : undefined,
        });
      }
    }
  }
  return [{ action: page.url(), fields }];
}
export async function verifyFormInput(page: Page, expected: FormView, buttonId: string) {
  const fresh = await inspectForm(page);
  if (fresh.view.fingerprint !== expected.fingerprint)
    throw new ServiceError('form_structure_changed');
  const button = expected.buttons.find((b) => b.id === buttonId);
  if (!button) throw new ServiceError('unobserved_form_button');
  const locator = page
    .locator('button,input[type=submit],input[type=image],[role=button],a[onclick]')
    .nth(fresh.buttonBindings.get(buttonId)!);
  const valid = await locator.evaluate(
    (el) => ((el as HTMLButtonElement).form || el.closest('form'))?.checkValidity() ?? true,
  );
  if (!valid) throw new ServiceError('form_validation_failed');
  return locator;
}
export async function advanceForm(
  page: Page,
  expected: FormView,
  buttonId: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const locator = await verifyFormInput(page, expected, buttonId);
  signal.throwIfAborted();
  await locator.click({ timeout: 6000 });
  await page.waitForLoadState('domcontentloaded');
  await page.waitForTimeout(200);
}
