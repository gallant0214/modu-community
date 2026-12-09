import { errDetail } from "@/app/lib/api-error";
import { NextResponse, after } from "next/server";
import {
  claimCoupon,
  finalizeCouponUse,
  releaseCoupon,
  staffDisplayName,
} from "@/app/lib/crm-coupons-server";
import { supabase } from "@/app/lib/supabase";
import { normalizePassName } from "@/app/lib/crm-pass-name";
import { requireCrmContext, isCrmError } from "@/app/lib/crm-auth";
import { notifyCenterStaffSignupPurchase } from "@/app/lib/crm-staff-notify";
import { ctxHasPermission } from "@/app/lib/crm-permissions";
import { syncRegistrationType, syncMemberRegistrationDates } from "@/app/lib/crm-registration-type";
import { fireFirstPurchaseMessage } from "@/app/lib/crm-auto-message";
import { notifyStaffMember } from "@/app/lib/crm-staff-notify";

export const dynamic = "force-dynamic";

const ISSUE_TYPES = ["new", "renewal", "trial", "service"] as const;
const PAYMENT_METHODS = ["cash", "card", "transfer", "etc"] as const;

/**
 * GET /api/crm/passes?status=&trainer_id=&payment_method=&q=
 * 수강권 전체 목록 (PDF 4-1).
 *
 * trainer/manager 는 본인 담당(trainer_member_id) 또는 본인 판매(seller_member_id) 만.
 */
export async function GET(request: Request) {
  const ctx = await requireCrmContext(request);
  if (isCrmError(ctx)) return ctx;

  const url = new URL(request.url);
  const status = url.searchParams.get("status");
  const trainerId = url.searchParams.get("trainer_id");
  const paymentMethod = url.searchParams.get("payment_method");
  // 목록 화면은 전체를 받아 클라에서 25개씩 페이징한다(요약 카드가 전체 기준이어야 함)
  const limit = Math.min(Math.max(Number(url.searchParams.get("limit") || 100), 1), 5000);

  let query = supabase
    .from("crm_passes")
    .select(
      "id, member_id, trainer_member_id, co_trainer_ids, seller_member_id, issue_type, lesson_kind, total_sessions, remaining_sessions, session_minutes, price_won, payment_method, payment_method_custom, issued_at, start_date, expires_at, status, product_id, group_capacity, attendance_mileage_earn, created_at"
    )
    .eq("center_id", ctx.centerId)
    .order("issued_at", { ascending: false, nullsFirst: false })
    .order("id", { ascending: false })
    .limit(limit);

  if (status) query = query.eq("status", status);
  // 담당 강사 = 주강사(trainer_member_id) 또는 추가강사(co_trainer_ids 배열 포함)
  if (trainerId) {
    const tid = Number(trainerId);
    query = query.or(`trainer_member_id.eq.${tid},co_trainer_ids.cs.{${tid}}`);
  }
  if (paymentMethod) query = query.eq("payment_method", paymentMethod);

  // '수강권 목록 전체 보기' 권한이 없으면 본인 담당(주·추가강사)·본인 판매 수강권만.
  if (!(await ctxHasPermission(ctx, "passes.view_all"))) {
    query = query.or(
      `trainer_member_id.eq.${ctx.centerMemberId},seller_member_id.eq.${ctx.centerMemberId},co_trainer_ids.cs.{${ctx.centerMemberId}}`
    );
  }

  const { data, error } = await query;
  if (error) {
    return NextResponse.json({ error: "조회 실패", detail: errDetail(error) }, { status: 500 });
  }

  // 회원 이름 + 얼굴 썸네일 join (Supabase 단순화: 한 번 더 쿼리)
  type MemberLite = { id: number; name: string; phone: string | null; face_image_thumb: string | null };
  const memberIds = Array.from(new Set((data ?? []).map((p) => p.member_id)));
  const membersRes = memberIds.length
    ? await supabase
        .from("crm_members")
        .select("id, name, phone, face_image_thumb")
        .in("id", memberIds)
    : { data: [] };
  const members = (membersRes.data ?? []) as unknown as MemberLite[];
  const memberMap = new Map(members.map((m) => [m.id, m]));

  // 예약 점유 수(취소·거절 제외) → 예약 가능 횟수 = 총 횟수 - 점유 수.
  // remaining_sessions 는 "수업 완료(출석)" 시에만 줄어드므로, 아직 완료 안 된 예약도
  // 이미 한 자리씩 차지한다. 강사 예약 UI 에서 실제 예약 가능 수를 보여주기 위함.
  const passIds = (data ?? []).map((p) => p.id);
  const reservedMap = new Map<number, number>();
  if (passIds.length > 0) {
    const { data: resv } = await supabase
      .from("crm_reservations")
      .select("pass_id")
      .eq("center_id", ctx.centerId)
      .in("pass_id", passIds)
      .not("status", "in", "(cancelled,rejected)");
    for (const r of resv ?? []) {
      if (r.pass_id != null) reservedMap.set(r.pass_id, (reservedMap.get(r.pass_id) ?? 0) + 1);
    }
  }

  return NextResponse.json({
    passes: (data ?? []).map((p) => {
      const reserved = reservedMap.get(p.id) ?? 0;
      const isPeriod = !p.total_sessions || p.total_sessions <= 0;
      return {
        ...p,
        member_name: memberMap.get(p.member_id)?.name ?? "",
        member_phone: memberMap.get(p.member_id)?.phone ?? null,
        member_face_thumb: memberMap.get(p.member_id)?.face_image_thumb ?? null,
        reserved_count: reserved,
        // 기간제(총 0)는 횟수 제한 없음 → null. 그 외엔 남은 예약 가능 횟수.
        bookable_sessions: isPeriod ? null : Math.max(0, (p.total_sessions ?? 0) - reserved),
      };
    }),
  });
}

/**
 * POST /api/crm/passes — 수강권 발급
 *
 * owner/admin/manager 디폴트 허용. trainer 는 can_issue_pass 권한이 켜져 있을 때만.
 */
export async function POST(request: Request) {
  const ctx = await requireCrmContext(request);
  if (isCrmError(ctx)) return ctx;
  // '상품 판매·회원에게 발급'(products.sell) 권한 — 끄면 발급이 실제로 막힌다
  if (!(await ctxHasPermission(ctx, "products.sell"))) {
    return NextResponse.json({ error: "수강권 발급 권한이 없습니다" }, { status: 403 });
  }

  // 수강권 발급 = passes.issue (직급 권한 일원화, owner/admin/solo 통과)
  if (!(await ctxHasPermission(ctx, "passes.issue"))) {
    return NextResponse.json({ error: "수강권 발급 권한이 없습니다" }, { status: 403 });
  }

  let body: {
    /** 쿠폰 적용(선택) — crm_coupon_issues.id */
    coupon_issue_id?: number;
    coupon_product_type?: string;
    coupon_product_id?: number;
    member_id?: number;
    trainer_member_id?: number;
    seller_member_id?: number;
    issue_type?: string;
    lesson_kind?: string;
    total_sessions?: number;
    /** 서비스(무상) 회차 — 있으면 본 수강권과 별개로 '서비스 수강권'을 0원으로 추가 발급 */
    service_sessions?: number;
    session_minutes?: number;
    price_won?: number;
    /** 발급창에서 쓴 마일리지 — 실제 결제액(= 상품가 − 마일리지)과 미수금 계산에 쓴다 */
    mileage_used?: number;
    /** 이 구매로 적립되는 마일리지 */
    mileage_earned?: number;
    payment_method?: string;
    payment_method_custom?: string;
    issued_at?: string;
    start_date?: string;
    expires_at?: string;
    vat_included?: boolean;
    memo?: string;
    co_trainer_ids?: number[];
    /** 할인 금액(원). price_won 은 이미 할인 후 실결제가로 받음. 기록용. */
    discount_won?: number;
    /** 발급 시점에 받은 금액. 미입력 시 price_won 전액(=완납) 으로 간주. */
    paid_amount_won?: number;
    /** 발급 소스 상품(있으면 정원·유형 스냅샷용). */
    product_id?: number;
    /** 이용 방식. 'period'(기간제)면 총 세션 수 없이 만료일로만 관리(총 세션 0 허용). 저장 컬럼 없음(검증용). */
    billing_mode?: "count" | "period";
    /** 그룹 수업 정원(수기 발급 시). 상품 선택 발급은 상품 정원을 우선 사용. */
    group_capacity?: number;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "잘못된 요청" }, { status: 400 });
  }

  const memberId = Number(body.member_id);
  // 담당 강사 '미배정' 허용 → null. (당장 배정 못 하고 나중에 배정하는 경우)
  const trainerMemberId = Number(body.trainer_member_id) || null;
  // 판매자 기본값 = 담당 강사, 없으면 로그인 직원. (미배정이어도 판매자는 있어야 함)
  const sellerMemberId = Number(body.seller_member_id) || trainerMemberId || ctx.centerMemberId || null;
  if (!memberId) {
    return NextResponse.json({ error: "회원이 필요합니다" }, { status: 400 });
  }
  if (!sellerMemberId) {
    return NextResponse.json({ error: "판매자 정보를 확인할 수 없습니다" }, { status: 400 });
  }
  const issueType = body.issue_type;
  if (!issueType || !ISSUE_TYPES.includes(issueType as (typeof ISSUE_TYPES)[number])) {
    return NextResponse.json({ error: "발급 유형이 잘못됨" }, { status: 400 });
  }
  const paymentMethod = body.payment_method;
  if (!paymentMethod || !PAYMENT_METHODS.includes(paymentMethod as (typeof PAYMENT_METHODS)[number])) {
    return NextResponse.json({ error: "결제 수단이 잘못됨" }, { status: 400 });
  }

  // 기간제(period)는 총 세션 수 없이 만료일로만 관리하므로 total_sessions 필수 아님.
  const isPeriod = body.billing_mode === "period";
  if (
    !body.lesson_kind?.trim() ||
    !body.session_minutes ||
    !body.issued_at ||
    !body.expires_at ||
    (!isPeriod && !body.total_sessions)
  ) {
    return NextResponse.json({ error: "필수 항목이 비어있습니다" }, { status: 400 });
  }
  // 상품명에 이미 "(10회)" 가 있는데 발급 화면이 또 붙인 경우 하나로.
  body.lesson_kind = normalizePassName(body.lesson_kind!);

  // 회원·강사가 본 센터 소속인지 확인 (강사는 미배정이면 검사 생략)
  const [{ data: m }, { data: t }] = await Promise.all([
    supabase
      .from("crm_members")
      .select("id")
      .eq("id", memberId)
      .eq("center_id", ctx.centerId)
      .maybeSingle(),
    trainerMemberId
      ? supabase
          .from("crm_center_members")
          .select("id")
          .eq("id", trainerMemberId)
          .eq("center_id", ctx.centerId)
          .maybeSingle()
      : Promise.resolve({ data: { id: 0 } as { id: number } | null }),
  ]);
  if (!m) {
    return NextResponse.json({ error: "회원을 찾을 수 없습니다" }, { status: 404 });
  }
  if (trainerMemberId && !t) {
    return NextResponse.json({ error: "담당 강사를 찾을 수 없습니다" }, { status: 404 });
  }

  // 추가 강사(공동 진행) — 본인 센터 소속 + 주 강사 제외 + 중복 제거
  let coTrainerIds: number[] = [];
  const reqCo = Array.from(
    new Set(
      (Array.isArray(body.co_trainer_ids) ? body.co_trainer_ids : [])
        .map((n) => Number(n))
        .filter((n) => Number.isInteger(n) && n > 0 && n !== trainerMemberId)
    )
  );
  if (reqCo.length) {
    const { data: validCo } = await supabase
      .from("crm_center_members")
      .select("id")
      .eq("center_id", ctx.centerId)
      .in("id", reqCo);
    coTrainerIds = (validCo ?? []).map((v) => v.id);
  }

  // 상품(선택 시) → 그룹 정원 · 출석 마일리지 스냅샷. 개인 레슨/유형 없음 = 1.
  let productId: number | null = null;
  let productType: string | null = null;
  let groupCapacity = 1;
  let productAttendanceMileage = 0;
  // 상품관리 '이 상품 구매 시 마일리지 사용 허용' (기본 허용)
  let productMileageUsable = true;
  if (body.product_id) {
    const { data: prod } = await supabase
      .from("crm_products")
      .select("id, type, capacity, attendance_mileage_earn, mileage_usable")
      .eq("id", Number(body.product_id))
      .eq("center_id", ctx.centerId)
      .maybeSingle();
    if (prod) {
      productId = prod.id;
      productType = (prod as { type: string }).type;
      if ((prod as { type: string }).type === "group") {
        const cap = Number((prod as { capacity: number | null }).capacity ?? 0);
        groupCapacity = cap > 1 ? Math.min(cap, 999) : 1;
      }
      productAttendanceMileage = Math.max(
        0,
        Math.floor(Number((prod as { attendance_mileage_earn?: number }).attendance_mileage_earn) || 0)
      );
      productMileageUsable = (prod as { mileage_usable?: boolean | null }).mileage_usable !== false;
    }
  }
  // 수기 발급(상품 미선택)에서 넘어온 그룹 정원 사용.
  if (!productId && body.group_capacity) {
    const cap = Math.floor(Number(body.group_capacity) || 0);
    groupCapacity = cap > 1 ? Math.min(cap, 999) : 1;
  }

  const totalSessions = Number(body.total_sessions) || 0;
  /* 🚨 실제 결제 금액 = 상품가 − 마일리지 사용액.
     예전엔 마일리지를 빼지 않아 결제내역이 정가로 남았다(정지예 회원: 165,000원 결제에
     마일리지 12,000P 를 썼는데 결제내역은 165,000원). 마일리지는 이미 회원 잔액에서
     차감되므로 실제로 받은 돈은 그만큼 적다. 미수금도 이 금액 기준으로 계산한다. */
  const priceWon = Number(body.price_won) || 0;
  const usedMileage = Math.max(0, Math.floor(Number(body.mileage_used) || 0));
  const netDue = Math.max(0, priceWon - usedMileage); // 현금·카드로 받아야 하는 금액
  const paidAmount =
    body.paid_amount_won === undefined
      ? netDue
      : Math.max(0, Math.min(Math.floor(Number(body.paid_amount_won) || 0), netDue));
  const outstanding = netDue - paidAmount;
  const paymentStatus = outstanding <= 0 ? "paid" : paidAmount > 0 ? "partial" : "unpaid";

  // 마일리지 결제 검사 — 쿠폰을 잠그거나 발급하기 전에 막는다
  if (usedMileage > 0) {
    if (!productMileageUsable) {
      return NextResponse.json(
        { error: "이 상품은 마일리지로 결제할 수 없어요. 상품관리에서 '마일리지 사용 허용'을 켜 주세요." },
        { status: 400 }
      );
    }
    if (usedMileage > priceWon) {
      return NextResponse.json({ error: "마일리지는 결제 금액보다 많이 쓸 수 없어요" }, { status: 400 });
    }
    const { data: balRow } = await supabase
      .from("crm_members")
      .select("mileage")
      .eq("id", memberId)
      .eq("center_id", ctx.centerId)
      .maybeSingle();
    const balance = Math.max(0, Number((balRow as { mileage?: number } | null)?.mileage ?? 0));
    if (usedMileage > balance) {
      return NextResponse.json(
        { error: `보유 마일리지(${balance.toLocaleString()}P)보다 많이 쓸 수 없어요` },
        { status: 400 }
      );
    }
  }

  // 쿠폰(선택) — INSERT 전에 먼저 '사용'으로 잠가 이중 사용을 막는다
  let couponIssueId: number | null = null;
  if (body.coupon_issue_id) {
    const claim = await claimCoupon({
      centerId: ctx.centerId,
      memberId,
      issueId: Number(body.coupon_issue_id),
      // 클라이언트는 price_won=할인 후 실결제, discount_won=할인액 으로 보낸다 → 정가 = 둘의 합
      originalPriceWon:
        (Number(body.price_won) || 0) + Math.max(0, Math.floor(Number(body.discount_won) || 0)),
      totalDiscountWon: Math.max(0, Math.floor(Number(body.discount_won) || 0)),
      productType: productType ?? body.coupon_product_type ?? "personal",
      productId: productId,
      vatIncluded: !!body.vat_included,
      actor: { uid: ctx.uid, name: await staffDisplayName(ctx.centerMemberId) },
    });
    if (!claim.ok) {
      return NextResponse.json({ error: claim.error ?? "쿠폰을 적용할 수 없어요" }, { status: 400 });
    }
    couponIssueId = claim.issueId ?? null;
  }

  const { data: created, error } = await supabase
    .from("crm_passes")
    .insert({
      center_id: ctx.centerId,
      member_id: memberId,
      trainer_member_id: trainerMemberId,
      co_trainer_ids: coTrainerIds,
      seller_member_id: sellerMemberId,
      issue_type: issueType,
      lesson_kind: body.lesson_kind.trim(),
      total_sessions: totalSessions,
      remaining_sessions: totalSessions,
      session_minutes: Number(body.session_minutes),
      price_won: priceWon,
      discount_won: Math.max(0, Math.floor(Number(body.discount_won) || 0)),
      payment_method: paymentMethod,
      payment_method_custom: paymentMethod === "etc" ? body.payment_method_custom?.trim() || null : null,
      vat_included: !!body.vat_included,
      issued_at: body.issued_at,
      start_date: body.start_date || body.issued_at,
      expires_at: body.expires_at,
      status: "valid",
      memo: body.memo?.trim() || null,
      outstanding_won: outstanding,
      payment_status: paymentStatus,
      product_id: productId,
      group_capacity: groupCapacity,
      attendance_mileage_earn: productAttendanceMileage,
      mileage_earned: Math.max(0, Math.floor(Number(body.mileage_earned) || 0)),
      mileage_used: usedMileage,
    })
    .select("id")
    .single();

  if (error || !created) {
    if (couponIssueId) await releaseCoupon(couponIssueId);
    return NextResponse.json({ error: "발급 실패", detail: errDetail(error) }, { status: 500 });
  }
  if (couponIssueId) await finalizeCouponUse(couponIssueId, "pass", created.id);

  /* 🚨 마일리지 적립/사용 → 회원 잔고 + 원장.
     수강권 라우트에는 이 처리가 아예 없었다. 발급창에서 수강권에 마일리지를 쓰면
     잔액이 줄지 않고 기록도 남지 않았다(지금까지 실제 사용 0건이라 유실은 없음).
     회원권·대여권과 같은 방식으로 맞춘다. [[moducm-crm-mileage-ledger]] */
  const earnedMileage = Math.max(0, Math.floor(Number(body.mileage_earned) || 0));
  if (earnedMileage > 0 || usedMileage > 0) {
    const { data: mem } = await supabase
      .from("crm_members")
      .select("mileage")
      .eq("id", memberId)
      .eq("center_id", ctx.centerId)
      .maybeSingle();
    const base = mem?.mileage ?? 0;
    const afterEarn = base + earnedMileage;
    const nextMileage = Math.max(0, afterEarn - usedMileage);
    await supabase
      .from("crm_members")
      .update({ mileage: nextMileage } as never)
      .eq("id", memberId)
      .eq("center_id", ctx.centerId);
    const mlogs: Record<string, unknown>[] = [];
    if (earnedMileage > 0)
      mlogs.push({ center_id: ctx.centerId, member_id: memberId, delta: earnedMileage, reason: "earn", balance_after: afterEarn });
    if (usedMileage > 0)
      mlogs.push({ center_id: ctx.centerId, member_id: memberId, delta: -usedMileage, reason: "use", balance_after: nextMileage });
    if (mlogs.length) await supabase.from("crm_member_mileage_logs").insert(mlogs as never);
  }

  // 신규/재등록 자동 갱신 — 회원권·수강권 등록 횟수 기준
  await syncRegistrationType(ctx.centerId, memberId);
  // 최근 등록일·최초 등록일·마지막 구매일 스냅샷 갱신
  await syncMemberRegistrationDates(ctx.centerId, memberId);

  // 결제일(paid_at): 당일 발급이면 실제 결제 시각, 과거 날짜(백데이트)면 그 발급일(정오).
  const todayKstYmd = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  const paidAtIso =
    body.issued_at && body.issued_at < todayKstYmd
      ? new Date(`${body.issued_at}T12:00:00+09:00`).toISOString()
      : new Date().toISOString();
  // 0원(무료·서비스 발급)도 결제내역에 남긴다 — 대여권과 동일 기준.
  // 기록이 없으면 "수강권은 있는데 결제내역은 비어 있음" 상태가 되어 이력 추적이 끊긴다.
  await supabase.from("crm_payments").insert({
    center_id: ctx.centerId,
    member_id: memberId,
    pass_id: created.id,
    amount_won: paidAmount,
    method: paymentMethod,
    method_custom: paymentMethod === "etc" ? body.payment_method_custom?.trim() || null : null,
    paid_at: paidAtIso,
    recorded_by_uid: ctx.uid,
    status: "completed",
  });

  await supabase.from("crm_audit_logs").insert({
    center_id: ctx.centerId,
    actor_uid: ctx.uid,
    action: "pass.issue",
    entity_type: "pass",
    entity_id: created.id,
    payload: {
      member_id: memberId,
      trainer_member_id: trainerMemberId,
      lesson_kind: body.lesson_kind.trim(),
      total_sessions: totalSessions,
      price_won: Number(body.price_won) || 0,
    } as never,
  });

  // 자동 메세지 '신규등록 후 첫 상품구매 시' — 회원권·수강권 통틀어 첫 유료 구매일 때만
  await fireFirstPurchaseMessage({
    centerId: ctx.centerId,
    uid: ctx.uid,
    memberId,
    product: body.lesson_kind.trim(),
    price: priceWon,
    expiry: body.expires_at,
  });

  // 가입 및 등록 알림 — 상품 구매(수강권). 실결제(paidAmount>0)만.
  if (paidAmount > 0) {
    after(() =>
      notifyCenterStaffSignupPurchase({
        centerId: ctx.centerId,
        kind: "purchase",
        memberId,
        productName: (body.lesson_kind || "").trim(),
        amountWon: paidAmount,
      })
    );
  }

  // 서비스(무상) 회차: 본 수강권과 별개로 '서비스 수강권'을 0원으로 추가 발급.
  // 담당강사·추가강사·시작일·만료일·수업시간 등은 본 수강권과 동일. (수업료 계산 오류 방지)
  let servicePassId: number | null = null;
  const serviceSessions = Math.max(0, Math.floor(Number(body.service_sessions) || 0));
  if (serviceSessions > 0) {
    const baseName =
      body.lesson_kind.trim().replace(/\s*\(\d+회\)\s*$/, "").trim() || body.lesson_kind.trim();
    const serviceName = `${baseName} 서비스(${serviceSessions}회)`;
    const { data: svc } = await supabase
      .from("crm_passes")
      .insert({
        center_id: ctx.centerId,
        member_id: memberId,
        trainer_member_id: trainerMemberId,
        co_trainer_ids: coTrainerIds,
        seller_member_id: sellerMemberId,
        issue_type: "service",
        lesson_kind: serviceName,
        total_sessions: serviceSessions,
        remaining_sessions: serviceSessions,
        session_minutes: Number(body.session_minutes),
        price_won: 0,
        payment_method: paymentMethod,
        payment_method_custom:
          paymentMethod === "etc" ? body.payment_method_custom?.trim() || null : null,
        vat_included: false,
        issued_at: body.issued_at,
        start_date: body.start_date || body.issued_at,
        expires_at: body.expires_at,
        status: "valid",
        memo: body.memo?.trim() || null,
        outstanding_won: 0,
        payment_status: "paid",
        product_id: productId,
        group_capacity: groupCapacity,
        attendance_mileage_earn: productAttendanceMileage,
      })
      .select("id")
      .single();
    if (svc) {
      servicePassId = svc.id;
      await supabase.from("crm_audit_logs").insert({
        center_id: ctx.centerId,
        actor_uid: ctx.uid,
        action: "pass.issue",
        entity_type: "pass",
        entity_id: svc.id,
        payload: {
          member_id: memberId,
          trainer_member_id: trainerMemberId,
          lesson_kind: serviceName,
          total_sessions: serviceSessions,
          price_won: 0,
          service: true,
        } as never,
      });
    }
    // 서비스 수강권은 결제기록 없음(0원). 배정 알림은 본 수강권 것으로 갈음(중복 발송 방지).
  }

  // 배정 알림 — 주강사/추가강사(본인 제외)에게 "회원이 배정되었습니다" (알림함 + 푸시)
  const assignTargets = Array.from(
    new Set(
      [trainerMemberId, ...coTrainerIds].filter(
        (id): id is number => !!id && id !== ctx.centerMemberId
      )
    )
  );
  if (assignTargets.length > 0) {
    after(async () => {
      const [{ data: mem }, { data: trainers }] = await Promise.all([
        supabase.from("crm_members").select("name").eq("id", memberId).maybeSingle(),
        supabase
          .from("crm_center_members")
          .select("id, display_name")
          .eq("center_id", ctx.centerId)
          .in("id", assignTargets),
      ]);
      const memberName = mem?.name ?? "회원";
      const trainerNameMap = new Map((trainers ?? []).map((t) => [t.id, t.display_name]));
      for (const tid of assignTargets) {
        const isCo = tid !== trainerMemberId;
        const trainerName = trainerNameMap.get(tid) ?? "강사";
        await notifyStaffMember({
          centerId: ctx.centerId,
          centerMemberId: tid,
          type: "member_assigned",
          title: "회원 배정",
          body: isCo
            ? `${trainerName} 강사에게 ${memberName}님의 추가 강사로 배정되었습니다`
            : `${trainerName} 강사에게 ${memberName}님이 배정되었습니다`,
          data: { kind: "member_assigned", member_id: String(memberId) },
        }).catch(() => {});
      }
    });
  }

  // 신규/재등록 구분 자동 갱신 (구매 이력 2건 이상 → 재등록)

  return NextResponse.json({ ok: true, passId: created.id, servicePassId });
}
