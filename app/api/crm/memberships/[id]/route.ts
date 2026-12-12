import { errDetail } from "@/app/lib/api-error";
import { NextResponse } from "next/server";
import { supabase } from "@/app/lib/supabase";
import { requireCrmContext, isCrmError } from "@/app/lib/crm-auth";
import { loadPermissionsForContext, requirePermission } from "@/app/lib/crm-permissions";
import { syncProductPaymentAmount, syncProductPaymentDate } from "@/app/lib/crm-payment-sync";
import {
  findProductPayment,
  parseRefundWon,
  readRefundBody,
  recordRefund,
  paymentMileage,
  refundCartSiblings,
} from "@/app/lib/crm-refund";
import { retireIssuedForPayment } from "@/app/lib/crm-retire-issued";

export const dynamic = "force-dynamic";

const PAYMENT_METHODS = ["cash", "card", "transfer", "etc"];

/**
 * PATCH /api/crm/memberships/[id] — 결제 상세 수정.
 * 만료일/메모 외 금액·할인·부가세·결제수단·담당자·기간·구매일 편집은 sales.edit 권한 필요.
 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireCrmContext(request);
  if (isCrmError(ctx)) return ctx;

  const { id } = await params;
  const mid = Number(id);
  if (!mid) return NextResponse.json({ error: "잘못된 요청" }, { status: 400 });

  // 현재 값 로드 (센터 격리 + status 재계산용)
  const { data: current } = await supabase
    .from("crm_memberships")
    .select("status, expires_at, price_won")
    .eq("id", mid)
    .eq("center_id", ctx.centerId)
    .maybeSingle();
  if (!current) return NextResponse.json({ error: "회원권을 찾을 수 없습니다" }, { status: 404 });

  let body: {
    expires_at?: string;
    start_date?: string;
    purchased_at?: string;
    paid_at?: string; // 결제내역의 결제일 동기화 + purchased_at 기본값
    memo?: string;
    price_won?: number;
    discount_won?: number;
    vat_included?: boolean;
    payment_method?: string;
    payment_method_custom?: string;
    seller_member_id?: number;
    attendance_mileage_earn?: number;
    /** 이 회원권의 1일 출석 가능 횟수. 0=무제한, N=하루 N회, null=상품 설정을 따름 */
    daily_check_in_limit?: number | null;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "잘못된 요청" }, { status: 400 });
  }

  // 결제 항목(금액·할인·부가세·결제수단·담당자·기간·구매일) 변경은 sales.edit 권한 필요
  const touchesPayment =
    body.price_won !== undefined ||
    body.discount_won !== undefined ||
    body.vat_included !== undefined ||
    body.payment_method !== undefined ||
    body.seller_member_id !== undefined ||
    body.start_date !== undefined ||
    body.purchased_at !== undefined ||
    body.paid_at !== undefined;
  if (touchesPayment) {
    const permDenied = await requirePermission(ctx, "sales.edit");
    if (permDenied) return permDenied;
  }
  // 만료일·메모 등 이용 정보 수정 = 회원 이용권·회원권 정보 수정 권한
  //  (🚨 예전엔 화면에 없는 '관리자 이상' 조건이 걸려 있어 이 권한을 켜도 403 이었다)
  const touchesUsage = Object.keys(body).some(
    (k) => !["price_won", "discount_won", "vat_included", "payment_method", "payment_method_custom", "seller_member_id", "start_date", "purchased_at", "paid_at"].includes(k)
  );
  if (touchesUsage) {
    const permDenied = await requirePermission(ctx, "members.edit_usage");
    if (permDenied) return permDenied;
  }

  const patch: Record<string, unknown> = {};
  if (body.expires_at) patch.expires_at = body.expires_at;
  if (body.start_date) patch.start_date = body.start_date;
  // 결제일만 보낸 경우에도 구매일(purchased_at)을 같은 날로 맞춘다 — '마지막 구매일' 표시 기준.
  if (!body.purchased_at && body.paid_at && /^\d{4}-\d{2}-\d{2}$/.test(body.paid_at)) {
    patch.purchased_at = body.paid_at;
  }
  if (body.purchased_at && /^\d{4}-\d{2}-\d{2}$/.test(body.purchased_at)) {
    patch.purchased_at = body.purchased_at;
  }
  if (body.memo !== undefined) patch.memo = body.memo?.trim() || null;
  if (body.price_won !== undefined) patch.price_won = Math.max(0, Math.floor(Number(body.price_won) || 0));
  if (body.discount_won !== undefined) patch.discount_won = Math.max(0, Math.floor(Number(body.discount_won) || 0));
  if (body.vat_included !== undefined) patch.vat_included = !!body.vat_included;
  if (body.payment_method !== undefined) {
    if (!PAYMENT_METHODS.includes(body.payment_method)) {
      return NextResponse.json({ error: "결제 수단이 잘못됨" }, { status: 400 });
    }
    patch.payment_method = body.payment_method;
    patch.payment_method_custom =
      body.payment_method === "etc" ? body.payment_method_custom?.trim() || null : null;
  }
  if (body.seller_member_id !== undefined && Number(body.seller_member_id) > 0) {
    patch.seller_member_id = Number(body.seller_member_id);
  }
  if (body.attendance_mileage_earn !== undefined) {
    patch.attendance_mileage_earn = Math.max(
      0,
      Math.floor(Number(body.attendance_mileage_earn) || 0)
    );
  }
  if (body.daily_check_in_limit !== undefined) {
    if (body.daily_check_in_limit === null) {
      patch.daily_check_in_limit = null;
    } else {
      const n = Math.floor(Number(body.daily_check_in_limit));
      if (!Number.isFinite(n) || n < 0 || n > 99) {
        return NextResponse.json({ error: "1일 출석 가능 횟수를 확인해 주세요" }, { status: 400 });
      }
      patch.daily_check_in_limit = n;
    }
  }
  // 유효기간 변경 시 status 재계산 (기간제: 만료일 기준. 환불은 유지).
  // → 무기한(9999)/기간 연장 시 자동으로 '유효'로 전환.
  const cm = current as { status: string; expires_at: string | null };
  if (cm.status !== "refunded" && patch.expires_at !== undefined) {
    const today = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
    const eff = patch.expires_at as string;
    patch.status = !eff || String(eff).slice(0, 10) >= today ? "valid" : "expired";
  }

  // 결제일만 바꾸는 요청(상품 컬럼 변화 없음)도 허용 — 결제내역 동기화가 실제 변경이다.
  if (body.paid_at) patch.updated_at = new Date().toISOString();
  if (Object.keys(patch).length === 0) {
    return NextResponse.json({ error: "변경할 항목이 없습니다" }, { status: 400 });
  }

  const { error } = await supabase
    .from("crm_memberships")
    .update(patch as never)
    .eq("id", mid)
    .eq("center_id", ctx.centerId);
  if (error) {
    return NextResponse.json({ error: "수정 실패", detail: errDetail(error) }, { status: 500 });
  }

  await supabase.from("crm_audit_logs").insert({
    center_id: ctx.centerId,
    actor_uid: ctx.uid,
    action: "membership.update",
    entity_type: "crm_memberships",
    entity_id: mid,
    payload: patch as never,
  });

  // 결제일을 바꿨으면 연결된 결제내역의 결제일도 맞춘다(단일 결제만).
  if (body.paid_at) {
    await syncProductPaymentDate({
      centerId: ctx.centerId,
      actorUid: ctx.uid,
      link: "membership_id",
      productId: mid,
      paidYmd: body.paid_at,
    });
  }

  // 가격을 바꿨으면 연결된 결제내역 금액도 맞춘다(단일 전액 결제만 — 분할/부분입금은 보존).
  if (patch.price_won !== undefined) {
    await syncProductPaymentAmount({
      centerId: ctx.centerId,
      actorUid: ctx.uid,
      link: "membership_id",
      productId: mid,
      oldPrice: (current as { price_won?: number | null }).price_won ?? -1,
      newPrice: patch.price_won as number,
    });
  }

  return NextResponse.json({ ok: true });
}

/**
 * DELETE /api/crm/memberships/[id] — 환불 처리 (status='refunded').
 * sales.refund 권한 필요 (설정 > 권한에서 부여).
 */
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireCrmContext(request);
  if (isCrmError(ctx)) return ctx;

  const perms = await loadPermissionsForContext(ctx);
  if (!perms["sales.refund"]) {
    return NextResponse.json({ error: "회원권 환불 권한이 없습니다" }, { status: 403 });
  }

  const { id } = await params;
  const mid = Number(id);
  if (!mid) return NextResponse.json({ error: "잘못된 요청" }, { status: 400 });

  // 환불 금액(직원 입력). 본문이 없으면 결제 전액.
  const body = await readRefundBody(request);
  const { data: msRow } = await supabase
    .from("crm_memberships")
    .select("member_id, price_won")
    .eq("id", mid)
    .eq("center_id", ctx.centerId)
    .maybeSingle();
  if (!msRow) return NextResponse.json({ error: "회원권을 찾을 수 없어요" }, { status: 404 });
  const ms = msRow as { member_id: number; price_won: number | null };
  const payment = await findProductPayment(ctx.centerId, "membership", mid);
  const paidWon = payment?.amount_won ?? ms.price_won ?? 0;
  const parsed = parseRefundWon(body.refund_won, paidWon);
  if ("error" in parsed) return NextResponse.json({ error: parsed.error }, { status: 400 });

  // 회수는 결제내역 탭 환불과 같은 경로를 쓴다 — 락커 원복·상품명 스냅샷까지 동일하게 처리된다.
  let error: { message: string } | null = null;
  if (payment) {
    const r = await retireIssuedForPayment({
      centerId: ctx.centerId,
      paymentId: payment.id,
      actorUid: ctx.uid,
    });
    if (!r.ok) error = { message: r.error ?? "이용권 회수 실패" };
  } else {
    // 결제행이 없는 건(0원 발급·이관분) — 상태만 바꾼다
    const { error: e } = await supabase
      .from("crm_memberships")
      .update({ status: "refunded" } as never)
      .eq("id", mid)
      .eq("center_id", ctx.centerId);
    error = e;
  }
  if (error) {
    return NextResponse.json({ error: "환불 실패", detail: errDetail(error) }, { status: 500 });
  }

  // 결제내역에도 환불 기록을 남긴다 (결제내역 탭·누적 결제 금액과 숫자가 맞아야 한다)
  const rec = await recordRefund({
    centerId: ctx.centerId,
    memberId: ms.member_id,
    actorUid: ctx.uid,
    refundWon: parsed.won,
    paidWon,
    reason: body.reason ?? null,
    payment,
    product: { kind: "membership", id: mid },
    // 환불 창에서 '마일리지 돌려주기' 를 켠 경우: 쓴 포인트 반환 + 적립분 회수
    mileage: body.restore_mileage ? await paymentMileage(ctx.centerId, { membership_id: mid }) : undefined,
  });
  if (rec.error) {
    return NextResponse.json({ error: "환불 이력 기록 실패", detail: rec.error }, { status: 500 });
  }

  /* 장바구니로 함께 결제한 다른 상품도 같이 환불 (묶음 상품이 하나만 환불되던 문제) */
  let cartRefunded = 0;
  if (payment) {
    const cart = await refundCartSiblings({
      centerId: ctx.centerId,
      actorUid: ctx.uid,
      payment: { id: payment.id, member_id: payment.member_id, paid_at: payment.paid_at, order_id: payment.order_id },
      reason: body.reason ?? null,
      settleMileage: !!body.restore_mileage,
      retire: async (paymentId) => {
        const r = await retireIssuedForPayment({ centerId: ctx.centerId, paymentId, actorUid: ctx.uid });
        return { ok: r.ok, error: r.error };
      },
    });
    cartRefunded = cart.refunded;
  }

  await supabase.from("crm_audit_logs").insert({
    center_id: ctx.centerId,
    actor_uid: ctx.uid,
    action: "membership.refund",
    entity_type: "crm_memberships",
    entity_id: mid,
    payload: { refund_won: parsed.won, paid_won: paidWon, reason: body.reason ?? null } as never,
  });

  return NextResponse.json({ ok: true, refund_won: parsed.won, cart_refunded: cartRefunded });
}
