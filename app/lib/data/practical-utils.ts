// 실기 평가기준 공용 헬퍼 — 자격별 탭 구성, 평가항목 수, 옛 종목 주소 호환.
// 홈페이지 화면과 앱(moducm-ios 가 이 파일을 그대로 복사해 쓴다)이 같은 규칙을 쓰도록 한곳에 둔다.
// 앱에서도 돌아가야 하므로 이 파일에는 React·Next·Node 전용 코드를 넣지 않는다.
import {
  practicalSports,
  type PracticalSport,
  type PracticalSection,
} from "./practical_sports";

export interface CertTab {
  cert: string;
  sections: PracticalSection[];
}

// 탭 표시 순서: 2급 → 1급 → 유소년·노인
const CERT_ORDER: Record<string, number> = {
  "생활2급": 1, "전문2급": 2, "장애인2급": 3,
  "생활1급": 11, "전문1급": 12, "장애인1급": 13,
  "유소년": 21, "노인": 22,
};

/** 한 평가 블록이 여러 자격에 적용되면 자격마다 탭을 하나씩 만든다. */
export function certTabsOf(sport: PracticalSport): CertTab[] {
  if (!sport.evaluations) return [];
  return sport.evaluations
    .flatMap((ev) => ev.applies.map((cert) => ({ cert: cert as string, sections: ev.sections })))
    .sort((a, b) => (CERT_ORDER[a.cert] ?? 99) - (CERT_ORDER[b.cert] ?? 99));
}

/** 화면에 보여줄 섹션 — 자격 탭이 있으면 선택된(없으면 첫) 탭, 없으면 종목 공통 섹션. */
export function sectionsOf(sport: PracticalSport, cert?: string | null): PracticalSection[] {
  const tabs = certTabsOf(sport);
  if (tabs.length === 0) return sport.sections ?? [];
  return (tabs.find((t) => t.cert === cert) ?? tabs[0]).sections;
}

/** 목록에 표시하는 평가항목 수 — 처음 열리는 탭 기준. */
export function practicalItemCount(sport: PracticalSport): number {
  return sectionsOf(sport).reduce((a, s) => a + s.items.length, 0);
}

/** 종목 검색용 문자열 — 종목명 + 응시 가능한 자격명 ("장애인"으로 검색하면 장애인 자격이 있는 종목이 나온다). */
export function practicalSearchText(sport: PracticalSport): string {
  return [sport.name, ...certTabsOf(sport).map((t) => t.cert)].join(" ").toLowerCase();
}

// ── 옛 종목 주소 호환 ──────────────────────────────────────────────
// 2026-05 이전에는 "골프 1급"(golf_1), "농구[장애인]"(basketball_disabled) 처럼 급수·장애인이
// 별도 종목이었다. 지금은 한 종목 안의 자격 탭이므로, 예전에 공유된 링크와 저장된 즐겨찾기를
// 새 종목 + 해당 자격 탭으로 이어 준다.
const LEGACY_BASE_ID: Record<string, string> = {
  dancesport: "dancesports",
  shooting: "sakyeok",
  horseriding: "horse",
};

// 종목 목록별 id 색인 (앱은 서버에서 받은 최신 목록을 넘긴다)
const indexCache = new WeakMap<readonly PracticalSport[], Map<string, PracticalSport>>();
function indexOf(sports: readonly PracticalSport[]): Map<string, PracticalSport> {
  let index = indexCache.get(sports);
  if (!index) {
    index = new Map(sports.map((s) => [s.id, s]));
    indexCache.set(sports, index);
  }
  return index;
}

export function resolvePracticalSport(
  rawId: string,
  sports: readonly PracticalSport[] = practicalSports,
): { sport: PracticalSport; cert: string | null } | null {
  const SPORT_BY_ID = indexOf(sports);
  const exact = SPORT_BY_ID.get(rawId);
  if (exact) return { sport: exact, cert: null };

  const m = rawId.match(/^(.+?)(_disabled)?(?:_([12]))?$/);
  if (!m) return null;
  const [, base, disabled, grade] = m;
  if (!disabled && !grade) return null;

  const baseId = LEGACY_BASE_ID[base] ?? base;
  // 골볼·보치아처럼 장애인 전용 종목은 지금도 "…_disabled" 로 남아 있다.
  const sport =
    (disabled ? SPORT_BY_ID.get(`${baseId}_disabled`) : undefined) ?? SPORT_BY_ID.get(baseId);
  if (!sport) return null;

  const tabs = certTabsOf(sport);
  const pick = (test: (cert: string) => boolean) => tabs.find((t) => test(t.cert))?.cert ?? null;
  let cert: string | null = null;
  if (disabled) {
    cert =
      (grade ? pick((c) => c === `장애인${grade}급`) : null) ?? pick((c) => c.startsWith("장애인"));
  } else if (grade) {
    cert = pick((c) => !c.startsWith("장애인") && c.endsWith(`${grade}급`));
  }
  return { sport, cert };
}
