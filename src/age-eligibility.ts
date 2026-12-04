// Ages are whole years. A decade describes all ten possible ages, including its edges.
type Range = { min: number; max: number };
const compact = (value: string) =>
  value
    .normalize('NFKC')
    .replace(/\s+/g, '')
    .replace(/만(?=\d)/g, '');
export function ageKey(key: string) {
  return /^(?:age(?:range|group|band)?|연령대?|나이대?|만나이)$/i.test(key.replace(/[ _-]/g, ''));
}
export function isAgeCondition({ key, acceptedValues }: { key: string; acceptedValues: string[] }) {
  return ageKey(key) || (key === 'adult' && acceptedValues.some((v) => /\d/.test(v)));
}
export const seoulDay = (now: number) =>
  new Date(now).toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' });

function ageRange(text: string): Range | undefined {
  const x = compact(text);
  const band = /^(\d{1,2}0)대$/.exec(x);
  if (band) return { min: +band[1]!, max: +band[1]! + 9 };
  const span =
    /^(\d{1,3})(?:세|살)?[~∼–-](\d{1,3})(?:세|살)$/.exec(x) ||
    /^(\d{1,3})세이상(\d{1,3})세이하$/.exec(x);
  if (span && +span[1]! <= +span[2]!) return { min: +span[1]!, max: +span[2]! };
  const bound = /^(\d{1,3})(?:세|살)(이상|초과|이하|미만)?$/.exec(x);
  if (!bound) return;
  const n = +bound[1]!;
  switch (bound[2]) {
    case '이상':
      return { min: n, max: Infinity };
    case '초과':
      return { min: n + 1, max: Infinity };
    case '이하':
      return { min: 0, max: n };
    case '미만':
      return { min: 0, max: n - 1 };
    default:
      return { min: n, max: n };
  }
}

// Only compare thresholds actually stated for participants in the saved quote.
// A model extracting just the lower bound, a parent's age, or a dated exception cannot grant entry.
function observedRanges(values: string[], quote: string): Range[] | undefined {
  let rest = compact(quote);
  const terms = values.map(compact);
  if (!terms.length || (terms.length > 1 && !terms.every((t) => /^\d{1,2}0대$/.test(t)))) return;
  const ranges: Range[] = [];
  for (const term of terms) {
    const range = ageRange(term);
    if (!range) return;
    const literal = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const token = new RegExp('(?<!\\d)' + literal + '(?!\\d)', 'g');
    if (!token.test(rest)) return;
    rest = rest.replace(token, ' ');
    // A notice may restate exactly the same minimum as an exclusion in the next sentence.
    if (terms.length === 1 && range.max === Infinity)
      rest = rest.replace(
        new RegExp('(?<!\\d)' + range.min + '세미만은참여가제한됩니다[.]?', 'g'),
        ' ',
      );
    ranges.push(range);
  }
  if (
    /\d+(?:세|살|대|년|월|일)|이상|이하|미만|초과|이전|이후|제외|불가|제한|아니|아닌|아닙|아님|않|없|미해당|대상외|금지|불허|불가능|보호자|부모|자녀|동반|예외|기준|당시|초반|중반|후반|우대|가산|권장|세는나이|연나이|출생|미성년|성인만/.test(
      rest,
    )
  )
    return;
  return ranges;
}

export function currentAge(birthDate: string, now: number) {
  const day = seoulDay(now);
  if (birthDate > day) return;
  return (
    Number(day.slice(0, 4)) -
    Number(birthDate.slice(0, 4)) -
    Number(day.slice(5) < birthDate.slice(5))
  );
}

export function checkAge(
  values: string[],
  quote: string,
  profile: {
    band: string;
    birthDate?: string;
    fact?: string;
  },
  now: number,
): { value?: 'yes' | 'no'; basis: string } {
  const ranges = observedRanges(values, quote);
  if (!ranges) return { basis: '연령 조건의 원문과 적용 기준을 직접 확인하세요.' };
  const birthdayAge = profile.birthDate ? currentAge(profile.birthDate, now) : undefined;
  let person = ageRange(profile.band.replace(/\s*(초반|중반|후반)$/, ''));
  let basis = '저장된 연령대';
  if (birthdayAge !== undefined) {
    person = { min: birthdayAge, max: birthdayAge };
    basis = '저장된 생년월일로 계산한 만 나이';
  } else if (profile.fact) {
    person = ageRange(profile.fact.trim().replace(/^(\d{1,3})$/, '$1세'));
    if (!person) return { basis: '운영 탭에 저장한 연령 자격의 값을 확인하세요.' };
    basis = '운영 탭의 연령 자격';
  }
  if (!person) return { basis: '프로필에 연령대나 생년월일을 추가하거나 이 행사에서 확인하세요.' };
  if (ranges.every((r) => person.max < r.min || person.min > r.max)) return { value: 'no', basis };
  // Adjacent accepted decades may together cover a participant's whole saved interval.
  let next = person.min;
  for (const r of ranges.sort((a, b) => a.min - b.min)) {
    if (r.min > next) break;
    if (r.max >= person.max) return { value: 'yes', basis };
    next = Math.max(next, r.max + 1);
  }
  return {
    basis: '저장된 연령 범위가 조건 경계에 걸립니다. 생년월일을 추가하거나 이 행사에서 확인하세요.',
  };
}
