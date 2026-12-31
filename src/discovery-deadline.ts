// Only explicit closing dates in the same link/card count. A publication,
// announcement or start date alone says nothing about eligibility.
export function expiredLinkReason(raw: string, now = Date.now()) {
  const text = raw.replace(/\s+/g, ' ').trim();
  if (/연장|재개|추가\s*모집|[0-9]+\s*건|모아보기|모음|상시|매월|매주/.test(text)) return;
  if (
    /^(?:\[|【|\()\s*(?:접수|응모|이벤트)?\s*(?:마감|종료)\s*[\]】)]/.test(text) ||
    /(?:접수|응모|참여|이벤트)\s*(?:가|는)?\s*(?:종료|마감)(?:되었습니다|됐습니다)/.test(text)
  )
    return '링크에 접수 종료가 명시되었습니다.';
  const dates = [
    ...text.matchAll(
      /(?<!\d)(?:(20\d{2})\s*[년./-]\s*)?(\d{1,2})\s*[월./-]\s*(\d{1,2})(?!\d)\s*(?:일|\.)?(?:\s*\([월화수목금토일]\))?/g,
    ),
  ];
  const ends = dates.filter((m) => {
    const before = text.slice(0, m.index).trimEnd();
    const after = text.slice(m.index! + m[0].length).trimStart();
    if (/^[~∼~-]|^(?:부터|시작|발표|게시)/.test(after)) return false;
    return (
      /(?:마감(?:일|일시)?\s*[:：]?|[~∼])$/.test(before) ||
      /^(?:(?:오전|오후|밤)?\s*\d{1,2}(?:시|:)\s*\d{0,2}분?\s*)?(?:까지|마감)/.test(after)
    );
  });
  if (ends.length !== 1) return;
  const end = ends[0]!;
  const today = new Date(now + 9 * 3600000).toISOString().slice(0, 10);
  const year = Number(end[1] || today.slice(0, 4)),
    month = Number(end[2]),
    day = Number(end[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return;
  const iso = date.toISOString().slice(0, 10);
  // Yearless dates near New Year may refer to a future campaign.
  if (
    !end[1] &&
    (dates.some((d) => d[1] && Number(d[1]) !== year) ||
      Date.parse(today) - date.getTime() > 45 * 86400000)
  )
    return;
  if (iso < today) return '접수 마감일이 지난 링크입니다 (' + iso + ', 한국 시간).';
}
