import type { BrowserContext, Route } from 'playwright';
import { ServiceError } from './auth.js';

const reasons = {
  local: '응모창 검토 중에는 외부 전송을 차단합니다. 검토 중인 응모창을 먼저 확인하세요.',
  readonly: '읽기 전용 탭에서 전송을 차단했습니다. 제출 여부는 해당 작업에서 확인하세요.',
  dm: 'DM 확인 범위를 벗어난 이동을 차단했습니다.',
  unbound:
    '새 탭의 소속이나 조회 전용 요청임을 확인할 수 없어 차단했습니다. 전송은 반복하지 마세요.',
  private_network_blocked: '내부 네트워크 주소로의 이동을 차단했습니다.',
  unsupported_url: '허용되지 않은 주소 형식 또는 포트입니다.',
  invalid_url: '주소 형식을 확인할 수 없습니다.',
  unknown: '주소 또는 연결 상태를 검증하지 못해 이동을 차단했습니다.',
};
const recent = new WeakMap<BrowserContext, { at: number; reason: string }>();
export function lastNavigationBlock(context?: BrowserContext) {
  return context && recent.get(context);
}

// Do not retain URLs, query strings, form contents or raw exception messages.
export function blockNavigation(
  context: BrowserContext,
  route: Route,
  reason: keyof typeof reasons,
) {
  if (route.request().isNavigationRequest())
    recent.set(context, { at: Date.now(), reason: reasons[reason] });
  return route.abort('blockedbyclient');
}

export function validationBlock(error: unknown) {
  if (error instanceof ServiceError) {
    const code = error.code;
    if (code === 'private_network_blocked' || code === 'invalid_url' || code === 'unsupported_url')
      return code;
  }
  return 'unknown';
}

// Chromium may dispatch a popup's first document before Playwright knows its frame.
// Never treat a missing frame as permission for writes or arbitrary form queries.
export function publicPopupRead(route: Route, error: unknown) {
  const request = route.request();
  if (
    !(
      error instanceof Error &&
      error.message.includes('Frame for this navigation request is not available')
    ) ||
    !request.isNavigationRequest() ||
    request.resourceType() !== 'document' ||
    request.method() !== 'GET' ||
    request.postDataBuffer() !== null ||
    request.redirectedFrom()
  )
    return false;
  const url = new URL(request.url());
  return [...url.searchParams].every(
    ([key, value]) =>
      /^(menuNo|nttId|page|pageIndex|pageNo|boardNo|eventNo)$/i.test(key) &&
      /^\d{1,10}$/.test(value),
  );
}
