import { NextResponse } from "next/server";
import { supabase } from "@/app/lib/supabase";
import { requireCrmContext, isCrmError } from "@/app/lib/crm-auth";
import { ctxHasPermission } from "@/app/lib/crm-permissions";
import { cached, crmCacheKey } from "@/app/lib/cache";
import { fetchSales, saleCategory } from "@/app/lib/crm-sales";
import { fetchIssuanceSales, fetchRefundSales } from "@/app/lib/crm-sales-issuance";

export const dynamic = "force-dynamic";

/**
 * GET /api/crm/dashboard/summary?period=day|week|month
 * 대시보드 종합 통계 (KST).
 *
 * 회원 통계는 오늘 기준 스냅샷 (활성 상품 유무). 지난 기간을 보면 그 기간 마지막 날 기준(members.as_of).
 * 신규가입/재등록/출석/매출/수업은 period 창(day: 오늘, week: 최근 7일, month: 이번달 1일~오늘).
 */
type Gender = "M" | "F" | "N" | null;

interface GenderCount {
  count: number;
  male: number;
  female: number;
}

interface GenderRevenue {
  male: number;
  female: number;
}

function emptyGC(): GenderCount {
  return { count: 0, male: 0, female: 0 };
}

function addGender(bucket: GenderCount, g: Gender) {
  bucket.count += 1;
  if (g === "M") bucket.male += 1;
  else if (g === "F") bucket.female += 1;
}

function kstYmd(d?: Date): string {
  const now = d ?? new Date();
  const k = new Date(now.getTime() + 9 * 3600 * 1000);
  return k.toISOString().slice(0, 10);
}
function shiftYmd(ymd: string, days: number): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
function firstOfMonth(ymd: string): string {
  return `${ymd.slice(0, 7)}-01`;
}

function classifyLessonKind(label: string | null): "personal" | "group" | "ot" {
  const text = (label ?? "").toLowerCase();
  if (text.includes("group") || text.includes("그룹")) return "group";
  if (text.includes("ot") || text.includes("오티") || text.includes("오리엔테이션")) return "ot";
  return "personal";
}

async function paginateAll<T>(
  build: (from: number, to: number) => { then: (fn: (r: unknown) => void) => unknown },
  chunk = 1000
): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += chunk) {
    const to = from + chunk - 1;
    const res = (await build(from, to)) as { data: T[] | null; error: unknown };
    if (res.error) throw res.error;
    const rows = res.data ?? [];
    out.push(...rows);
    if (rows.length < chunk) break;
  }
  return out;
}

export async function GET(request: Request) {
  const ctx = await requireCrmContext(request);
  if (isCrmError(ctx)) return ctx;
  // 센터 대시보드는 센터 전체 매출·미수금 포함 → 재무 열람 권한 필수(H1).
  // 강사/개인(solo)은 프론트에서 별도 트레이너 대시보드로 분기되어 여기 접근 안 함.
  if (!(await ctxHasPermission(ctx, "stats.view"))) {
    return NextResponse.json({ error: "통계 열람 권한이 없습니다" }, { status: 403 });
  }

  const url = new URL(request.url);
  const period = (url.searchParams.get("period") ?? "month") as
    | "day"
    | "week"
    | "month"
    | "month_select"
    | "range";

  const today = kstYmd();
  const ymdRe = /^\d{4}-\d{2}-\d{2}$/;
  const fromParam = url.searchParams.get("from");
  const toParam = url.searchParams.get("to");

  let from: string;
  let rangeEnd: string; // 조회 구간의 '포함' 종료일(응답 range.to)
  if ((period === "month_select" || period === "range") && fromParam && toParam && ymdRe.test(fromParam) && ymdRe.test(toParam) && fromParam <= toParam) {
    // 월선택·기간선택 — 명시 구간. 종료일은 오늘을 넘지 않도록 캡.
    from = fromParam;
    rangeEnd = toParam > today ? today : toParam;
  } else if (period === "day") {
    from = today;
    rangeEnd = today;
  } else if (period === "week") {
    from = shiftYmd(today, -6);
    rangeEnd = today;
  } else {
    from = firstOfMonth(today);
    rangeEnd = today;
  }
  const toExcl = shiftYmd(rangeEnd, 1); // to (exclusive)

  // 대시보드 요약은 가장 자주 열고 무거움(회원 전체 스캔) → 30초 캐시.
  const cacheKey = crmCacheKey(ctx, "dashboard:summary", `${period}:${from}:${rangeEnd}:${today}`);
  const payload = await cached(cacheKey, 30, async () => {
  // 회원 전체 (성별·POS 스냅샷 필드 포함).
  // crm_passes/memberships 정식 임포트 전이라 final_expire_at·registered_at·registration_type 을
  // 활성/신규/재등록 판정에 사용.
  const members = await paginateAll<{
    id: number;
    gender: Gender;
    created_at: string;
    registered_at: string | null;
    first_registered_at: string | null;
    final_expire_at: string | null;
    last_attended_at: string | null;
    registration_type: string | null;
  }>((f, t) =>
    supabase
      .from("crm_members")
      .select("id, gender, created_at, registered_at, first_registered_at, final_expire_at, last_attended_at, registration_type")
      .eq("center_id", ctx.centerId)
      .eq("status", "active")
      .range(f, t)
  );

  const genderById = new Map<number, Gender>();
  for (const m of members) genderById.set(m.id, m.gender);

  // 활성 상품 보유 회원 집합 (정식 pass/membership 이 있으면 우선 사용)
  const [validPasses, validMemberships] = await Promise.all([
    paginateAll<{
      member_id: number;
      lesson_kind: string | null;
      remaining_sessions: number | null;
      total_sessions: number | null;
      expires_at: string;
      outstanding_won: number | null;
      payment_status: string | null;
    }>((f, t) =>
      supabase
        .from("crm_passes")
        .select("member_id, lesson_kind, remaining_sessions, total_sessions, expires_at, outstanding_won, payment_status")
        .eq("center_id", ctx.centerId)
        .eq("status", "valid")
        .gte("expires_at", today)
        .range(f, t)
    ),
    paginateAll<{
      member_id: number;
      expires_at: string;
      outstanding_won: number | null;
      payment_status: string | null;
    }>((f, t) =>
      supabase
        .from("crm_memberships")
        .select("member_id, expires_at, outstanding_won, payment_status")
        .eq("center_id", ctx.centerId)
        .eq("status", "valid")
        .gte("expires_at", today)
        .range(f, t)
    ),
  ]);
  // 🚨 횟수제 수강권을 다 쓴 경우(잔여 0)는 '유효'로 세지 않는다 — 회원 목록(crm-member-list-detail)과 같은 기준.
  //    무기한(9999-12-31) 수강권은 회차를 다 써도 status=valid 로 남아, 대시보드만 유효회원이 많게 나왔다(2026-12-02).
  const usablePasses = validPasses.filter(
    (p) => !((p.total_sessions ?? 0) > 0 && (p.remaining_sessions ?? 0) <= 0)
  );
  const activeMemberIds = new Set<number>([
    ...usablePasses.map((p) => p.member_id),
    ...validMemberships.map((m) => m.member_id),
  ]);
  const activePassMemberIds = new Set<number>(usablePasses.map((p) => p.member_id));
  const activeExpiryByMember = new Map<number, string>();
  const feedExpiry = (memberId: number, expiresAt: string | null) => {
    if (!expiresAt) return;
    const prev = activeExpiryByMember.get(memberId);
    if (!prev || expiresAt > prev) activeExpiryByMember.set(memberId, expiresAt);
  };
  for (const p of usablePasses) feedExpiry(p.member_id, p.expires_at);
  for (const m of validMemberships) feedExpiry(m.member_id, m.expires_at);

  const outstandingByMember = new Map<number, number>();
  let lessonOutstanding = 0;
  let membershipOutstanding = 0;
  const feedOutstanding = (memberId: number, amount: number | null | undefined, paymentStatus: string | null | undefined, kind: "lesson" | "membership") => {
    const won = Math.max(0, Number(amount) || 0);
    if (won <= 0 && paymentStatus !== "unpaid" && paymentStatus !== "partial") return;
    outstandingByMember.set(memberId, (outstandingByMember.get(memberId) ?? 0) + won);
    if (kind === "lesson") lessonOutstanding += won;
    else membershipOutstanding += won;
  };
  for (const p of validPasses) feedOutstanding(p.member_id, p.outstanding_won, p.payment_status, "lesson");
  for (const m of validMemberships) feedOutstanding(m.member_id, m.outstanding_won, m.payment_status, "membership");

  // 홀딩(일시정지) 중인 회원 — is_paused 플래그가 아니라 실제 홀딩 기간(crm_pauses) 기준.
  // 오늘이 start_date ~ end_date 안에 있는 active 홀딩 기록의 회원을 중복 없이 센다.
  const activePauses = await paginateAll<{ member_id: number }>((f, t) =>
    supabase
      .from("crm_pauses")
      .select("member_id")
      .eq("center_id", ctx.centerId)
      .eq("status", "active")
      .lte("start_date", today)
      .gte("end_date", today)
      .range(f, t)
  );
  const holdingMemberIds = new Set<number>(activePauses.map((p) => p.member_id));

  /* ── 과거 시점 스냅샷 (월선택·기간선택으로 지난 기간을 볼 때) ──────────────
     전체·유효·만기·홀딩 회원 수를 '조회 기간 마지막 날' 기준으로 다시 센다.
       회원권 : 구매/시작일 ≤ 기준일 ≤ 만료일
       수강권 : 위와 같고, 기준일 시점 잔여 회차 > 0
                (그때 잔여 = 지금 잔여 + 기준일 이후에 소진된 수업 수)
       홀딩   : 기준일이 홀딩 기간 안
     나중에 환불된 상품은 환불한 날 전까지 유효로 센다(환불 기록 crm_payment_refunds 기준).
     한계 — 만료일·홀딩이 나중에 수정됐으면 수정된 값으로 센다.
     '오늘 할 일' 성격의 값(만료 임박·미출석·미수금)은 계속 오늘 기준이다. */
  const isPast = rangeEnd < today;
  const snapYmd = isPast ? rangeEnd : today;
  let snapActiveIds = activeMemberIds;
  let snapPassIds = activePassMemberIds;
  let snapMembershipIds = new Set<number>(validMemberships.map((m) => m.member_id));
  let snapHoldingIds = holdingMemberIds;
  if (isPast) {
    const snapNext = shiftYmd(snapYmd, 1);
    const [pastMemberships, pastPasses, laterConsumed, pastPauses, laterRefunds] = await Promise.all([
      paginateAll<{ id: number; member_id: number; start_date: string; purchased_at: string | null; status: string }>((f, t) =>
        supabase
          .from("crm_memberships")
          .select("id, member_id, start_date, purchased_at, status")
          .eq("center_id", ctx.centerId)
          .gte("expires_at", snapYmd)
          .order("id", { ascending: true })
          .range(f, t)
      ),
      paginateAll<{
        id: number;
        member_id: number;
        issued_at: string;
        start_date: string;
        total_sessions: number | null;
        remaining_sessions: number | null;
        status: string;
      }>((f, t) =>
        supabase
          .from("crm_passes")
          .select("id, member_id, issued_at, start_date, total_sessions, remaining_sessions, status")
          .eq("center_id", ctx.centerId)
          .gte("expires_at", snapYmd)
          .order("id", { ascending: true })
          .range(f, t)
      ),
      paginateAll<{ pass_id: number | null }>((f, t) =>
        supabase
          .from("crm_reservations")
          .select("pass_id")
          .eq("center_id", ctx.centerId)
          .eq("consumed", true)
          .not("pass_id", "is", null)
          .gte("starts_at", `${snapNext}T00:00:00+09:00`)
          .order("id", { ascending: true })
          .range(f, t)
      ),
      paginateAll<{ member_id: number }>((f, t) =>
        supabase
          .from("crm_pauses")
          .select("member_id")
          .eq("center_id", ctx.centerId)
          .eq("status", "active")
          .lte("start_date", snapYmd)
          .gte("end_date", snapYmd)
          .order("id", { ascending: true })
          .range(f, t)
      ),
      // 기준일 '다음 날 이후'에 환불된 결제 — 그 상품은 기준일엔 아직 유효했다
      paginateAll<{ payment_id: number | null }>((f, t) =>
        supabase
          .from("crm_payment_refunds")
          .select("payment_id")
          .eq("center_id", ctx.centerId)
          .not("payment_id", "is", null)
          .gte("refunded_at", `${snapNext}T00:00:00+09:00`)
          .order("id", { ascending: true })
          .range(f, t)
      ),
    ]);
    // 환불된 상품은 '기준일 뒤에 환불된 것'만 유효로 센다(환불 전까지는 유효했으므로).
    // 환불 기록이 없는 옛 환불 건은 환불일을 알 수 없어 제외한다.
    const refundedLaterMembershipIds = new Set<number>();
    const refundedLaterPassIds = new Set<number>();
    const laterRefundPayIds = Array.from(
      new Set(laterRefunds.map((r) => r.payment_id).filter((v): v is number => !!v))
    );
    for (let i = 0; i < laterRefundPayIds.length; i += 300) {
      const { data: pays } = await supabase
        .from("crm_payments")
        .select("membership_id, pass_id")
        .eq("center_id", ctx.centerId)
        .in("id", laterRefundPayIds.slice(i, i + 300));
      for (const p of pays ?? []) {
        if (p.membership_id) refundedLaterMembershipIds.add(p.membership_id as number);
        if (p.pass_id) refundedLaterPassIds.add(p.pass_id as number);
      }
    }
    const consumedLater = new Map<number, number>();
    for (const r of laterConsumed) {
      if (r.pass_id) consumedLater.set(r.pass_id, (consumedLater.get(r.pass_id) ?? 0) + 1);
    }
    snapMembershipIds = new Set<number>();
    for (const m of pastMemberships) {
      if (m.status === "refunded" && !refundedLaterMembershipIds.has(m.id)) continue;
      const began = m.purchased_at && m.purchased_at < m.start_date ? m.purchased_at : m.start_date;
      if (began <= snapYmd) snapMembershipIds.add(m.member_id);
    }
    snapPassIds = new Set<number>();
    for (const p of pastPasses) {
      if (p.status === "refunded" && !refundedLaterPassIds.has(p.id)) continue;
      const began = p.issued_at < p.start_date ? p.issued_at : p.start_date;
      if (began > snapYmd) continue;
      const remainingThen = (p.remaining_sessions ?? 0) + (consumedLater.get(p.id) ?? 0);
      if ((p.total_sessions ?? 0) > 0 && remainingThen <= 0) continue;
      snapPassIds.add(p.member_id);
    }
    snapActiveIds = new Set<number>([...snapPassIds, ...snapMembershipIds]);
    snapHoldingIds = new Set<number>(pastPauses.map((p) => p.member_id));
  }

  // 회원 통계 집계
  const totalMembers = emptyGC();
  const holdingMembers = emptyGC();
  const activeMembers = emptyGC();
  const expiredMembers = emptyGC();
  const newMembers = emptyGC();
  const reregisteredMembers = emptyGC();
  const inactive15dMembers = emptyGC();
  const inactiveCutoff = shiftYmd(today, -15);

  // 유효 회원 중 신규/재등록 구성 (도넛용, period 무관)
  let activeNew = 0;
  let activeRenewal = 0;
  let activeUnknown = 0;
  let activeLesson = 0;
  let activeMembershipOnly = 0;
  let expiring7d = 0;
  let expiring30d = 0;

  for (const m of members) {
    // 활성(오늘): 정식 데이터 우선 → 없으면 POS 스냅샷 final_expire_at
    const isActive =
      activeMemberIds.has(m.id) ||
      (m.final_expire_at !== null && m.final_expire_at >= today);

    // ── 회원 수 카드 = 스냅샷 기준일(지난 기간이면 그 마지막 날, 아니면 오늘) ──
    // 지난 기간이면 그날까지 등록된 회원만 센다.
    const joinedYmd = (m.first_registered_at ?? m.registered_at ?? m.created_at ?? "").slice(0, 10);
    if (!isPast || joinedYmd <= snapYmd) {
      addGender(totalMembers, m.gender);
      if (snapHoldingIds.has(m.id)) addGender(holdingMembers, m.gender);
      const snapActive = isPast ? snapActiveIds.has(m.id) : isActive;
      if (snapActive) {
        addGender(activeMembers, m.gender);
        if (m.registration_type === "재등록") activeRenewal += 1;
        else if (m.registration_type === "신규") activeNew += 1;
        else activeUnknown += 1;

        if (snapPassIds.has(m.id)) activeLesson += 1;
        else activeMembershipOnly += 1;
      } else addGender(expiredMembers, m.gender);
    }

    // ── 오늘 할 일(미출석·만료 임박)은 항상 오늘 기준 ──
    if (isActive) {
      const lastAttended = (m.last_attended_at ?? "").slice(0, 10);
      if (!lastAttended || lastAttended <= inactiveCutoff) {
        addGender(inactive15dMembers, m.gender);
      }
      const activeExpiry = activeExpiryByMember.get(m.id) ?? m.final_expire_at;
      if (activeExpiry) {
        if (activeExpiry <= shiftYmd(today, 7)) expiring7d += 1;
        if (activeExpiry <= shiftYmd(today, 30)) expiring30d += 1;
      }
    }

    // 신규/재등록 기준 = 최초 등록일. registered_at 은 '최근 등록일' 로 자동 갱신되므로
    // 집계에 쓰면 재구매 회원이 매달 신규로 잡힌다 → first_registered_at 우선.
    const anchorYmd = (m.first_registered_at ?? m.registered_at ?? m.created_at ?? "").slice(0, 10);
    if (anchorYmd >= from && anchorYmd < toExcl) {
      if (m.registration_type === "재등록") addGender(reregisteredMembers, m.gender);
      else addGender(newMembers, m.gender);
    }
  }

  // 정식 crm_passes 에 있는 renewal 도 재등록에 합산 (POS 스냅샷과 상호보완)
  const renewalPasses = await paginateAll<{ member_id: number }>((f, t) =>
    supabase
      .from("crm_passes")
      .select("member_id")
      .eq("center_id", ctx.centerId)
      .eq("issue_type", "renewal")
      .gte("issued_at", from)
      .lt("issued_at", toExcl)
      .range(f, t)
  );
  const alreadyCounted = new Set<number>();
  for (const m of members) {
    const anchorYmd = (m.first_registered_at ?? m.registered_at ?? m.created_at ?? "").slice(0, 10);
    if (m.registration_type === "재등록" && anchorYmd >= from && anchorYmd < toExcl) {
      alreadyCounted.add(m.id);
    }
  }
  for (const p of renewalPasses) {
    if (alreadyCounted.has(p.member_id)) continue;
    addGender(reregisteredMembers, genderById.get(p.member_id) ?? null);
  }

  // 출석 통계 (period 내 unique 출석 회원)
  const attends = await paginateAll<{ member_id: number }>((f, t) =>
    supabase
      .from("crm_attendances")
      .select("member_id")
      .eq("center_id", ctx.centerId)
      .gte("checked_in_at", `${from}T00:00:00+09:00`)
      .lt("checked_in_at", `${toExcl}T00:00:00+09:00`)
      .range(f, t)
  );
  const attendedIds = new Set(attends.map((a) => a.member_id));
  const attendedMembers = emptyGC();
  for (const id of attendedIds) addGender(attendedMembers, genderById.get(id) ?? null);

  // 운동 중인 회원 = 오늘 활성 상품 보유
  const workingMembers = activeMembers;

  // 요일별(월~일) 출석 — 이번 주, KST 기준 (매출 그래프처럼 표시)
  const dow = new Date(`${today}T00:00:00Z`).getUTCDay(); // 0=일 ~ 6=토
  const backToMon = (dow + 6) % 7;
  const weekStart = shiftYmd(today, -backToMon); // 이번 주 월요일
  const weekEndExcl = shiftYmd(weekStart, 7);
  const weekAtt = await paginateAll<{ member_id: number; checked_in_at: string }>((f, t) =>
    supabase
      .from("crm_attendances")
      .select("member_id, checked_in_at")
      .eq("center_id", ctx.centerId)
      .gte("checked_in_at", `${weekStart}T00:00:00+09:00`)
      .lt("checked_in_at", `${weekEndExcl}T00:00:00+09:00`)
      .range(f, t)
  );
  const weeklySets = Array.from({ length: 7 }, () => new Set<number>()); // 월=0 ~ 일=6
  for (const a of weekAtt) {
    const kst = new Date(new Date(a.checked_in_at).getTime() + 9 * 3600 * 1000);
    const wd = (kst.getUTCDay() + 6) % 7;
    weeklySets[wd].add(a.member_id);
  }
  const weekdayLabels = ["월", "화", "수", "목", "금", "토", "일"];
  const weeklyAttendance = weekdayLabels.map((label, i) => ({
    label,
    count: weeklySets[i].size,
  }));

  // 요일별 평균 출석 (이번 주 직전 최근 AVG_WEEKS 주 누적 평균) — 연한 보조선용
  const AVG_WEEKS = 12;
  const avgStart = shiftYmd(weekStart, -7 * AVG_WEEKS);
  const avgAtt = await paginateAll<{ member_id: number; checked_in_at: string }>((f, t) =>
    supabase
      .from("crm_attendances")
      .select("member_id, checked_in_at")
      .eq("center_id", ctx.centerId)
      .gte("checked_in_at", `${avgStart}T00:00:00+09:00`)
      .lt("checked_in_at", `${weekStart}T00:00:00+09:00`)
      .range(f, t)
  );
  // 날짜별 unique 출석 인원 → 요일별 합산 후 주 수로 나눠 평균
  const dayMembers = new Map<string, Set<number>>();
  for (const a of avgAtt) {
    const kst = new Date(new Date(a.checked_in_at).getTime() + 9 * 3600 * 1000);
    const ymd = kst.toISOString().slice(0, 10);
    if (!dayMembers.has(ymd)) dayMembers.set(ymd, new Set());
    dayMembers.get(ymd)!.add(a.member_id);
  }
  const wdSum = Array<number>(7).fill(0);
  for (const [ymd, set] of dayMembers) {
    const wd = (new Date(`${ymd}T00:00:00Z`).getUTCDay() + 6) % 7;
    wdSum[wd] += set.size;
  }
  const weeklyAvgAttendance = weekdayLabels.map((label, i) => ({
    label,
    count: Math.round((wdSum[i] / AVG_WEEKS) * 10) / 10,
  }));

  // 매출 통계 (period 내 실제 거래) — 실매출 원장 crm_sales 기준
  // 회원권=멤버십 / 수강권(lesson)=이용권+예약권 / 대여권 / 락커 / 일반(goods). 환불은 음수.
  // 원장은 BROJ 이관 시점까지만 채워져 있어, 그 이후 CRM 발급분은 발급 테이블에서 더한다
  // (컷오프 다음날부터만 집계 → 이중집계 없음). 정산·통계와 같은 규칙.
  // 환불은 '환불한 달' 에 마이너스로 반영한다 (결제한 달 매출은 그대로 둔다)
  const [salesInPeriod, issuanceInPeriod, refundsInPeriod] = await Promise.all([
    fetchSales(ctx.centerId, from, toExcl),
    fetchIssuanceSales(ctx.centerId, from, toExcl),
    fetchRefundSales(ctx.centerId, from, toExcl),
  ]);
  let membershipRevenue = 0;
  let lessonRevenue = 0;
  let lockerRevenue = 0;
  let goodsRevenue = 0;
  let rentalRevenue = 0;
  const lessonRevenueByGender: GenderRevenue = { male: 0, female: 0 };
  const revenueRows = [
    ...salesInPeriod.map((s) => ({ cat: saleCategory(s.product_type), amount_won: s.amount_won, member_id: s.member_id })),
    ...issuanceInPeriod.map((s) => ({ cat: s.category, amount_won: s.amount_won, member_id: s.member_id })),
    ...refundsInPeriod.map((s) => ({ cat: s.category, amount_won: s.amount_won, member_id: s.member_id })),
  ];
  for (const s of revenueRows) {
    const cat = s.cat;
    if (cat === "membership") membershipRevenue += s.amount_won;
    else if (cat === "lesson") {
      lessonRevenue += s.amount_won;
      const gender = genderById.get(s.member_id ?? -1) ?? null;
      if (gender === "M") lessonRevenueByGender.male += s.amount_won;
      else if (gender === "F") lessonRevenueByGender.female += s.amount_won;
    } else if (cat === "rental") rentalRevenue += s.amount_won;
    else if (cat === "locker") lockerRevenue += s.amount_won;
    else goodsRevenue += s.amount_won;
  }

  // 수업 통계 — 그룹/개인/OT
  // period 내 예약 건수 + 신청자 수(unique) + 미진행(시작시각 지났는데 출석 처리 안 된 건: noshow·취소·미출석)
  const reservations = await paginateAll<{ id: number; member_id: number }>((f, t) =>
    supabase
      .from("crm_reservations")
      .select("id, member_id")
      .eq("center_id", ctx.centerId)
      .gte("starts_at", `${from}T00:00:00+09:00`)
      .lt("starts_at", `${toExcl}T00:00:00+09:00`)
      .range(f, t)
  );
  const personalClasses = {
    count: reservations.length,
    applicants: new Set(reservations.map((r) => r.member_id)).size,
    pending: 0,
  };
  const otClasses = { count: 0, applicants: 0, pending: 0 };
  const groupClasses = { count: 0, applicants: 0, pending: 0 };

  // 미진행 = 결제했으나 아직 진행(예약)하지 않은 세션 = 유효 수강권의 잔여 세션 합
  for (const p of validPasses) {
    const pending = Math.max(0, Number(p.remaining_sessions) || 0);
    const kind = classifyLessonKind(p.lesson_kind);
    if (kind === "group") groupClasses.pending += pending;
    else if (kind === "ot") otClasses.pending += pending;
    else personalClasses.pending += pending;
  }

  // 만료된 락커 (배정됐지만 만료일이 지난 락커)
  const { count: expiredLockerCount } = await supabase
    .from("crm_lockers")
    .select("id", { count: "exact", head: true })
    .eq("center_id", ctx.centerId)
    .not("assigned_member_id", "is", null)
    .lt("expires_at", today);

  return {
    period,
    range: { from, to: rangeEnd },
    members: {
      // 지난 기간을 볼 때만 값이 있다 — 회원 수 카드가 이 날짜 기준이라는 뜻
      as_of: isPast ? snapYmd : null,
      total: totalMembers,
      active: activeMembers,
      expired: expiredMembers,
      newly: newMembers,
      reregistered: reregisteredMembers,
      holding: holdingMembers,
    },
    attendance: {
      attended: attendedMembers,
      working: workingMembers,
      inactive15d: inactive15dMembers,
      weekly: weeklyAttendance,
      weeklyAvg: weeklyAvgAttendance,
      weekStart,
    },
    revenue: {
      membership: membershipRevenue,
      lesson: lessonRevenue,
      lessonByGender: lessonRevenueByGender,
      locker: lockerRevenue,
      goods: goodsRevenue,
      rental: rentalRevenue,
      total: membershipRevenue + lessonRevenue + lockerRevenue + goodsRevenue + rentalRevenue,
    },
    active_by_type: {
      new: activeNew,
      renewal: activeRenewal,
      unknown: activeUnknown,
    },
    active_by_product: {
      lesson: activeLesson,
      membership: activeMembershipOnly,
      // 회원권/수강권 유효회원 각각(중복 허용 — 둘 다 보유하면 양쪽 카운트)
      pass_valid: snapPassIds.size,
      membership_valid: snapMembershipIds.size,
    },
    action: {
      expiring7d,
      expiring30d,
      expiredLockers: expiredLockerCount ?? 0,
      outstanding: {
        members: outstandingByMember.size,
        total: lessonOutstanding + membershipOutstanding,
        lesson: lessonOutstanding,
        membership: membershipOutstanding,
      },
    },
    classes: {
      group: groupClasses,
      personal: personalClasses,
      ot: otClasses,
    },
  };
  });

  return NextResponse.json(payload);
}
