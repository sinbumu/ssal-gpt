import test from 'node:test';
import assert from 'node:assert/strict';
import { expiredLinkReason } from '../src/discovery-deadline.js';
import {
  observeDiscovery,
  selectedDiscoveryLink,
  nextDiscoverySource,
  discoveryState,
} from '../src/discovery.js';
import type { Job } from '../src/store.js';
import type { Observation } from '../src/browser.js';
test('KST deadline requires a clear end date and preserves announcements, extensions and year rollover', () => {
  const now = Date.parse('2026-12-30T15:01:00Z');
  for (const text of [
    '12월 21일 밤 11시 59분 마감',
    '마감일: 2026-12-30',
    '응모기간 12/1~12/30',
    '[종료] 퀴즈',
    '설문 2026년 12월 30일까지',
  ])
    assert.ok(expiredLinkReason(text, now), text);
  for (const text of [
    '12월 29일 발표',
    '마감 1/3',
    '12월 31일까지',
    '12/25까지 연장',
    '12월 1일~1월 1일',
    '마감 2026.02.30',
    '2026년 12월 1일 게시',
    '12/15 마감 1/1 마감',
    '12월 25일 마감 모음',
    '2026.12.30부터',
  ])
    assert.equal(expiredLinkReason(text, now), undefined, text);
});
test('auto and model-selected routes both skip expired form rows and chat invites', () => {
  const j = { goal: '이벤트', steps: 1, maxSteps: 60 } as Job;
  const [old, chat, next] = [
    'https://form.naver.com/response/old',
    'https://open.kakao.com/o/invite',
    'https://example.org/event/quiz',
  ];
  const o = {
    url: 'https://example.org/list',
    elements: [
      { href: old, label: '설문', context: '설문 마감일 2020.12.21' },
      { href: chat, label: '이벤트 공지방 들어가기' },
      { href: next, label: '퀴즈 이벤트' },
    ],
  } as Observation;
  observeDiscovery(j, o);
  assert.equal(selectedDiscoveryLink(j, o, old), undefined);
  assert.equal(selectedDiscoveryLink(j, o, chat), undefined);
  assert.equal(nextDiscoverySource(j)?.url, next);
  assert.equal(discoveryState(j).filteredLinks?.length, 2);
});

test('today with an explicit local cutoff excludes only elapsed times', () => {
  const now = Date.parse('2026-12-31T18:01:00+09:00');
  for (const label of ['오늘 18시 마감', '금일 오후 6시 마감', '오늘 17:30 마감'])
    assert.ok(expiredLinkReason(label, now));
  for (const label of [
    '오늘 18:01 마감',
    '오늘 18:30 마감',
    '오늘 6시 마감',
    '오늘 18시 마감 연장',
    '오늘 18시 마감 UTC',
    '오늘 마감',
    '오늘 17시 마감 내일 18시 마감',
  ])
    assert.equal(expiredLinkReason(label, now), undefined, label);
});
