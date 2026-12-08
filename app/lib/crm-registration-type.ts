import { supabase } from "@/app/lib/supabase";
import {
  isFreeServiceMembership,
  isFreeServicePass,
  isPaidRenewalMembership,
  countRegistrationDays,
} from "@/app/lib/crm-registration-rules";

/** 센터 상품 중 0원 회원권 이름 — 무료 서비스 판정용 (지운 상품도 과거 발급분이 있어 포함) */
export async function loadFreeMembershipNames(centerId: number): Promise<Set<string>> {
  const { data } = await supabase
    .from("crm_products")
    .select("name")
    .eq("center_id", centerId)
    .eq("type", "membership")
    .eq("price_won", 0);
  return new Set(((data ?? []) as { name: string | null }[]).map((r) => (r.name ?? "").trim()).filter(Boolean));
}

/**
 * 이용권 구매(온라인 판매) 전용 신규/재등록 판정 (사용자 규칙 2026-10-18):
 *   - 회원권/수강권을 **하나도 결제한 적이 없으면 신규**.
 *   - **하나라도 있으면 재등록**.
 * ⚠️ CRM 통계용 registration_type(2회↑=재등록)과 기준이 다르므로 여기서만 쓴다.
 *    (신규 회원이 만료 전에 재등록가로 다시 결제할 수 있어야 하기 때문)
 *    락커·운동복(대여권)은 등록 판정에 넣지 않는다.
 *    무료 서비스(리뷰 보상·체험권·서비스 세션)만 받은 회원은 결제한 적이 없으므로 신규 (2026-11-14).
 */
export async function shopRegistrationType(
  centerId: number,
  memberId: number
): Promise<"신규" | "재등록"> {
  const [{ data: ms }, { data: ps }, freeNames] = await Promise.all([
    supabase
      .from("crm_memberships")
      .select("plan_name, price_won")
      .eq("center_id", centerId)
      .eq("member_id", memberId)
      .neq("status", "deleted"),
    supabase
      .from("crm_passes")
      .select("issue_type, lesson_kind, price_won")
      .eq("center_id", centerId)
      .eq("member_id", memberId)
      .neq("status", "deleted"),
    loadFreeMembershipNames(centerId),
  ]);
  const paid =
    ((ms ?? []) as { plan_name: string | null; price_won: number | null }[]).some(
      (r) => !isFreeServiceMembership(r.plan_name, r.price_won, freeNames)
    ) ||
    ((ps ?? []) as { issue_type: string | null; lesson_kind: string | null; price_won: number | null }[]).some(
      (r) => !isFreeServicePass(r.issue_type, r.lesson_kind, r.price_won)
    );
  return paid ? "재등록" : "신규";
}

/**
 * 회원의 신규/재등록 구분(`crm_members.registration_type`) 자동 갱신.
 *
 * 기준(사용자 정의): **이용권(회원권) + 수강권의 '등록 횟수'** 로 판정한다.
 *   - **같은 날(구매일) 산 건은 한 번의 등록**으로 본다 (2026-12-08 — 이전 ±3초 기준은
 *     PT 결제 1분 뒤 회원권을 따로 발급하면 재등록이 됐다. 박지수 사례).
 *     예) 첫 등록 때 수강권+회원권 묶음 → 신규 / PT 발급 후 회원권 따로 발급(같은 날) → 신규
 *   - 환불·삭제된 건은 세지 않는다 (환불 후 다시 발급해도 신규 유지).
 *   - 그 뒤에 회원권이든 수강권이든 **따로 한 번 더 사면 재등록**.
 *     예) 수강권만 있다가 수강권 재구매 → 재등록 / 수강권 뒤 회원권 구매 → 재등록
 *   - 락커·운동복 등 대여권은 몇 건을 사도 판정에 넣지 않는다.
 *   - 무료 서비스(신규 리뷰작성·리뷰 연장·연장쿠폰·체험권·서비스 회원권/PT·O.T)는 횟수에 넣지 않는다 (2026-11-14).
 *   - 이름에 '재등록'이 붙은 유료 회원권을 샀으면 횟수와 관계없이 재등록 (2026-11-14).
 *   규칙 본체 → crm-registration-rules.ts
 * 회원권·수강권 발급 직후(직원 발급 + 앱·홈페이지 결제 완료)에 호출한다.
 *
 * 🚨 '신규 → 재등록' 방향으로만 올린다. 반대로 내리지 않는 이유:
 *    POS(BROJ) 시절 구매 이력이 CRM 테이블에 없는 회원이 있어(수기/임포트 누락),
 *    구매 건수만 보고 '재등록 → 신규' 로 되돌리면 멀쩡한 값을 망가뜨린다.
 *
 * 발송 실패가 발급 자체를 막으면 안 되므로 예외를 던지지 않는다.
 */
export async function syncRegistrationType(centerId: number, memberId: number): Promise<void> {
  try {
    if (!centerId || !memberId) return;

    const { data: member } = await supabase
      .from("crm_members")
      .select("registration_type")
      .eq("id", memberId)
      .eq("center_id", centerId)
      .maybeSingle();
    const cur = (member as { registration_type?: string | null } | null)?.registration_type ?? null;
    if ((cur ?? "").trim() === "재등록") return; // 이미 재등록이면 건드릴 것 없음

    // 회원권 + 수강권의 구매일을 모아 '등록 횟수(날 수)' 를 센다 (무료 서비스·환불 제외).
    const [{ data: ms }, { data: ps }, freeNames] = await Promise.all([
      supabase
        .from("crm_memberships")
        .select("plan_name, price_won, status, purchased_at, created_at")
        .eq("center_id", centerId)
        .eq("member_id", memberId)
        .neq("status", "deleted"),
      supabase
        .from("crm_passes")
        .select("issue_type, lesson_kind, price_won, status, issued_at, created_at")
        .eq("center_id", centerId)
        .eq("member_id", memberId)
        .neq("status", "deleted"),
      loadFreeMembershipNames(centerId),
    ]);
    const memberships = (ms ?? []) as {
      plan_name: string | null;
      price_won: number | null;
      status: string | null;
      purchased_at: string | null;
      created_at: string;
    }[];
    const passes = (ps ?? []) as {
      issue_type: string | null;
      lesson_kind: string | null;
      price_won: number | null;
      status: string | null;
      issued_at: string | null;
      created_at: string;
    }[];

    const markRenewal = () =>
      supabase
        .from("crm_members")
        .update({ registration_type: "재등록" } as never)
        .eq("id", memberId)
        .eq("center_id", centerId);

    if (memberships.some((r) => isPaidRenewalMembership(r, freeNames))) {
      await markRenewal();
      return;
    }

    // 같은 날(KST) 산 건은 한 번의 등록, 환불·삭제 건은 제외 → 날 수가 2 이상이면 재등록
    const kstYmd = (iso: string) => new Date(Date.parse(iso) + 9 * 3600 * 1000).toISOString().slice(0, 10);
    const days = countRegistrationDays([
      ...memberships
        .filter((r) => !isFreeServiceMembership(r.plan_name, r.price_won, freeNames))
        .map((r) => ({ ymd: r.purchased_at ?? kstYmd(r.created_at), status: r.status })),
      ...passes
        .filter((r) => !isFreeServicePass(r.issue_type, r.lesson_kind, r.price_won))
        .map((r) => ({ ymd: r.issued_at ?? kstYmd(r.created_at), status: r.status })),
    ]);
    if (days <= 1) return;

    await markRenewal();
  } catch (e) {
    console.error("[registration-type] sync error", memberId, e);
  }
}

/**
 * 회원의 등록일 스냅샷 갱신 — 회원권·수강권 발급 직후에 호출.
 *
 * 🚨 두 날짜의 의미가 다르다(2026-10-03 사용자 확정):
 *   - `registered_at`       = **최근 등록일** (가장 최근에 회원권/수강권을 등록한 날)
 *   - `first_registered_at` = **최초 등록일** — 대시보드 신규/재등록 집계 기준.
 *     registered_at 이 최근 날짜로 움직이므로, 집계는 반드시 이 컬럼을 봐야 한다.
 *   - `last_purchase_at`    = 마지막 결제일(완료 결제 기준)
 * 대여권(운동복·락커)은 '등록' 판정에 넣지 않는다(registration_type 과 동일 기준).
 *
 * 발급 자체를 막지 않도록 예외를 던지지 않는다.
 */
export async function syncMemberRegistrationDates(centerId: number, memberId: number): Promise<void> {
  try {
    if (!centerId || !memberId) return;

    const [{ data: member }, { data: ms }, { data: ps }, { data: pays }] = await Promise.all([
      supabase
        .from("crm_members")
        .select("registered_at, first_registered_at, last_purchase_at")
        .eq("id", memberId)
        .eq("center_id", centerId)
        .maybeSingle(),
      supabase
        .from("crm_memberships")
        .select("purchased_at, start_date")
        .eq("center_id", centerId)
        .eq("member_id", memberId)
        .neq("status", "deleted"),
      supabase
        .from("crm_passes")
        .select("issued_at, start_date")
        .eq("center_id", centerId)
        .eq("member_id", memberId)
        .neq("status", "deleted"),
      supabase
        .from("crm_payments")
        .select("paid_at")
        .eq("center_id", centerId)
        .eq("member_id", memberId)
        .eq("status", "completed"),
    ]);
    if (!member) return;
    const cur = member as {
      registered_at: string | null;
      first_registered_at: string | null;
      last_purchase_at: string | null;
    };

    const regDates = [
      ...((ms ?? []) as { purchased_at: string | null; start_date: string | null }[]).map(
        (m) => m.purchased_at ?? m.start_date
      ),
      ...((ps ?? []) as { issued_at: string | null; start_date: string | null }[]).map(
        (p) => p.issued_at ?? p.start_date
      ),
    ]
      .filter((v): v is string => !!v)
      .map((v) => v.slice(0, 10));

    const payDates = ((pays ?? []) as { paid_at: string | null }[])
      .map((p) => p.paid_at)
      .filter((v): v is string => !!v)
      // paid_at 은 timestamptz → KST 날짜로 환산
      .map((v) => new Date(new Date(v).getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10));

    const patch: Record<string, string> = {};
    if (regDates.length > 0) {
      // 🚨 이관(POS) 등록일이 CRM 발급 기록보다 늦은 회원이 있어(실측 63명),
      //    단순히 '발급 최신값' 으로 덮으면 최근 < 최초 로 역전된다.
      //    → 알려진 모든 등록일 중 최근=최댓값 / 최초=최솟값 으로 맞춘다.
      const known = [...regDates, cur.registered_at, cur.first_registered_at].filter(
        (v): v is string => !!v
      );
      const latest = known.reduce((a, b) => (b > a ? b : a));
      const earliest = known.reduce((a, b) => (b < a ? b : a));
      if (latest !== cur.registered_at) patch.registered_at = latest;
      if (earliest !== cur.first_registered_at) patch.first_registered_at = earliest;
    }
    if (payDates.length > 0) {
      const lastPay = payDates.reduce((a, b) => (b > a ? b : a));
      if (lastPay !== cur.last_purchase_at) patch.last_purchase_at = lastPay;
    }
    if (Object.keys(patch).length === 0) return;

    await supabase
      .from("crm_members")
      .update(patch as never)
      .eq("id", memberId)
      .eq("center_id", centerId);
  } catch (e) {
    console.error("[registration-dates] sync error", memberId, e);
  }
}
