import { supabase } from "./supabase";
import { buildAttendanceVoiceMessages } from "./crm-attendance-voice";

export interface CheckinMember {
  id: number;
  name: string;
  phone: string | null;
  birth: string | null;
}

/** 하루 출석 가능 횟수를 넘겨 들어왔을 때 안내 문구 */
export const dailyLimitMessage = (limit: number) => `1일 ${limit}회 입장 가능한 상품입니다.`;

// 출석포인트 적립 대상 source (회원 자가 체크인만). 직원 수동(manual)은 제외.
const MILEAGE_AWARD_SOURCES = new Set([
  "touch_face",
  "touch_number",
  "touch",
  "kiosk",
  "app", // 회원앱 QR 출석도 출석 마일리지 적립 대상
  "ble", // 회원앱 블루투스 자동 출석(센터 태블릿 근처에서 회원 폰이 감지)
]);

/** 상품명 정규화 — 발급 시 "(10회)" 같은 꼬리표가 붙는다 */
const normProductName = (v: string | null | undefined) =>
  (v ?? "").replace(/\s*\(\d+\s*회\)\s*$/, "").replace(/\s+/g, "").trim();

/**
 * 센터 상품의 '일일 입장 가능 횟수' — 상품명(정규화) → 횟수(0=무제한).
 * 회원권에 개별 설정이 없을 때의 기준값. 결제 상세 화면도 같은 값을 보여 준다.
 */
export async function loadProductDailyLimits(centerId: number): Promise<Map<string, number>> {
  const { data: products } = await supabase
    .from("crm_products")
    .select("name, daily_check_in_limit")
    .eq("center_id", centerId)
    .eq("status", "active");
  const map = new Map<string, number>();
  for (const pr of (products ?? []) as { name: string; daily_check_in_limit: number | null }[]) {
    map.set(normProductName(pr.name), Number(pr.daily_check_in_limit ?? 1));
  }
  return map;
}

/** 회원권 1건의 하루 출석 가능 횟수 — 개별 설정이 있으면 그 값, 없으면 상품 설정, 그것도 없으면 1회 */
export function effectiveDailyLimit(
  planName: string | null | undefined,
  override: number | null | undefined,
  productLimits: Map<string, number>
): number {
  if (override != null) return Math.max(0, Number(override) || 0);
  return productLimits.get(normProductName(planName)) ?? 1;
}

/**
 * 이 회원의 '하루 출석 가능 횟수'.
 *   null = 유효 상품이 없어 이 판정을 하지 않음, 0 = 무제한, N = 하루 N회.
 *
 * 회원권은 **그 회원권에 따로 정한 값**(결제 상세 → 수정)이 있으면 그것을 쓰고,
 * 없으면 상품관리 설정을 **상품명으로 매칭**해 쓴다(회원권=plan_name, 수강권=lesson_kind).
 * 매칭되는 상품이 없으면 기본값 1회 — 상품관리 기본이 1회이기 때문.
 * 여러 상품을 들고 있으면 가장 넉넉한 값을 따른다(무제한이 하나라도 있으면 무제한).
 */
export async function memberDailyLimit(centerId: number, memberId: number): Promise<number | null> {
  const ymd = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  const [{ data: memberships }, { data: passes }, limitByName] = await Promise.all([
    supabase
      .from("crm_memberships")
      .select("plan_name, daily_check_in_limit")
      .eq("center_id", centerId)
      .eq("member_id", memberId)
      .eq("status", "valid")
      .eq("is_paused", false)
      .gte("expires_at", ymd)
      .or(`start_date.lte.${ymd},start_date.is.null`),
    supabase
      .from("crm_passes")
      .select("lesson_kind")
      .eq("center_id", centerId)
      .eq("member_id", memberId)
      .eq("status", "valid")
      .eq("is_paused", false)
      .gte("expires_at", ymd)
      .or(`start_date.lte.${ymd},start_date.is.null`),
    loadProductDailyLimits(centerId),
  ]);

  const limits = [
    ...((memberships ?? []) as { plan_name: string; daily_check_in_limit: number | null }[]).map((m) =>
      effectiveDailyLimit(m.plan_name, m.daily_check_in_limit, limitByName)
    ),
    ...((passes ?? []) as { lesson_kind: string }[]).map((p) =>
      effectiveDailyLimit(p.lesson_kind, null, limitByName)
    ),
  ];
  if (limits.length === 0) return null; // 유효 상품이 없으면 이 판정에 걸지 않는다
  if (limits.includes(0)) return 0; // 무제한 상품을 하나라도 들고 있으면 제한 없음
  return Math.max(...limits);
}

/**
 * 회원 체크인 실행(공유). CRM 로그인 라우트 + 공개 키오스크 라우트 공용.
 * - 최근 5분 중복 차단
 * - 출석 기록 insert
 * - 출석 마일리지 적립(터치/얼굴/키오스크만)
 * - 음성 안내 + 결과 요약
 * 반환 객체를 그대로 NextResponse.json 하면 됨(에러면 error/status 포함).
 */
export async function runCheckIn(
  centerId: number,
  member: CheckinMember,
  source: string
) {
  // 중복 차단(재입장) 시간: 얼굴 출석은 지나가다 재인식되기 쉬워 2시간 고정.
  // 그 외(번호/수동)는 터치출석 설정 entry_reentry_minutes 값 사용(미설정 기본 5분).
  let reentryMin = 5;
  try {
    const { data: st } = await supabase
      .from("crm_touch_attendance_settings")
      .select("entry_reentry_minutes")
      .eq("center_id", centerId)
      .maybeSingle();
    const v = Number((st as { entry_reentry_minutes?: number } | null)?.entry_reentry_minutes ?? 0);
    if (v > 0) reentryMin = v;
  } catch {
    /* 설정 조회 실패 시 기본 5분 */
  }
  // '1일 1회 입장' 회원은 2시간 안에 다시 찍으면 '이미 출석하셨습니다'(중복)로 본다.
  // 하루 2회 이상 허용된 회원은 일반 재입장 간격을 쓴다(2시간으로 묶으면 두 번째 입장이 막힌다).
  const dailyLimit = await memberDailyLimit(centerId, member.id);
  const limited = dailyLimit != null && dailyLimit > 0;
  const dedupMinutes =
    source === "touch_face" ? 120 : dailyLimit === 1 ? Math.max(reentryMin, 120) : reentryMin;
  const cutoff = new Date(Date.now() - dedupMinutes * 60 * 1000).toISOString();
  const { data: recent } = await supabase
    .from("crm_attendances")
    .select("id, checked_in_at")
    .eq("center_id", centerId)
    .eq("member_id", member.id)
    .gte("checked_in_at", cutoff)
    .order("checked_in_at", { ascending: false })
    .limit(1);

  if (recent && recent.length > 0) {
    // 만료(사용 가능한 회원권 없음) 회원은 반복 출석해도 매번 만료 안내 음성 재생.
    // 일반 회원은 기존대로 '이미 출석하셨습니다'만.
    let dupMessage = "이미 출석하셨습니다.";
    let dupVoice: string[] = [];
    try {
      const v = await buildAttendanceVoiceMessages(centerId, member);
      if (v.expired && v.messages.length > 0) {
        dupVoice = v.messages;
        dupMessage = v.messages[0];
      }
    } catch {
      /* 음성 계산 실패해도 중복 응답은 유지 */
    }
    return {
      ok: true as const,
      duplicate: true,
      member,
      attendance: recent[0],
      message: dupMessage,
      voice_messages: dupVoice,
    };
  }

  // 오늘(KST) 이미 몇 번 출석했는지 — 하루 출석 가능 횟수를 넘겼는지 판정용
  let attendedCountToday = 0;
  if (limited) {
    const ymdNow = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
    const dayStart = new Date(`${ymdNow}T00:00:00+09:00`).toISOString();
    const { data: todayRows } = await supabase
      .from("crm_attendances")
      .select("id")
      .eq("center_id", centerId)
      .eq("member_id", member.id)
      .gte("checked_in_at", dayStart)
      .limit(dailyLimit as number);
    attendedCountToday = (todayRows ?? []).length;
  }

  /* 🚨 동시 중복 삽입 차단 (2026-10-17)
     위의 '최근 N분 중복' 검사는 조회→삽입 사이에 경합이 생겨, 더블탭·앱 재시도처럼
     요청이 동시에 오면 둘 다 통과했다(실측: 35ms 차이로 2건 기록 + 적립 2회).
     → (center_id, dedupe_key) 유니크 인덱스로 DB 가 막고, 충돌(23505)은 중복으로 처리.
     키 = 회원 + UTC 분 버킷 → 같은 분에 두 번은 한 건만 남는다. */
  const minuteBucket = new Date(Math.floor(Date.now() / 60000) * 60000).toISOString().slice(0, 16);
  const dedupeKey = `${member.id}:${minuteBucket}`;
  const { data: created, error } = await supabase
    .from("crm_attendances")
    .insert({ center_id: centerId, member_id: member.id, source, dedupe_key: dedupeKey })
    .select("id, checked_in_at")
    .single();

  if (error || !created) {
    // 유니크 충돌 = 같은 분에 이미 기록됨(동시 요청) → 기존 건으로 '이미 출석' 응답
    const isConflict = (error as { code?: string } | null)?.code === "23505";
    if (isConflict) {
      const { data: existing } = await supabase
        .from("crm_attendances")
        .select("id, checked_in_at")
        .eq("center_id", centerId)
        .eq("dedupe_key", dedupeKey)
        .maybeSingle();
      return {
        ok: true as const,
        duplicate: true,
        member,
        attendance: existing ?? { id: 0, checked_in_at: new Date().toISOString() },
        message: "이미 출석하셨습니다.",
        voice_messages: [] as string[],
      };
    }
    return { error: "출석 실패", detail: error?.message, status: 500 as const };
  }

  // 마지막 출석일 스냅샷 갱신(KST). 대시보드·자동알림 등 이 컬럼을 읽는 곳이 최신값을 쓰도록.
  try {
    const todayKst = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
    await supabase
      .from("crm_members")
      .update({ last_attended_at: todayKst } as never)
      .eq("id", member.id)
      .eq("center_id", centerId);
  } catch {
    /* 스냅샷 갱신 실패해도 체크인 자체는 성공 처리 */
  }

  const mileageAwarded = MILEAGE_AWARD_SOURCES.has(source)
    ? await awardAttendanceMileage(centerId, member.id, created.id)
    : 0;

  // 하루 출석 가능 횟수를 이미 다 쓴 뒤의 입장 → 기록은 남기고 경고음 + 안내
  const dailyLimitWarn = limited && attendedCountToday >= (dailyLimit as number);

  let voiceMessages: string[] = [];
  try {
    const v = await buildAttendanceVoiceMessages(centerId, member);
    if (dailyLimitWarn) {
      voiceMessages = [dailyLimitMessage(dailyLimit as number)];
    } else {
      // 🚨 예전에는 유효 회원에게 v.greeting(환영 인사)만 재생했는데, 그 때문에
      //    '시작 예정일' · 만료 임박 · 미수금 · 생일 안내가 전부 버려졌다.
      //    '출석 포인트가 적립되었습니다' 멘트는 터치출석 설정(msg_active_entry)을 끄면
      //    애초에 생성되지 않으므로, 여기서는 만들어진 안내를 그대로 재생한다.
      voiceMessages = v.messages;
    }
  } catch {
    voiceMessages = [];
  }

  const summary = await buildCheckinSummary(centerId, member.id);

  return {
    ok: true as const,
    member,
    attendance: created,
    mileage_awarded: mileageAwarded,
    voice_messages: voiceMessages,
    /** 하루 출석 가능 횟수를 넘겨 들어옴 → 화면·경고음으로 알린다 */
    daily_limit_warn: dailyLimitWarn,
    /** 이 회원의 하루 출석 가능 횟수(경고 문구용). 제한 없으면 null */
    daily_limit: limited ? dailyLimit : null,
    summary,
  };
}

/** 체크인 결과 화면 요약(이용권/락커/이번주 출석/마일리지). */
export async function buildCheckinSummary(centerId: number, memberId: number) {
  const kstNow = new Date(Date.now() + 9 * 3600 * 1000);
  const todayYmd = kstNow.toISOString().slice(0, 10);
  const dow = kstNow.getUTCDay(); // 0=일
  const weekStartKst = new Date(kstNow);
  weekStartKst.setUTCDate(weekStartKst.getUTCDate() - dow);
  const weekStartYmd = weekStartKst.toISOString().slice(0, 10);
  const weekStartUtc = new Date(`${weekStartYmd}T00:00:00+09:00`);
  const weekEndUtc = new Date(weekStartUtc.getTime() + 7 * 24 * 3600 * 1000);

  const [memberRow, membershipsRes, passesRes, rentalsRes, lockersRes, weekAttendRes] =
    await Promise.all([
      supabase
        .from("crm_members")
        // attendance_no = 회원이 터치출석에서 누르는 번호. 확인창에 '회원번호' 로 표시한다.
        .select("mileage, attendance_no")
        .eq("center_id", centerId)
        .eq("id", memberId)
        .maybeSingle(),
      supabase
        .from("crm_memberships")
        .select("id, plan_name, expires_at, start_date, is_paused")
        .eq("center_id", centerId)
        .eq("member_id", memberId)
        .eq("status", "valid")
        .gte("expires_at", todayYmd),
      supabase
        .from("crm_passes")
        .select("id, lesson_kind, remaining_sessions, total_sessions, expires_at, start_date, is_paused")
        .eq("center_id", centerId)
        .eq("member_id", memberId)
        .eq("status", "valid")
        .gte("expires_at", todayYmd),
      supabase
        .from("crm_rentals")
        // 상태값은 valid/expired (active 는 존재하지 않음 — 예전 필터로는 항상 0건이라
        // 결과창 '보유 회원권'에 운동복이 아예 안 떴다)
        .select("id, item_name, expires_at")
        .eq("center_id", centerId)
        .eq("member_id", memberId)
        .eq("status", "valid")
        .gte("expires_at", todayYmd),
      supabase
        .from("crm_lockers")
        .select("id, number, expires_at, zone_id, crm_locker_zones(name)")
        .eq("center_id", centerId)
        .eq("assigned_member_id", memberId),
      supabase
        .from("crm_attendances")
        .select("checked_in_at")
        .eq("center_id", centerId)
        .eq("member_id", memberId)
        .gte("checked_in_at", weekStartUtc.toISOString())
        .lt("checked_in_at", weekEndUtc.toISOString()),
    ]);

  const memberships = (membershipsRes.data ?? []).map((m) => ({
    id: m.id,
    plan_name: m.plan_name,
    expires_at: m.expires_at,
    is_paused: m.is_paused ?? false,
  }));
  const passes = (passesRes.data ?? []).map((p) => ({
    id: p.id,
    lesson_kind: p.lesson_kind,
    remaining_sessions: p.remaining_sessions ?? 0,
    total_sessions: p.total_sessions ?? 0,
    expires_at: p.expires_at,
    is_paused: p.is_paused ?? false,
  }));
  const rentals = (rentalsRes.data ?? []).map((r) => ({
    id: r.id,
    item_name: r.item_name,
    expires_at: r.expires_at,
  }));
  const lockers = (lockersRes.data ?? []).map((l) => {
    const zn = Array.isArray(l.crm_locker_zones)
      ? l.crm_locker_zones[0]
      : (l.crm_locker_zones as { name?: string } | null);
    return {
      id: l.id,
      number: l.number,
      expires_at: l.expires_at,
      zone_name: zn?.name ?? "",
    };
  });

  const weekPresent = [false, false, false, false, false, false, false];
  for (const a of weekAttendRes.data ?? []) {
    const dt = new Date(new Date(a.checked_in_at).getTime() + 9 * 3600 * 1000);
    weekPresent[dt.getUTCDay()] = true;
  }

  // 🚨 입장 자격 = 유효한 회원권/수강권만. 락커·대여권(운동복)은 부가상품이라 제외한다.
  //    (예전에는 lockers 를 만료일 필터 없이 세어서, 회원권이 만료돼도 락커가 배정돼
  //     있으면 can_enter=true → 만료 경고음 대신 정상 확인음이 울렸다.)
  // 모바일 온누리로 결제하고 '결제했어요'를 눌렀는데 아직 확인 전이면 임시 입장 허용.
  // 확인 화면에도 보이게 '보유 회원권' 맨 앞에 한 줄 끼워 넣는다(실제 이용권 아님 — id 음수).
  const { onnuriTempEntry } = await import("@/app/lib/crm-onnuri");
  const tempEntry = await onnuriTempEntry(centerId, memberId).catch(() => null);
  if (tempEntry) {
    memberships.unshift({
      id: -tempEntry.orderId,
      plan_name: `온누리 결제 확인 중 · 임시 입장 (${tempEntry.productName})`,
      expires_at: todayYmd,
      is_paused: false,
    });
  }

  const canEnter =
    !!tempEntry ||
    memberships.some((m) => !m.is_paused) ||
    passes.some((p) => !p.is_paused && p.remaining_sessions > 0);

  // 출석시작일 전 판정: 유효(미만료) 이용권 중 이미 시작한 것은 없고, 시작일이 미래인 것만 있을 때.
  //  → "아직 출석시작일이 아닙니다" 안내. (start_date 없으면 즉시 시작으로 간주)
  const startable = [
    ...(membershipsRes.data ?? []).map((m) => (m as { start_date?: string | null }).start_date),
    ...(passesRes.data ?? []).map((p) => (p as { start_date?: string | null }).start_date),
  ];
  const hasStarted = startable.some((sd) => !sd || sd <= todayYmd);
  const hasFutureStart = startable.some((sd) => sd && sd > todayYmd);
  const notStarted = !hasStarted && hasFutureStart;

  return {
    mileage: memberRow.data?.mileage ?? 0,
    attendance_no: memberRow.data?.attendance_no ?? null,
    coupon_count: 0,
    can_enter: canEnter,
    not_started: notStarted,
    memberships,
    passes,
    rentals,
    lockers,
    week_present: weekPresent,
    week_start_ymd: weekStartYmd,
  };
}

/**
 * 지금 쓸 수 있는 이용권(=등록된 회원)인지 — 유효·미정지·시작한 회원권 또는 잔여 있는 수강권 보유 여부.
 * 락커·대여권(운동복)은 부가상품이라 자격으로 보지 않는다(입장 자격 can_enter 와 같은 기준).
 * 퇴실 적립처럼 '등록 회원만' 대상인 기능의 판정에 쓴다.
 */
export async function hasUsableEntitlement(centerId: number, memberId: number): Promise<boolean> {
  const ymd = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  const [{ data: memberships }, { data: passes }] = await Promise.all([
    supabase
      .from("crm_memberships")
      .select("id")
      .eq("center_id", centerId)
      .eq("member_id", memberId)
      .eq("status", "valid")
      .eq("is_paused", false)
      .gte("expires_at", ymd)
      .or(`start_date.lte.${ymd},start_date.is.null`)
      .limit(1),
    supabase
      .from("crm_passes")
      .select("id")
      .eq("center_id", centerId)
      .eq("member_id", memberId)
      .eq("status", "valid")
      .eq("is_paused", false)
      .gte("expires_at", ymd)
      .gt("remaining_sessions", 0)
      .or(`start_date.lte.${ymd},start_date.is.null`)
      .limit(1),
  ]);
  return (memberships ?? []).length > 0 || (passes ?? []).length > 0;
}

/**
 * 이 회원이 출석 시 적립되는 출석포인트 '적립 가능액'(일일 중복과 무관, 상품 설정 기준).
 * 유효·미정지 회원권/수강권의 attendance_mileage_earn 중 최대값. 0이면 적립 없는 회원.
 */
export async function attendanceEarnAmount(centerId: number, memberId: number): Promise<number> {
  const ymd = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  const [{ data: memberships }, { data: passes }] = await Promise.all([
    supabase
      .from("crm_memberships")
      .select("attendance_mileage_earn")
      .eq("center_id", centerId)
      .eq("member_id", memberId)
      .eq("status", "valid")
      .eq("is_paused", false)
      .gte("expires_at", ymd)
      .or(`start_date.lte.${ymd},start_date.is.null`),
    supabase
      .from("crm_passes")
      .select("attendance_mileage_earn")
      .eq("center_id", centerId)
      .eq("member_id", memberId)
      .eq("status", "valid")
      .eq("is_paused", false)
      .gte("expires_at", ymd)
      .or(`start_date.lte.${ymd},start_date.is.null`),
  ]);
  return Math.max(
    0,
    ...(memberships ?? []).map((m) => Number(m.attendance_mileage_earn) || 0),
    ...(passes ?? []).map((p) => Number(p.attendance_mileage_earn) || 0)
  );
}

/**
 * 출석 시 마일리지 적립 — KST 기준 하루 1회.
 * 오늘 이미 적립 이력 있으면 0. 없으면 유효 회원권/수강권 중 최대 적립액.
 */
export async function awardAttendanceMileage(
  centerId: number,
  memberId: number,
  attendanceId: number
): Promise<number> {
  const kstNow = new Date(Date.now() + 9 * 3600 * 1000);
  const ymd = kstNow.toISOString().slice(0, 10);
  const startUtc = new Date(`${ymd}T00:00:00+09:00`);
  const endUtc = new Date(startUtc.getTime() + 24 * 3600 * 1000);

  const { data: awardedToday } = await supabase
    .from("crm_attendances")
    .select("id")
    .eq("center_id", centerId)
    .eq("member_id", memberId)
    .gte("checked_in_at", startUtc.toISOString())
    .lt("checked_in_at", endUtc.toISOString())
    .gt("attendance_mileage_awarded", 0)
    .limit(1);
  if (awardedToday && awardedToday.length > 0) return 0;

  const [{ data: memberships }, { data: passes }] = await Promise.all([
    supabase
      .from("crm_memberships")
      .select("attendance_mileage_earn")
      .eq("center_id", centerId)
      .eq("member_id", memberId)
      .eq("status", "valid")
      .eq("is_paused", false)
      .gte("expires_at", ymd)
      .or(`start_date.lte.${ymd},start_date.is.null`),
    supabase
      .from("crm_passes")
      .select("attendance_mileage_earn")
      .eq("center_id", centerId)
      .eq("member_id", memberId)
      .eq("status", "valid")
      .eq("is_paused", false)
      .gte("expires_at", ymd)
      .or(`start_date.lte.${ymd},start_date.is.null`),
  ]);

  const amount = Math.max(
    0,
    ...(memberships ?? []).map((m) => Number(m.attendance_mileage_earn) || 0),
    ...(passes ?? []).map((p) => Number(p.attendance_mileage_earn) || 0)
  );
  if (amount <= 0) return 0;

  /* 🚨 하루 1회 적립을 DB 가 보장 (2026-10-18)
     위의 '오늘 이미 적립?' 조회는 조회→갱신 사이 경합에 노출돼, 동시 요청이면 둘 다
     통과해 중복 적립됐다(실측: 15명 3,000P).
     → (center_id, member_id, award_day) 유니크 인덱스. 충돌하면 이미 적립된 것이므로
       회원 잔액은 건드리지 않고 0 을 돌려준다. */
  const { error: awardErr } = await supabase
    .from("crm_attendances")
    .update({ attendance_mileage_awarded: amount, award_day: ymd } as never)
    .eq("id", attendanceId)
    .eq("center_id", centerId);
  if (awardErr) return 0; // 23505(하루 1회 충돌) 포함 — 적립하지 않는다

  const { data: mem } = await supabase
    .from("crm_members")
    .select("mileage")
    .eq("id", memberId)
    .eq("center_id", centerId)
    .maybeSingle();
  const nextMileage = Math.max(0, (mem?.mileage ?? 0) + amount);
  await supabase
    .from("crm_members")
    .update({ mileage: nextMileage } as never)
    .eq("id", memberId)
    .eq("center_id", centerId);

  return amount;
}

/**
 * 주어진 회원 중 얼굴 사진(face_image_data)이 등록된 회원 id 집합.
 * 🚨 face_image_data 는 1장 평균 166KB(base64)라, '등록 여부(has_face)' 만 필요한 출석 경로에서
 *    값을 통째로 받아오면 Supabase 전송량만 낭비한다 → id 만 조회해서 판정한다.
 *    face_image_thumb 로 대신 판정하지 않는다(회원 수정 경로에서 사진만 저장되고 썸네일이
 *    없는 회원이 생길 수 있어 의미가 달라짐). ids 가 비면 조회 없이 빈 Set.
 */
export async function memberIdsWithFace(centerId: number, ids: number[]): Promise<Set<number>> {
  if (ids.length === 0) return new Set<number>();
  const { data } = await supabase
    .from("crm_members")
    .select("id")
    .eq("center_id", centerId)
    .in("id", ids)
    .not("face_image_data", "is", null);
  return new Set(((data ?? []) as { id: number }[]).map((m) => m.id));
}

/** 태블릿 밖(회원 폰)에서 일어나 태블릿이 폴링으로 확인창을 띄워야 하는 출석 source */
const PHONE_CHECKIN_SOURCES = ["app", "ble"];

/**
 * 키오스크(터치출석) 화면이 폴링해서 '회원 폰에서 한 출석'을 감지하기 위한 헬퍼.
 * 회원앱 QR 출석(source='app')·블루투스 자동 출석(source='ble')은 태블릿이 아닌
 * 회원 폰에서 일어나므로 태블릿엔 결과창이 안 뜬다. 태블릿이 이 함수를 폴링해
 * 새 출석(id > since)이 있으면 번호출석과 동일한 결과(summary/voice/member)를 구성해 돌려준다.
 *
 * 🚨 since 이후 '가장 오래된' 1건을 준다(예전엔 최신 1건 → 2초 안에 둘이 출석하면 한 명 누락).
 *    클라이언트는 받은 attendance_id 로 커서를 옮기므로 다음 폴링에 그다음 사람이 나온다(차례로 표시).
 *    응답 모양은 그대로라 화면 코드 변경 없음. 폴링 1회 = 조회 1번(빈 결과)이 대부분이라 부하도 같다.
 *
 * @param sinceId 클라이언트가 마지막으로 본 출석 id. 이보다 큰 새 출석만 결과 구성.
 *   null/undefined 면 baseline 모드 — latestId 만 반환(결과 미구성).
 */
export async function getLatestQrCheckin(centerId: number, sinceId: number | null) {
  type Row = {
    id: number;
    member_id: number;
    source: string;
    checked_in_at: string;
    attendance_mileage_awarded: number | null;
  };

  // baseline — 지금까지의 최신 id 만 잡는다(기존 출석은 표시하지 않음)
  if (sinceId == null) {
    const { data: rows } = await supabase
      .from("crm_attendances")
      .select("id")
      .eq("center_id", centerId)
      .in("source", PHONE_CHECKIN_SOURCES)
      .order("id", { ascending: false })
      .limit(1);
    return { latestId: (rows?.[0] as { id: number } | undefined)?.id ?? 0, checkin: null as null };
  }

  const { data: rows } = await supabase
    .from("crm_attendances")
    .select("id, member_id, source, checked_in_at, attendance_mileage_awarded")
    .eq("center_id", centerId)
    .in("source", PHONE_CHECKIN_SOURCES)
    .gt("id", sinceId)
    .order("id", { ascending: true })
    .limit(1);
  const row = rows?.[0] as Row | undefined;
  if (!row) return { latestId: sinceId, checkin: null as null };
  const latestId = row.id;

  // 태블릿이 꺼져 있다 켜지는 등으로 밀린 오래된 출석은 띄우지 않고 커서만 넘긴다
  if (Date.now() - new Date(row.checked_in_at).getTime() > 2 * 60 * 1000) {
    return { latestId, checkin: null as null };
  }

  const { data: member } = await supabase
    .from("crm_members")
    .select("id, name, phone, birth")
    .eq("id", row.member_id)
    .eq("center_id", centerId)
    .maybeSingle();
  if (!member) return { latestId, checkin: null as null };
  // 얼굴 '등록 여부' 만 id 조회로 판정 — 사진 값은 받지 않는다(응답에도 미포함)
  const withFace = await memberIdsWithFace(centerId, [member.id]);

  const summary = await buildCheckinSummary(centerId, member.id);
  let voice_messages: string[] = [];
  try {
    const v = await buildAttendanceVoiceMessages(centerId, member as CheckinMember);
    // 번호 출석과 동일하게 만들어진 안내를 그대로 재생한다(시작 예정·만료 임박·미수금 등).
    // '출석 포인트가 적립되었습니다' 는 터치출석 설정(msg_active_entry)으로 제어.
    voice_messages = v.messages;
  } catch {
    voice_messages = [];
  }

  return {
    latestId,
    checkin: {
      attendance_id: row.id,
      // 'ble' = 블루투스 자동 출석 — 회원이 태블릿 앞에 서지 않으므로 화면이 얼굴 촬영 창을 띄우지 않는다
      source: row.source,
      checked_at: row.checked_in_at,
      member: {
        id: member.id,
        name: member.name,
        birth: member.birth,
        phone: member.phone,
        // 얼굴 미등록이면 태블릿이 결과창 뒤에 '얼굴 등록' 화면을 띄운다
        has_face: withFace.has(member.id),
      },
      duplicate: false,
      mileage_awarded: Number(row.attendance_mileage_awarded) || 0,
      voice_messages,
      summary,
    },
  };
}
