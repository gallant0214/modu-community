import { errDetail } from "@/app/lib/api-error";
import { NextResponse, after } from "next/server";
import { supabase } from "@/app/lib/supabase";
import { normalizePassName } from "@/app/lib/crm-pass-name";
import { requireCrmContext, isCrmError } from "@/app/lib/crm-auth";
import { loadPermissionsForContext, ctxHasPermission, permissionDeniedResponse } from "@/app/lib/crm-permissions";
import { notifyStaffMember } from "@/app/lib/crm-staff-notify";
import { syncProductPaymentAmount, syncProductPaymentDate } from "@/app/lib/crm-payment-sync";
import {
  findProductPayment,
  parseRefundWon,
  readRefundBody,
  recordRefund,
  paymentMileage,
  refundCartSiblings,
} from "@/app/lib/crm-refund";
import { retireIssuedForPayment, cancelFutureReservationsForPass } from "@/app/lib/crm-retire-issued";

export const dynamic = "force-dynamic";

/**
 * GET /api/crm/passes/[id]
 * 수강권 상세 + 회원 이름 + 수업 내역(crm_reservations).
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireCrmContext(request);
  if (isCrmError(ctx)) return ctx;

  const { id } = await params;
  const passId = Number(id);
  if (!passId) return NextResponse.json({ error: "잘못된 요청" }, { status: 400 });

  const { data: pass, error } = await supabase
    .from("crm_passes")
    .select(
      "id, member_id, trainer_member_id, co_trainer_ids, seller_member_id, issue_type, lesson_kind, total_sessions, remaining_sessions, service_sessions, session_minutes, price_won, vat_included, payment_method, payment_method_custom, issued_at, start_date, expires_at, status, memo, attendance_mileage_earn, created_at"
    )
    .eq("id", passId)
    .eq("center_id", ctx.centerId)
    .maybeSingle();

  if (error) {
    return NextResponse.json({ error: "조회 실패", detail: errDetail(error) }, { status: 500 });
  }
  if (!pass) {
    return NextResponse.json({ error: "수강권을 찾을 수 없습니다" }, { status: 404 });
  }

  // 본인 담당(주강사/추가강사)·본인 판매가 아니면 '수강권 목록 전체 보기' 또는 '센터 전체 회원 보기' 권한 필요.
  //  (회원 상세에서 그 회원의 수강권을 여는 경로 — 회원 전체 보기 권한자는 회원의 수강권도 봐야 한다)
  const passCoIds = ((pass as { co_trainer_ids?: number[] }).co_trainer_ids ?? []) as number[];
  if (
    pass.trainer_member_id !== ctx.centerMemberId &&
    pass.seller_member_id !== ctx.centerMemberId &&
    !passCoIds.includes(ctx.centerMemberId as number) &&
    !(await ctxHasPermission(ctx, "passes.view_all")) &&
    !(await ctxHasPermission(ctx, "members.app_view_all"))
  ) {
    return permissionDeniedResponse("passes.view_all");
  }

  const coIds = ((pass as { co_trainer_ids?: number[] }).co_trainer_ids ?? []).filter(
    (v): v is number => !!v
  );
  // 담당강사·판매자·추가강사 이름 한 번에 조회
  const staffIds = Array.from(
    new Set(
      [pass.trainer_member_id, pass.seller_member_id, ...coIds].filter(
        (v): v is number => !!v
      )
    )
  );
  const [{ data: member }, { data: reservations }, { data: staffRows }] = await Promise.all([
    supabase.from("crm_members").select("id, name, phone, face_image_thumb").eq("id", pass.member_id).maybeSingle(),
    supabase
      .from("crm_reservations")
      .select("id, starts_at, ends_at, status, consumed, cancelled_reason, cancelled_at, reschedule_history")
      .eq("pass_id", passId)
      .order("starts_at", { ascending: false })
      .limit(100),
    staffIds.length
      ? supabase.from("crm_center_members").select("id, display_name").in("id", staffIds)
      : Promise.resolve({ data: [] as { id: number; display_name: string }[] }),
  ]);

  // 결제·환불 이력 — 환불한 수강권도 무슨 일이 있었는지 상세에서 바로 보이게
  const { data: payRows } = await supabase
    .from("crm_payments")
    .select("id, amount_won, method, method_custom, paid_at, status")
    .eq("center_id", ctx.centerId)
    .eq("pass_id", passId)
    .order("paid_at", { ascending: true });
  const payments = (payRows ?? []) as {
    id: number; amount_won: number; method: string; method_custom: string | null; paid_at: string; status: string;
  }[];
  const payIds = payments.map((p) => p.id);
  const { data: refundRows } = payIds.length
    ? await supabase
        .from("crm_payment_refunds")
        .select("amount_won, refunded_at, reason, is_partial, source, actor_uid")
        .eq("center_id", ctx.centerId)
        .in("payment_id", payIds)
        .order("refunded_at", { ascending: true })
    : { data: [] as unknown[] };
  const refundsRaw = (refundRows ?? []) as {
    amount_won: number; refunded_at: string; reason: string | null; is_partial: boolean; source: string; actor_uid: string | null;
  }[];
  // 환불 처리 직원 이름
  const refundUids = Array.from(new Set(refundsRaw.map((r) => r.actor_uid).filter((v): v is string => !!v)));
  const { data: refundStaff } = refundUids.length
    ? await supabase
        .from("crm_center_members")
        .select("firebase_uid, display_name")
        .eq("center_id", ctx.centerId)
        .in("firebase_uid", refundUids)
    : { data: [] as { firebase_uid: string; display_name: string }[] };
  const staffByUid = new Map(
    ((refundStaff ?? []) as { firebase_uid: string; display_name: string }[]).map((r) => [r.firebase_uid, r.display_name])
  );

  const nameOf = (mid: number | null | undefined) =>
    mid ? (staffRows ?? []).find((r) => r.id === mid)?.display_name ?? null : null;
  const co_trainers = coIds
    .map((id) => {
      const name = nameOf(id);
      return name ? { id, name } : null;
    })
    .filter((v): v is { id: number; name: string } => !!v);

  return NextResponse.json({
    pass,
    member,
    reservations: reservations ?? [],
    co_trainers,
    trainer_name: nameOf(pass.trainer_member_id),
    seller_name: nameOf(pass.seller_member_id),
    payments: payments.map((p) => ({
      amount_won: p.amount_won,
      method: p.method,
      method_custom: p.method_custom,
      paid_at: p.paid_at,
      status: p.status,
    })),
    refunds: refundsRaw.map((r) => ({
      amount_won: r.amount_won,
      refunded_at: r.refunded_at,
      reason: r.reason,
      is_partial: r.is_partial,
      source: r.source,
      actor_name: r.actor_uid ? staffByUid.get(r.actor_uid) ?? null : null,
    })),
  });
}

/**
 * PATCH /api/crm/passes/[id]
 * 수강권 정보 수정 — 담당강사·수업 종류·회당 시간·메모·만료일·결제 등.
 * 권한: passes.edit (default owner/admin. 설정 > 권한에서 manager/trainer 에게 부여 가능)
 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireCrmContext(request);
  if (isCrmError(ctx)) return ctx;

  const perms = await loadPermissionsForContext(ctx);
  if (!perms["passes.edit"]) {
    return NextResponse.json({ error: "수강권 수정 권한이 없습니다" }, { status: 403 });
  }

  const { id } = await params;
  const passId = Number(id);
  if (!passId) return NextResponse.json({ error: "잘못된 요청" }, { status: 400 });

  // 현재 값 로드 (센터 격리 검증 + status 재계산용)
  const { data: current } = await supabase
    .from("crm_passes")
    .select("status, expires_at, remaining_sessions, total_sessions, price_won")
    .eq("id", passId)
    .eq("center_id", ctx.centerId)
    .maybeSingle();
  if (!current) return NextResponse.json({ error: "수강권을 찾을 수 없습니다" }, { status: 404 });

  let body: {
    memo?: string;
    expires_at?: string;
    issued_at?: string;
    paid_at?: string; // 결제내역의 결제일(crm_payments.paid_at) 동기화용
    start_date?: string;
    price_won?: number;
    vat_included?: boolean;
    payment_method?: string;
    payment_method_custom?: string;
    trainer_member_id?: number;
    co_trainer_ids?: number[];
    seller_member_id?: number;
    session_minutes?: number;
    lesson_kind?: string;
    total_sessions?: number;
    remaining_sessions?: number;
    service_sessions?: number;
    attendance_mileage_earn?: number;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "잘못된 요청" }, { status: 400 });
  }

  const patch: Record<string, unknown> = {};
  if (body.memo !== undefined) patch.memo = body.memo?.trim() || null;
  if (body.expires_at) patch.expires_at = body.expires_at;
  if (body.issued_at) patch.issued_at = body.issued_at;
  if (body.start_date) patch.start_date = body.start_date;
  if (body.price_won !== undefined && body.price_won >= 0) patch.price_won = body.price_won;
  if (body.vat_included !== undefined) patch.vat_included = !!body.vat_included;
  if (body.payment_method) {
    patch.payment_method = body.payment_method;
    if (body.payment_method === "etc") {
      patch.payment_method_custom = body.payment_method_custom?.trim() || null;
    } else {
      patch.payment_method_custom = null;
    }
  }
  if (body.trainer_member_id && Number.isFinite(body.trainer_member_id)) {
    patch.trainer_member_id = Number(body.trainer_member_id);
  }
  if (body.co_trainer_ids !== undefined) {
    const primary = Number(patch.trainer_member_id ?? body.trainer_member_id ?? 0);
    const requested = Array.from(
      new Set(
        (Array.isArray(body.co_trainer_ids) ? body.co_trainer_ids : [])
          .map((n) => Number(n))
          .filter((n) => Number.isInteger(n) && n > 0 && n !== primary)
      )
    );
    if (requested.length) {
      // 본인 센터 소속 직원인지 검증
      const { data: valid } = await supabase
        .from("crm_center_members")
        .select("id")
        .eq("center_id", ctx.centerId)
        .in("id", requested);
      patch.co_trainer_ids = (valid ?? []).map((v) => v.id);
    } else {
      patch.co_trainer_ids = [];
    }
  }
  if (body.seller_member_id && Number.isFinite(body.seller_member_id)) {
    patch.seller_member_id = Number(body.seller_member_id);
  }
  if (body.session_minutes !== undefined && body.session_minutes >= 0) {
    patch.session_minutes = Number(body.session_minutes);
  }
  if (body.lesson_kind !== undefined && typeof body.lesson_kind === "string") {
    const v = normalizePassName(body.lesson_kind);
    if (v) patch.lesson_kind = v;
  }
  if (body.total_sessions !== undefined && body.total_sessions >= 0) {
    patch.total_sessions = Number(body.total_sessions);
  }
  if (body.remaining_sessions !== undefined && body.remaining_sessions >= 0) {
    patch.remaining_sessions = Number(body.remaining_sessions);
  }
  // 서비스 섹션(무료 보너스) — 수업료 계산에는 포함되지 않음
  if (body.service_sessions !== undefined && body.service_sessions >= 0) {
    patch.service_sessions = Math.max(0, Math.floor(Number(body.service_sessions) || 0));
  }
  if (body.attendance_mileage_earn !== undefined) {
    patch.attendance_mileage_earn = Math.max(
      0,
      Math.floor(Number(body.attendance_mileage_earn) || 0)
    );
  }

  // 유효기간·잔여·총횟수 변경 시 status 재계산 (환불 상태는 유지).
  // → 무기한(9999-12-31)/기간 연장·잔여 추가 시 자동으로 '유효'로 전환.
  const c = current as { status: string; expires_at: string | null; remaining_sessions: number | null; total_sessions: number | null };
  if (
    c.status !== "refunded" &&
    (patch.expires_at !== undefined ||
      patch.remaining_sessions !== undefined ||
      patch.total_sessions !== undefined)
  ) {
    const today = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
    const effExpires = (patch.expires_at as string | undefined) ?? c.expires_at;
    const effRemaining = Number((patch.remaining_sessions as number | undefined) ?? c.remaining_sessions ?? 0);
    const effTotal = Number((patch.total_sessions as number | undefined) ?? c.total_sessions ?? 0);
    const dateOk = !effExpires || String(effExpires).slice(0, 10) >= today; // 9999-12-31 → 유효
    const sessionsOk = effTotal <= 0 || effRemaining > 0; // 기간제(총횟수 0)면 세션 무관
    patch.status = dateOk && sessionsOk ? "valid" : "expired";
  }

  // 결제일만 바꾸는 요청도 허용 — 결제내역 동기화가 실제 변경이다.
  if (body.paid_at) patch.updated_at = new Date().toISOString();
  if (Object.keys(patch).length === 0) {
    return NextResponse.json({ error: "변경할 항목이 없습니다" }, { status: 400 });
  }

  // 강사 배정 변경 시: 새로 배정된 강사에게만 알림 주기 위해 기존 배정 조회
  const trainerFieldsTouched =
    body.trainer_member_id !== undefined || body.co_trainer_ids !== undefined;
  let prevAssign: { member_id: number; trainer_member_id: number | null; co_trainer_ids: number[] } | null = null;
  if (trainerFieldsTouched) {
    const { data: prev } = await supabase
      .from("crm_passes")
      .select("member_id, trainer_member_id, co_trainer_ids")
      .eq("id", passId)
      .eq("center_id", ctx.centerId)
      .maybeSingle();
    if (prev) {
      prevAssign = {
        member_id: prev.member_id,
        trainer_member_id: prev.trainer_member_id ?? null,
        co_trainer_ids: (prev.co_trainer_ids ?? []) as number[],
      };
    }
  }

  const { error } = await supabase
    .from("crm_passes")
    .update(patch as never)
    .eq("id", passId)
    .eq("center_id", ctx.centerId);

  if (error) {
    return NextResponse.json({ error: "수정 실패", detail: errDetail(error) }, { status: 500 });
  }

  await supabase.from("crm_audit_logs").insert({
    center_id: ctx.centerId,
    actor_uid: ctx.uid,
    action: "pass.update",
    entity_type: "crm_passes",
    entity_id: passId,
    payload: patch as never,
  });

  // 결제일을 바꿨으면 연결된 결제내역의 결제일도 맞춘다(단일 결제만).
  if (body.paid_at) {
    await syncProductPaymentDate({
      centerId: ctx.centerId,
      actorUid: ctx.uid,
      link: "pass_id",
      productId: passId,
      paidYmd: body.paid_at,
    });
  }

  // 가격을 바꿨으면 연결된 결제내역 금액도 맞춘다(단일 전액 결제만 — 분할/부분입금은 보존).
  if (patch.price_won !== undefined) {
    await syncProductPaymentAmount({
      centerId: ctx.centerId,
      actorUid: ctx.uid,
      link: "pass_id",
      productId: passId,
      oldPrice: (current as { price_won?: number | null }).price_won ?? -1,
      newPrice: patch.price_won as number,
    });
  }

  // 새로 배정된 강사(주강사/추가강사, 본인 제외)에게 배정 알림
  if (trainerFieldsTouched && prevAssign) {
    const newMain = (patch.trainer_member_id as number | undefined) ?? prevAssign.trainer_member_id ?? 0;
    const newCo = (patch.co_trainer_ids as number[] | undefined) ?? prevAssign.co_trainer_ids;
    const oldSet = new Set([prevAssign.trainer_member_id, ...prevAssign.co_trainer_ids].filter(Boolean) as number[]);
    const added = Array.from(
      new Set([newMain, ...newCo].filter((x) => x && !oldSet.has(x) && x !== ctx.centerMemberId))
    );
    if (added.length > 0) {
      const memberId = prevAssign.member_id;
      after(async () => {
        const [{ data: mem }, { data: trainers }] = await Promise.all([
          supabase.from("crm_members").select("name").eq("id", memberId).maybeSingle(),
          supabase
            .from("crm_center_members")
            .select("id, display_name")
            .eq("center_id", ctx.centerId)
            .in("id", added as number[]),
        ]);
        const memberName = mem?.name ?? "회원";
        const trainerNameMap = new Map((trainers ?? []).map((t) => [t.id, t.display_name]));
        for (const tid of added) {
          const isCo = tid !== newMain;
          const trainerName = trainerNameMap.get(tid as number) ?? "강사";
          await notifyStaffMember({
            centerId: ctx.centerId,
            centerMemberId: tid as number,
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
  }

  return NextResponse.json({ ok: true });
}

/**
 * DELETE /api/crm/passes/[id]
 * 수강권 환불 (status='refunded') — soft 처리.
 * 환불 시 잔여 예약 자동 취소는 별도 로직 필요 (1차 v1 에선 수동).
 */
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireCrmContext(request);
  if (isCrmError(ctx)) return ctx;

  const perms = await loadPermissionsForContext(ctx);
  if (!perms["passes.refund"]) {
    return NextResponse.json({ error: "수강권 환불 권한이 없습니다" }, { status: 403 });
  }

  const { id } = await params;
  const passId = Number(id);
  if (!passId) return NextResponse.json({ error: "잘못된 요청" }, { status: 400 });

  // 환불 금액(직원 입력). 본문이 없으면 결제 전액.
  const body = await readRefundBody(request);
  const { data: passRow } = await supabase
    .from("crm_passes")
    .select("member_id, price_won")
    .eq("id", passId)
    .eq("center_id", ctx.centerId)
    .maybeSingle();
  if (!passRow) return NextResponse.json({ error: "수강권을 찾을 수 없어요" }, { status: 404 });
  const pass = passRow as { member_id: number; price_won: number | null };
  const payment = await findProductPayment(ctx.centerId, "pass", passId);
  const paidWon = payment?.amount_won ?? pass.price_won ?? 0;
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
    // 결제행이 없는 건(0원 발급·이관분) — 상태만 바꾸고 미래 예약은 같이 취소한다
    const { error: e } = await supabase
      .from("crm_passes")
      .update({ status: "refunded" } as never)
      .eq("id", passId)
      .eq("center_id", ctx.centerId);
    error = e;
    if (!e) {
      await cancelFutureReservationsForPass({
        centerId: ctx.centerId,
        passId,
        actorUid: ctx.uid,
      });
    }
  }

  if (error) {
    return NextResponse.json({ error: "환불 처리 실패", detail: errDetail(error) }, { status: 500 });
  }

  // 결제내역에도 환불 기록을 남긴다 (결제내역 탭·누적 결제 금액과 숫자가 맞아야 한다)
  const rec = await recordRefund({
    centerId: ctx.centerId,
    memberId: pass.member_id,
    actorUid: ctx.uid,
    refundWon: parsed.won,
    paidWon,
    reason: body.reason ?? null,
    payment,
    product: { kind: "pass", id: passId },
    // 환불 창에서 '마일리지 돌려주기' 를 켠 경우: 쓴 포인트 반환 + 적립분 회수
    mileage: body.restore_mileage ? await paymentMileage(ctx.centerId, { pass_id: passId }) : undefined,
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
    action: "pass.refund",
    entity_type: "pass",
    entity_id: passId,
    payload: { refund_won: parsed.won, paid_won: paidWon, reason: body.reason ?? null } as never,
  });

  return NextResponse.json({ ok: true, refund_won: parsed.won, cart_refunded: cartRefunded });
}
