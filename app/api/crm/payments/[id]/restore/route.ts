import { errDetail } from "@/app/lib/api-error";
import { NextResponse } from "next/server";
import { supabase } from "@/app/lib/supabase";
import { requireCrmContext, isCrmError } from "@/app/lib/crm-auth";
import { loadPermissionsForContext } from "@/app/lib/crm-permissions";
import { looksLikeLockerRental } from "@/app/lib/crm-locker-sync";

export const dynamic = "force-dynamic";

/**
 * POST /api/crm/payments/[id]/restore — 환불 처리 **복원**(환불 취소).
 *
 * 잘못 환불한 건을 되돌린다.
 *   1) 환불 이력(crm_payment_refunds) 삭제
 *   2) 결제행 status: refunded → completed
 *   3) 연결 상품(회원권·수강권·대여권) status: refunded → valid
 *   4) 활동로그 payment.restore 기록
 *
 * 🚨 자동으로 되돌리지 않는 것 (화면에서 안내 후 직원이 처리):
 *   - 환불 시 정산한 마일리지 (돌려준 사용분·회수한 적립분) — 이중 정산 위험
 *   - 환불로 돌려준 쿠폰 / 반납 처리된 락커 자리(다른 회원이 받았을 수 있어 다시 배정하지 않는다)
 *
 * 락커 대여권은 예외 하나: 회원이 **그 자리를 아직 쓰고 있으면** 환불 때 줄였던 만료일을
 *   대여권 만료일까지 다시 늘린다. (2026-12-21 문호준: 재등록 락커를 환불→복원했더니 대여권은
 *   살아났는데 자리 만료일이 옛 날짜로 남아 '만료된 락커'로 보였다)
 *   - 온라인(토스) 결제는 애초에 CRM 에서 환불할 수 없으므로 복원 대상도 아니다.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireCrmContext(request);
  if (isCrmError(ctx)) return ctx;

  const perms = await loadPermissionsForContext(ctx);
  if (!perms["sales.refund"] && !perms["sales.edit"]) {
    return NextResponse.json({ error: "환불 복원 권한이 없습니다" }, { status: 403 });
  }

  const { id } = await params;
  const paymentId = Number(id) || 0;
  if (!paymentId) return NextResponse.json({ error: "잘못된 요청" }, { status: 400 });

  const { data: before } = await supabase
    .from("crm_payments")
    .select("id, member_id, status, amount_won, order_id, membership_id, pass_id, rental_id")
    .eq("id", paymentId)
    .eq("center_id", ctx.centerId)
    .maybeSingle();
  if (!before) return NextResponse.json({ error: "결제내역을 찾을 수 없어요" }, { status: 404 });

  const row = before as {
    id: number;
    member_id: number | null;
    status: string;
    amount_won: number | null;
    order_id: number | null;
    membership_id: number | null;
    pass_id: number | null;
    rental_id: number | null;
  };

  if (row.status !== "refunded") {
    return NextResponse.json({ error: "환불된 결제만 복원할 수 있어요" }, { status: 400 });
  }
  if (row.order_id) {
    return NextResponse.json(
      {
        error:
          "온라인(토스) 결제는 여기서 복원할 수 없어요. 토스 결제 상태가 원장의 기준이라 토스에서 처리해야 합니다.",
      },
      { status: 409 }
    );
  }

  // 1) 환불 이력 삭제 (금액은 로그에 남긴다)
  const { data: refunds } = await supabase
    .from("crm_payment_refunds")
    .select("id, amount_won")
    .eq("center_id", ctx.centerId)
    .eq("payment_id", row.id);
  const refundedWon = ((refunds ?? []) as { amount_won: number | null }[]).reduce(
    (s, r) => s + (r.amount_won ?? 0),
    0
  );
  if ((refunds ?? []).length > 0) {
    const { error: delErr } = await supabase
      .from("crm_payment_refunds")
      .delete()
      .eq("center_id", ctx.centerId)
      .eq("payment_id", row.id);
    if (delErr) {
      return NextResponse.json({ error: "환불 이력 삭제 실패", detail: errDetail(delErr) }, { status: 500 });
    }
  }

  // 2) 결제행 복원
  const { error: payErr } = await supabase
    .from("crm_payments")
    .update({ status: "completed", updated_at: new Date().toISOString() } as never)
    .eq("id", row.id)
    .eq("center_id", ctx.centerId);
  if (payErr) {
    return NextResponse.json({ error: "결제 복원 실패", detail: errDetail(payErr) }, { status: 500 });
  }

  // 3) 연결 상품 복원 (refunded 인 것만 — 다른 이유로 만료된 건 건드리지 않는다)
  let restoredProduct: { kind: string; id: number } | null = null;
  const productTargets: { kind: "membership" | "pass" | "rental"; table: string; id: number | null }[] = [
    { kind: "membership", table: "crm_memberships", id: row.membership_id },
    { kind: "pass", table: "crm_passes", id: row.pass_id },
    { kind: "rental", table: "crm_rentals", id: row.rental_id },
  ];
  for (const t of productTargets) {
    if (!t.id) continue;
    const { data: updated } = await supabase
      .from(t.table as "crm_memberships")
      .update({ status: "valid", updated_at: new Date().toISOString() } as never)
      .eq("id", t.id)
      .eq("center_id", ctx.centerId)
      .eq("status", "refunded")
      .select("id");
    if ((updated ?? []).length > 0) restoredProduct = { kind: t.kind, id: t.id };
  }

  // 3-1) 락커 대여권이면 — 아직 쓰고 있는 자리의 만료일을 대여권 만료일까지 다시 늘린다
  let lockerExtended: string | null = null;
  const restoredRental = (restoredProduct as { kind: string; id: number } | null)?.kind === "rental";
  if (restoredRental && row.rental_id) {
    const { data: rentalRow } = await supabase
      .from("crm_rentals")
      .select("member_id, item_name, memo, expires_at")
      .eq("id", row.rental_id)
      .eq("center_id", ctx.centerId)
      .maybeSingle();
    const rental = rentalRow as {
      member_id: number | null;
      item_name: string | null;
      memo: string | null;
      expires_at: string | null;
    } | null;
    if (rental?.member_id && rental.expires_at && looksLikeLockerRental(rental.item_name, rental.memo)) {
      const { data: assigned } = await supabase
        .from("crm_lockers")
        .select("id, zone_id, number, start_date, expires_at, crm_locker_zones!inner(name)")
        .eq("center_id", ctx.centerId)
        .eq("assigned_member_id", rental.member_id)
        .eq("state", "assigned");
      const list = (assigned ?? []) as unknown as {
        id: number;
        zone_id: number;
        number: number;
        start_date: string | null;
        expires_at: string | null;
        crm_locker_zones: { name: string };
      }[];
      const memo = rental.memo ?? "";
      const matched = list.filter((l) => memo.includes(`${l.crm_locker_zones.name} ${l.number}번`));
      const target =
        matched.length === 1 ? matched[0] : matched.length === 0 && list.length === 1 ? list[0] : null;
      // 늘리기만 한다 — 자리 만료일이 이미 더 뒤면 그대로 둔다
      if (target && (target.expires_at ?? "") < rental.expires_at) {
        const { error: lockErr } = await supabase
          .from("crm_lockers")
          .update({ expires_at: rental.expires_at } as never)
          .eq("id", target.id)
          .eq("center_id", ctx.centerId);
        if (!lockErr) {
          lockerExtended = `${target.crm_locker_zones.name} ${target.number}번 → ${rental.expires_at}`;
          await supabase.from("crm_locker_history").insert({
            center_id: ctx.centerId,
            locker_id: target.id,
            zone_id: target.zone_id,
            number: target.number,
            action: "update",
            member_id: rental.member_id,
            start_date: target.start_date,
            expires_at: rental.expires_at,
            actor_uid: ctx.uid,
            note: "환불 복원 — 만료일 다시 연장",
            changes: { expires_at: { from: target.expires_at, to: rental.expires_at } },
          } as never);
        }
      }
    }
  }

  await supabase.from("crm_audit_logs").insert({
    center_id: ctx.centerId,
    actor_uid: ctx.uid,
    action: "payment.restore",
    entity_type: "crm_payments",
    entity_id: row.id,
    payload: {
      member_id: row.member_id,
      결제금액: row.amount_won ?? 0,
      삭제한환불이력: (refunds ?? []).length,
      환불금액: refundedWon,
      복원상품: restoredProduct ? `${restoredProduct.kind}#${restoredProduct.id}` : null,
      ...(lockerExtended ? { 락커만료일연장: lockerExtended } : {}),
      note: "마일리지·쿠폰·반납된 락커 자리는 자동 복원하지 않음",
    } as never,
  });

  return NextResponse.json({
    ok: true,
    restored_product: restoredProduct,
    refunded_won: refundedWon,
  });
}
