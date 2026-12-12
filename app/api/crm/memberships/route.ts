import { errDetail } from "@/app/lib/api-error";
import { NextResponse, after } from "next/server";
import {
  claimCoupon,
  finalizeCouponUse,
  releaseCoupon,
  staffDisplayName,
} from "@/app/lib/crm-coupons-server";
import { supabase } from "@/app/lib/supabase";
import { requireCrmContext, isCrmError } from "@/app/lib/crm-auth";
import { notifyCenterStaffSignupPurchase } from "@/app/lib/crm-staff-notify";

import { fireAutoMessage, fireFirstPurchaseMessage } from "@/app/lib/crm-auto-message";
import { syncRegistrationType, syncMemberRegistrationDates } from "@/app/lib/crm-registration-type";
import { rentalKindKey } from "@/app/lib/crm-locker-sync";
import { ctxHasPermission } from "@/app/lib/crm-permissions";
import { effectiveDailyLimit, loadProductDailyLimits } from "@/app/lib/crm-checkin";

export const dynamic = "force-dynamic";

const PAYMENT_METHODS = ["cash", "card", "transfer", "etc"] as const;

/**
 * GET /api/crm/memberships?status=&q=&member_id=&include_rentals=1
 * 회원권 목록. include_rentals=1 이면 대여권(운동복·락커) 결제 이력도 같은 모양으로 합쳐 준다
 * (회원권 관리 화면 전용 — 회원 상세는 대여권 섹션이 따로 있어 합치지 않는다).
 */
export async function GET(request: Request) {
  const ctx = await requireCrmContext(request);
  if (isCrmError(ctx)) return ctx;

  const url = new URL(request.url);
  const status = url.searchParams.get("status");
  const memberId = url.searchParams.get("member_id");
  // 목록 화면은 전체를 받아 클라에서 25개씩 페이징한다(요약 카드가 전체 기준이어야 함)
  const limit = Math.min(Math.max(Number(url.searchParams.get("limit") || 100), 1), 5000);

  let query = supabase
    .from("crm_memberships")
    .select(
      "id, member_id, seller_member_id, plan_name, duration_days, price_won, discount_won, mileage_earned, mileage_used, attendance_mileage_earn, daily_check_in_limit, vat_included, payment_method, payment_method_custom, start_date, expires_at, purchased_at, status, memo, outstanding_won, payment_status, is_paused, created_at"
    )
    .eq("center_id", ctx.centerId)
    .neq("status", "deleted")
    .order("purchased_at", { ascending: false, nullsFirst: false })
    .order("id", { ascending: false })
    .limit(limit);

  if (status) query = query.eq("status", status);
  if (memberId) query = query.eq("member_id", Number(memberId));

  /* 🚨 member_id 로 **특정 회원 1명**을 조회할 때는 판매자 격리를 적용하지 않는다.
     회원 상세 '현재 보유' 가 이 API 를 쓰는데, 격리를 걸면 남이 판매한 상품이 안 보여
     담당 강사가 보유 상품을 전혀 확인할 수 없다(정지예 회원: 판매자가 박준익이라
     김민지 강사에게는 락커만 보였다). 그 회원을 열 수 있는지는 회원 목록 범위
     (members.app_view_all·담당회원)에서 이미 통제된다.
     목록 전체 조회(member_id 없음)에는 기존처럼 격리를 유지한다. */
  // 데이터 격리: '회원권·대여권 목록 전체 보기' 권한이 없으면 본인이 판매한 회원권만. (목록 조회에만 적용)
  const canViewAllSales = await ctxHasPermission(ctx, "memberships.view_all");
  if (!memberId && !canViewAllSales) {
    query = query.eq("seller_member_id", ctx.centerMemberId);
  }

  const { data, error } = await query;
  if (error) {
    return NextResponse.json({ error: "조회 실패", detail: errDetail(error) }, { status: 500 });
  }

  type Row = Record<string, unknown> & { member_id: number; purchased_at?: string | null; id: number };
  // 회원 1명 조회(회원 상세)에는 '1일 출석 가능 횟수'의 실제 적용값을 함께 준다
  //   — 회원권에 따로 정한 값이 없으면 상품관리 설정. 출석 판정과 같은 함수를 쓴다.
  const productLimits = memberId ? await loadProductDailyLimits(ctx.centerId) : null;
  const rows: Row[] = (data ?? []).map((p) => ({
    ...p,
    kind: "membership" as const,
    ...(productLimits
      ? {
          effective_daily_check_in_limit: effectiveDailyLimit(
            (p as { plan_name: string }).plan_name,
            (p as { daily_check_in_limit: number | null }).daily_check_in_limit,
            productLimits
          ),
        }
      : {}),
  }));

  // 대여권(운동복·락커) 결제 이력 합치기 — 회원권과 같은 열을 쓰도록 모양을 맞춘다
  if (url.searchParams.get("include_rentals") === "1") {
    let rq = supabase
      .from("crm_rentals")
      .select(
        "id, member_id, seller_member_id, item_name, price_won, discount_won, mileage_earned, mileage_used, vat_included, payment_method, payment_method_custom, start_date, expires_at, status, memo, is_paused, created_at"
      )
      .eq("center_id", ctx.centerId)
      .neq("status", "deleted")
      .order("created_at", { ascending: false })
      .limit(limit);
    if (status) rq = rq.eq("status", status);
    if (memberId) rq = rq.eq("member_id", Number(memberId));
    if (!canViewAllSales) {
      rq = rq.eq("seller_member_id", ctx.centerMemberId);
    }
    const { data: rentals } = await rq;
    const kstYmd = (iso: string) =>
      new Date(new Date(iso).getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);
    const dayDiff = (a: string | null, b: string | null) =>
      a && b ? Math.max(0, Math.round((Date.parse(b) - Date.parse(a)) / 86400000)) : 0;
    for (const r of (rentals ?? []) as unknown as {
      id: number; member_id: number; item_name: string | null; memo: string | null;
      price_won: number | null; start_date: string; expires_at: string; created_at: string;
      [k: string]: unknown;
    }[]) {
      const rk = rentalKindKey(r.item_name, r.memo);
      // apparel=운동복 / locker=락커 / 그 외는 일반 대여권
      const kind = rk === "locker" ? "locker" : rk === "apparel" ? "apparel" : "rental";
      rows.push({
        ...r,
        kind,
        plan_name: r.item_name ?? (kind === "locker" ? "락커" : "대여권"),
        // 대여권에는 구매일 칼럼이 없다 → 발급 시각(KST)을 구매일로 쓴다
        purchased_at: kstYmd(r.created_at),
        duration_days: dayDiff(r.start_date, r.expires_at),
        outstanding_won: 0,
        payment_status: "paid",
      });
    }
    // 구매일 최신순(같은 날은 나중 발급 먼저) — 화면 기본 정렬과 같은 기준
    rows.sort((a, b) => {
      const pa = String(a.purchased_at ?? "");
      const pb = String(b.purchased_at ?? "");
      if (pa !== pb) return pa < pb ? 1 : -1;
      return String(b.kind) === String(a.kind) ? b.id - a.id : 0;
    });
  }

  // 회원 이름 + 얼굴 썸네일 join
  type MemberLite = { id: number; name: string; phone: string | null; face_image_thumb: string | null };
  const memberIds = Array.from(new Set(rows.map((p) => p.member_id)));
  const membersRes = memberIds.length
    ? await supabase.from("crm_members").select("id, name, phone, face_image_thumb").in("id", memberIds)
    : { data: [] };
  const members = (membersRes.data ?? []) as unknown as MemberLite[];
  const memberMap = new Map(members.map((m) => [m.id, m]));

  return NextResponse.json({
    memberships: rows.map((p) => ({
      ...p,
      member_name: memberMap.get(p.member_id)?.name ?? "",
      member_phone: memberMap.get(p.member_id)?.phone ?? null,
      member_face_thumb: memberMap.get(p.member_id)?.face_image_thumb ?? null,
    })),
  });
}

/**
 * POST /api/crm/memberships — 회원권 발급
 *
 * owner/admin/manager 디폴트 허용. trainer 는 제한 없음 (회원권은 모두 발급 가능 정책).
 */
export async function POST(request: Request) {
  const ctx = await requireCrmContext(request);
  if (isCrmError(ctx)) return ctx;
  // '상품 판매·회원에게 발급'(products.sell) 권한 — 끄면 발급이 실제로 막힌다
  if (!(await ctxHasPermission(ctx, "products.sell"))) {
    return NextResponse.json({ error: "회원권 발급 권한이 없습니다" }, { status: 403 });
  }

  let body: {
    /** 쿠폰 적용(선택) — crm_coupon_issues.id */
    coupon_issue_id?: number;
    coupon_product_type?: string;
    coupon_product_id?: number;
    member_id?: number;
    seller_member_id?: number;
    plan_name?: string;
    duration_days?: number;
    price_won?: number;
    discount_won?: number;
    payment_method?: string;
    payment_method_custom?: string;
    start_date?: string;
    expires_at?: string;
    purchased_at?: string;
    vat_included?: boolean;
    memo?: string;
    mileage_earned?: number;
    mileage_used?: number;
    /** 이 회원권 회원이 출석할 때 하루 1회 적립할 마일리지 (상품에서 스냅샷). */
    attendance_mileage_earn?: number;
    /** 발급 시점에 받은 금액. 미입력 시 price_won 전액. */
    paid_amount_won?: number;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "잘못된 요청" }, { status: 400 });
  }

  const memberId = Number(body.member_id);
  if (!memberId) return NextResponse.json({ error: "회원을 선택해 주세요" }, { status: 400 });

  const paymentMethod = body.payment_method;
  if (!paymentMethod || !PAYMENT_METHODS.includes(paymentMethod as (typeof PAYMENT_METHODS)[number])) {
    return NextResponse.json({ error: "결제 수단이 잘못됨" }, { status: 400 });
  }

  const plan = body.plan_name?.trim();
  const duration = Number(body.duration_days);
  if (!plan || !duration || duration < 1) {
    return NextResponse.json({ error: "플랜명과 기간을 입력해 주세요" }, { status: 400 });
  }
  if (!body.start_date || !body.expires_at) {
    return NextResponse.json({ error: "시작일과 만료일을 입력해 주세요" }, { status: 400 });
  }

  const { data: m } = await supabase
    .from("crm_members")
    .select("id")
    .eq("id", memberId)
    .eq("center_id", ctx.centerId)
    .maybeSingle();
  if (!m) return NextResponse.json({ error: "회원을 찾을 수 없습니다" }, { status: 404 });

  const sellerId = Number(body.seller_member_id) || ctx.centerMemberId;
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
      productType: "membership",
      productId: Number(body.coupon_product_id) || null,
      vatIncluded: !!body.vat_included,
      actor: { uid: ctx.uid, name: await staffDisplayName(ctx.centerMemberId) },
    });
    if (!claim.ok) {
      return NextResponse.json({ error: claim.error ?? "쿠폰을 적용할 수 없어요" }, { status: 400 });
    }
    couponIssueId = claim.issueId ?? null;
  }

  const { data: created, error } = await supabase
    .from("crm_memberships")
    .insert({
      center_id: ctx.centerId,
      member_id: memberId,
      seller_member_id: sellerId,
      plan_name: plan,
      duration_days: duration,
      price_won: priceWon,
      discount_won: Math.max(0, Math.floor(Number(body.discount_won) || 0)),
      mileage_earned: Math.max(0, Math.floor(Number(body.mileage_earned) || 0)),
      mileage_used: Math.max(0, Math.floor(Number(body.mileage_used) || 0)),
      attendance_mileage_earn: Math.max(0, Math.floor(Number(body.attendance_mileage_earn) || 0)),
      vat_included: !!body.vat_included,
      payment_method: paymentMethod,
      payment_method_custom: paymentMethod === "etc" ? body.payment_method_custom?.trim() || null : null,
      start_date: body.start_date,
      expires_at: body.expires_at,
      purchased_at: /^\d{4}-\d{2}-\d{2}$/.test(body.purchased_at ?? "")
        ? body.purchased_at
        : kstYmd(),
      status: "valid",
      memo: body.memo?.trim() || null,
      outstanding_won: outstanding,
      payment_status: paymentStatus,
    })
    .select("id")
    .single();

  if (error || !created) {
    if (couponIssueId) await releaseCoupon(couponIssueId);
    return NextResponse.json({ error: "발급 실패", detail: errDetail(error) }, { status: 500 });
  }
  if (couponIssueId) await finalizeCouponUse(couponIssueId, "membership", created.id);

  // 마일리지 적립/사용 → 회원 잔고 갱신
  const mileageEarned = Math.max(0, Math.floor(Number(body.mileage_earned) || 0));
  const mileageUsed = Math.max(0, Math.floor(Number(body.mileage_used) || 0));
  if (mileageEarned > 0 || mileageUsed > 0) {
    const { data: mem } = await supabase
      .from("crm_members")
      .select("mileage")
      .eq("id", memberId)
      .eq("center_id", ctx.centerId)
      .maybeSingle();
    const base = mem?.mileage ?? 0;
    const afterEarn = base + mileageEarned;
    const nextMileage = Math.max(0, afterEarn - mileageUsed);
    await supabase
      .from("crm_members")
      .update({ mileage: nextMileage } as never)
      .eq("id", memberId)
      .eq("center_id", ctx.centerId);
    // 회원앱 마일리지 내역에 표시되도록 원장(crm_member_mileage_logs) 로그 남김
    const mlogs: Record<string, unknown>[] = [];
    if (mileageEarned > 0)
      mlogs.push({ center_id: ctx.centerId, member_id: memberId, delta: mileageEarned, reason: "earn", balance_after: afterEarn });
    if (mileageUsed > 0)
      mlogs.push({ center_id: ctx.centerId, member_id: memberId, delta: -mileageUsed, reason: "use", balance_after: nextMileage });
    if (mlogs.length) await supabase.from("crm_member_mileage_logs").insert(mlogs as never);
  }

  // 결제일(paid_at): 당일 구매면 실제 결제 시각, 과거 날짜면 그 구매일(정오).
  const purchasedYmd = /^\d{4}-\d{2}-\d{2}$/.test(body.purchased_at ?? "")
    ? (body.purchased_at as string)
    : body.start_date || kstYmd();
  const paidAtIso =
    purchasedYmd < kstYmd()
      ? new Date(`${purchasedYmd}T12:00:00+09:00`).toISOString()
      : new Date().toISOString();
  // 0원(무료·서비스 발급)도 결제내역에 남긴다 — 대여권·수강권과 동일 기준.
  await supabase.from("crm_payments").insert({
    center_id: ctx.centerId,
    member_id: memberId,
    membership_id: created.id,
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
    action: "membership.issue",
    entity_type: "crm_memberships",
    entity_id: created.id,
    payload: {
      member_id: memberId,
      plan_name: plan,
      duration_days: duration,
      price_won: Number(body.price_won) || 0,
      ...(mileageUsed > 0 ? { mileage_used: mileageUsed } : {}),
    } as never,
  });

  // 자동 메세지 '이용권 신규 등록 시' / '이용권 재등록 시' 즉시 발송.
  // 이 회원의 회원권이 이번 건 포함 2건 이상이면 재등록으로 본다.
  try {
    const [{ count: mcount }, { data: mem }] = await Promise.all([
      supabase
        .from("crm_memberships")
        .select("id", { count: "exact", head: true })
        .eq("center_id", ctx.centerId)
        .eq("member_id", memberId),
      supabase.from("crm_members").select("name").eq("id", memberId).maybeSingle(),
    ]);
    await fireAutoMessage({
      centerId: ctx.centerId,
      uid: ctx.uid,
      triggerKey: (mcount ?? 1) > 1 ? "membership_renew" : "membership_new",
      memberId,
      memberName: (mem as { name?: string } | null)?.name ?? "",
      dedupeSuffix: created.id,
      product: plan,
      expiry: body.expires_at,
      startDate: body.start_date,
      price: priceWon,
    });
  } catch {
    /* 자동 메세지 실패가 발급 자체를 막지 않도록 무시 */
  }

  // 자동 메세지 '신규등록 후 첫 상품구매 시' — 회원권·수강권 통틀어 첫 유료 구매일 때만
  await fireFirstPurchaseMessage({
    centerId: ctx.centerId,
    uid: ctx.uid,
    memberId,
    product: plan,
    price: priceWon,
    expiry: body.expires_at,
  });

  // 가입 및 등록 알림 — 상품 구매(회원권). 실결제(paidAmount>0)만 '구매' 알림.
  if (paidAmount > 0) {
    after(() =>
      notifyCenterStaffSignupPurchase({ centerId: ctx.centerId, kind: "purchase", memberId, productName: plan, amountWon: paidAmount })
    );
  }

  // 신규/재등록 구분 자동 갱신 (구매 이력 2건 이상 → 재등록)
  await syncRegistrationType(ctx.centerId, memberId);
  // 최근 등록일·최초 등록일·마지막 구매일 스냅샷 갱신
  await syncMemberRegistrationDates(ctx.centerId, memberId);

  return NextResponse.json({ ok: true, membershipId: created.id });
}

function kstYmd(): string {
  const now = new Date();
  return new Date(now.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}
