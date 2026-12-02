import { errDetail } from "@/app/lib/api-error";
import { NextResponse, after } from "next/server";
import { supabase } from "@/app/lib/supabase";
import { requireCrmContext, isCrmError } from "@/app/lib/crm-auth";
import { loadPermissionsForContext } from "@/app/lib/crm-permissions";
import { notifyCenterStaffSignupPurchase } from "@/app/lib/crm-staff-notify";
import { retireIssuedForPayment, RETIRE_KIND_LABEL } from "@/app/lib/crm-retire-issued";
import { restoreCouponAfterRefund, findCouponIssueForPayment } from "@/app/lib/crm-coupons-server";
import { markOrderItemRefunded } from "@/app/lib/crm-order-refund";
import { paymentMileage, refundCartSiblings } from "@/app/lib/crm-refund";

export const dynamic = "force-dynamic";

const METHODS = ["cash", "card", "transfer", "etc"] as const;

/**
 * PATCH /api/crm/payments/[id]  — 결제내역 항목 수정 (금액/수단/결제일/메모/상태)
 * DELETE /api/crm/payments/[id] — 결제내역 항목 삭제
 * 권한: 수정=sales.edit, 삭제=sales.delete. (센터 격리)
 * 주의: 연결된 수강권/회원권의 미수금(outstanding)은 자동 재계산하지 않음(기록만 관리).
 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireCrmContext(request);
  if (isCrmError(ctx)) return ctx;
  const perms = await loadPermissionsForContext(ctx);

  const { id } = await params;
  const paymentId = Number(id) || 0;
  if (!paymentId) return NextResponse.json({ error: "잘못된 요청" }, { status: 400 });

  let body: {
    amount_won?: number;
    method?: string;
    method_custom?: string | null;
    paid_at?: string;
    note?: string | null;
    status?: string;
    /** 환불 처리 시 실제로 돌려준 금액(직원 입력). 없으면 결제 전액. */
    refund_won?: number;
    /** 환불 사유 */
    refund_reason?: string | null;
    /** 쓴 마일리지를 돌려주고 적립분을 회수할지 */
    restore_mileage?: boolean;
    /* ── 발급창과 같은 금액 항목 수정 (결제내역 '수정' 창) ── */
    /** 정가(할인·마일리지 빼기 전 상품 금액). 🚨 DB price_won(이미 할인 후)과 다르다 */
    product_list_price_won?: number;
    /** (구버전 화면) 상품 금액 — 금액 변경에는 더 이상 쓰지 않는다. 새로고침 안내용 */
    product_price_won?: number;
    /** 할인 금액 */
    product_discount_won?: number;
    /** 쓴 마일리지 */
    product_mileage_used?: number;
    /** 부가세 포함 금액인지 — 상품 레코드의 vat_included (금액은 바꾸지 않는다) */
    product_vat_included?: boolean;
    /** 판매 직원 (crm_center_members.id). null = 비우기 */
    product_seller_member_id?: number | null;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "잘못된 요청" }, { status: 400 });
  }

  // 권한 분기: 상태 변경(환불/취소)은 sales.refund, 그 외 필드 수정은 sales.edit
  const changingFields =
    body.amount_won !== undefined ||
    body.method !== undefined ||
    body.method_custom !== undefined ||
    body.paid_at !== undefined ||
    body.note !== undefined;
  const changingStatus = body.status !== undefined;
  if (changingFields && !perms["sales.edit"]) {
    return NextResponse.json({ error: "결제내역 수정 권한이 없습니다" }, { status: 403 });
  }
  if (changingStatus && !perms["sales.refund"] && !perms["sales.edit"]) {
    return NextResponse.json({ error: "환불 권한이 없습니다" }, { status: 403 });
  }

  const { data: cur } = await supabase
    .from("crm_payments")
    .select("id, member_id, amount_won, status, order_id, paid_at")
    .eq("id", paymentId)
    .eq("center_id", ctx.centerId)
    .maybeSingle();
  if (!cur) return NextResponse.json({ error: "결제내역을 찾을 수 없어요" }, { status: 404 });
  const before = cur as {
    id: number;
    member_id: number;
    amount_won: number;
    status: string;
    order_id: number | null;
    paid_at: string;
  };

  /* ── 상품 금액·할인·마일리지 수정 (결제내역 '수정' 창) ───────────────────────
     결제행만 고치면 상품 레코드와 어긋나고 마일리지도 맞지 않는다.
     상품(회원권·수강권·대여권)의 금액·할인·마일리지를 함께 고치고,
     바뀐 마일리지 차액만큼 회원 잔액과 원장을 정산한 뒤, 결제액을 다시 계산한다. */
  const editsProduct =
    body.product_list_price_won !== undefined ||
    body.product_price_won !== undefined ||
    body.product_discount_won !== undefined ||
    body.product_mileage_used !== undefined ||
    body.product_vat_included !== undefined ||
    body.product_seller_member_id !== undefined;
  if (editsProduct) {
    if (!perms["sales.edit"]) {
      return NextResponse.json({ error: "결제내역 수정 권한이 없습니다" }, { status: 403 });
    }
    const { data: link } = await supabase
      .from("crm_payments")
      .select("membership_id, pass_id, rental_id")
      .eq("id", before.id)
      .maybeSingle();
    const l = (link ?? {}) as { membership_id?: number | null; pass_id?: number | null; rental_id?: number | null };
    const table = l.membership_id
      ? "crm_memberships"
      : l.pass_id
        ? "crm_passes"
        : l.rental_id
          ? "crm_rentals"
          : null;
    const productId = l.membership_id ?? l.pass_id ?? l.rental_id ?? null;
    if (!table || !productId) {
      return NextResponse.json(
        { error: "이 결제에는 연결된 상품이 없어 금액을 수정할 수 없어요" },
        { status: 400 }
      );
    }
    const { data: prodRow } = await supabase
      .from(table)
      .select("price_won, discount_won, mileage_used, vat_included, seller_member_id")
      .eq("id", productId)
      .eq("center_id", ctx.centerId)
      .maybeSingle();
    const prod = (prodRow ?? {}) as {
      price_won?: number | null;
      discount_won?: number | null;
      mileage_used?: number | null;
      vat_included?: boolean | null;
      seller_member_id?: number | null;
    };
    const nz = (v: unknown, fallback: number) => {
      if (v === undefined) return fallback;
      const n = Math.trunc(Number(v));
      return Number.isFinite(n) && n >= 0 ? n : fallback;
    };
    /* 🚨 금액 규칙 (2026-12-02 이중 할인 사고 후 정리)
       - DB price_won = 할인까지 빠진 금액. discount_won 은 기록용 → price_won 에서 다시 빼면 안 된다.
       - 마일리지는 경로마다 price_won 에 빠져 있기도(회원앱 구매) 아니기도(카운터 발급) 하다
         → 그 행의 기존 방식을 그대로 유지한다.
       - 정가는 '이 결제액 + 할인 + 마일리지' 로 계산한다(화면도 같은 식). */
    const oldPrice = Math.max(0, Number(prod.price_won) || 0);
    const oldDiscount = Math.max(0, Number(prod.discount_won) || 0);
    const oldMileage = Math.max(0, Math.floor(Number(prod.mileage_used) || 0));
    const oldPaid = Math.max(0, before.amount_won ?? 0);
    const oldList = oldPaid + oldDiscount + oldMileage;
    if (body.product_list_price_won === undefined && body.product_price_won !== undefined && body.product_price_won !== oldPrice) {
      return NextResponse.json(
        { error: "화면이 이전 버전이에요. 새로고침한 뒤 다시 수정해 주세요." },
        { status: 400 }
      );
    }
    const nextList = nz(body.product_list_price_won, oldList);
    const nextDiscount = nz(body.product_discount_won, oldDiscount);
    const nextMileage = nz(body.product_mileage_used, oldMileage);
    const nextPaid = Math.max(0, nextList - nextDiscount - nextMileage);
    // price_won 은 행의 기존 마일리지 방식을 따른다: 마일리지가 이미 빠져 있던 행이면 실결제액, 아니면 실결제액+마일리지
    const mileageNetted = oldMileage === 0 || oldPrice !== oldPaid + oldMileage;
    const nextPrice = mileageNetted ? nextPaid : nextPaid + nextMileage;
    // 금액 항목이 실제로 바뀌었을 때만 결제액을 다시 계산한다.
    //   🚨 예전엔 판매 직원·메모만 고쳐도 결제액을 '가격−할인−마일리지'로 덮어써서,
    //      한 상품을 여러 번 나눠 낸 결제(700,000+70,000)의 한 줄이 상품 전액으로 바뀌었다.
    const amountsChanged =
      nextList !== oldList ||
      nextDiscount !== oldDiscount ||
      nextMileage !== oldMileage;
    if (amountsChanged) {
      const linkCol = table === "crm_memberships" ? "membership_id" : table === "crm_passes" ? "pass_id" : "rental_id";
      const { count: otherPays } = await supabase
        .from("crm_payments")
        .select("id", { count: "exact", head: true })
        .eq("center_id", ctx.centerId)
        .eq(linkCol, productId)
        .neq("id", before.id)
        .neq("status", "refunded");
      if ((otherPays ?? 0) > 0) {
        return NextResponse.json(
          {
            error:
              "이 상품은 결제가 여러 건으로 나뉘어 있어 여기서 금액을 바꿀 수 없어요. 판매 직원·부가세·결제수단·메모는 바꿀 수 있어요.",
          },
          { status: 400 }
        );
      }
    }
    // 부가세 포함 여부 — 상품에 저장해 두면 매출(부가세 제외)·선수금·커미션·급여가 모두 이 값을 그대로 읽는다
    const nextVat =
      typeof body.product_vat_included === "boolean" ? body.product_vat_included : !!prod.vat_included;
    // 판매 직원 — 강사 매출(회원권·기타)·매출 목록 '담당'·강사 대시보드가 이 값으로 귀속한다
    let nextSeller: number | null = prod.seller_member_id ?? null;
    if (body.product_seller_member_id !== undefined) {
      const sid = body.product_seller_member_id === null ? null : Math.trunc(Number(body.product_seller_member_id));
      if (sid !== null) {
        if (!Number.isFinite(sid) || sid <= 0) {
          return NextResponse.json({ error: "판매 직원이 올바르지 않아요" }, { status: 400 });
        }
        const { data: staffRow } = await supabase
          .from("crm_center_members")
          .select("id")
          .eq("id", sid)
          .eq("center_id", ctx.centerId)
          .maybeSingle();
        if (!staffRow) {
          return NextResponse.json({ error: "이 센터 직원이 아니에요" }, { status: 400 });
        }
      }
      nextSeller = sid;
    }

    // 마일리지 차액 정산 — 더 썼으면 잔액에서 더 빼고, 덜 썼으면 돌려준다
    const diff = nextMileage - oldMileage;
    if (diff !== 0) {
      const { data: mem } = await supabase
        .from("crm_members")
        .select("mileage")
        .eq("id", before.member_id)
        .eq("center_id", ctx.centerId)
        .maybeSingle();
      const balance = mem?.mileage ?? 0;
      if (diff > 0 && balance < diff) {
        return NextResponse.json(
          { error: `보유 마일리지(${balance.toLocaleString()}P)보다 많이 쓸 수 없어요` },
          { status: 400 }
        );
      }
      const nextBalance = Math.max(0, balance - diff);
      await supabase
        .from("crm_members")
        .update({ mileage: nextBalance } as never)
        .eq("id", before.member_id)
        .eq("center_id", ctx.centerId);
      await supabase.from("crm_member_mileage_logs").insert({
        center_id: ctx.centerId,
        member_id: before.member_id,
        delta: -diff,
        reason: "payment_edit",
        balance_after: nextBalance,
      } as never);
    }

    const prodPatch: Record<string, unknown> = {
      vat_included: nextVat,
      seller_member_id: nextSeller,
      updated_at: new Date().toISOString(),
    };
    if (amountsChanged) {
      prodPatch.price_won = nextPrice;
      prodPatch.discount_won = nextDiscount;
      prodPatch.mileage_used = nextMileage;
      // 회원권·수강권은 미수금도 다시 계산한다(대여권엔 미수금 컬럼이 없다)
      if (table !== "crm_rentals") {
        prodPatch.outstanding_won = 0;
        prodPatch.payment_status = "paid";
      }
    }
    await supabase.from(table).update(prodPatch as never).eq("id", productId).eq("center_id", ctx.centerId);

    // 결제행 금액은 서버가 계산한 실결제액으로 맞춘다 (금액을 바꿨을 때만)
    if (amountsChanged) body.amount_won = nextPaid;
    else delete body.amount_won;

    // 판매 직원이 바뀌었으면 로그에 이름으로 남긴다
    const prevSeller = prod.seller_member_id ?? null;
    const sellerAudit: Record<string, string> = {};
    if (nextSeller !== prevSeller) {
      const ids = [nextSeller, prevSeller].filter((v): v is number => !!v);
      const { data: names } = ids.length
        ? await supabase.from("crm_center_members").select("id, display_name").eq("center_id", ctx.centerId).in("id", ids)
        : { data: [] as { id: number; display_name: string }[] };
      const nameOf = (v: number | null) =>
        v ? (names ?? []).find((n) => n.id === v)?.display_name ?? `직원 #${v}` : "없음";
      sellerAudit["판매 직원"] = `${nameOf(prevSeller)}→${nameOf(nextSeller)}`;
    }

    await supabase.from("crm_audit_logs").insert({
      center_id: ctx.centerId,
      actor_uid: ctx.uid,
      action: "payment.update",
      entity_type: "crm_payments",
      entity_id: before.id,
      // 로그 탭은 앞 5개 항목만 보여 주므로 바뀐 것(판매 직원·부가세)을 앞에 둔다
      payload: {
        ...sellerAudit,
        ...(nextVat !== !!prod.vat_included ? { 부가세: nextVat ? "미포함→포함" : "포함→미포함" } : {}),
        금액: nextPrice,
        할인: nextDiscount,
        실결제: nextPaid,
        "마일리지 사용": nextMileage,
        "이전 마일리지": oldMileage,
      } as never,
    });
  }

  const patch: Record<string, unknown> = {};
  if (body.amount_won !== undefined) {
    const n = Math.trunc(Number(body.amount_won));
    if (!Number.isFinite(n) || n < 0) return NextResponse.json({ error: "금액이 올바르지 않아요" }, { status: 400 });
    patch.amount_won = n;
  }
  if (body.method !== undefined) {
    if (!METHODS.includes(body.method as (typeof METHODS)[number])) {
      return NextResponse.json({ error: "결제 수단이 올바르지 않아요" }, { status: 400 });
    }
    patch.method = body.method;
    patch.method_custom = body.method === "etc" ? (body.method_custom?.trim() || null) : null;
  } else if (body.method_custom !== undefined) {
    patch.method_custom = body.method_custom?.trim() || null;
  }
  if (body.paid_at !== undefined && body.paid_at) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(body.paid_at)) {
      // 날짜만 온 경우 — 원래 결제 시각(KST)은 지킨다.
      //   🚨 예전엔 KST 정오로 덮어써서, 날짜를 안 바꾸고 저장만 해도 시각이 12:00 이 됐다.
      //      같은 결제(±3초)로 묶는 장바구니 환불·신규/재등록 판정이 이 시각을 쓴다.
      const curKst = before.paid_at
        ? new Date(new Date(before.paid_at).getTime() + 9 * 3600 * 1000).toISOString()
        : null;
      if (!curKst) {
        patch.paid_at = new Date(`${body.paid_at}T12:00:00+09:00`).toISOString();
      } else if (body.paid_at !== curKst.slice(0, 10)) {
        patch.paid_at = new Date(`${body.paid_at}T${curKst.slice(11, 23)}+09:00`).toISOString();
      }
    } else {
      patch.paid_at = new Date(body.paid_at).toISOString();
    }
  }
  if (body.note !== undefined) patch.note = body.note?.trim() || null;
  if (body.status !== undefined) patch.status = body.status;

  if (Object.keys(patch).length === 0) {
    return NextResponse.json({ ok: true });
  }

  const { error } = await supabase
    .from("crm_payments")
    .update(patch as never)
    .eq("id", paymentId)
    .eq("center_id", ctx.centerId);
  if (error) return NextResponse.json({ error: "수정 실패", detail: errDetail(error) }, { status: 500 });

  /* 환불로 바뀐 순간을 이력에 남기고, 발급된 이용권을 회수한다.
     결제내역은 원장이라 결제 행의 status 만 바꾸면 "결제했다"는 사실이 사라진다.
     source='center' = 장부상 처리. PG 대금은 따로 취소해야 한다. */
  /**
   * 🚨 PG(토스)로 받은 결제는 CRM 에서 환불하지 못한다 (2026-09-24 사용자 확정).
   *    CRM 환불은 장부만 정리하고 돈은 토스에 그대로 남아 두 곳이 어긋난다.
   *    토스에서 취소해야 대금이 실제로 돌아가고, 그 알림(웹훅)으로 CRM 이 반영된다.
   */
  if (patch.status === "refunded" && before.order_id) {
    return NextResponse.json(
      {
        error:
          "온라인 결제는 여기서 환불할 수 없어요. 결제한 곳(토스·KG이니시스·온누리 가맹점 앱)에서 취소하면 이용권 회수로 이어집니다.",
        code: "PG_REFUND_ONLY",
      },
      { status: 409 }
    );
  }

  // 환불 금액 검증 — 결제액을 넘을 수 없다. 미지정이면 전액.
  const paidWon = Math.max(0, before.amount_won ?? 0);
  let refundWon = paidWon;
  if (patch.status === "refunded" && body.refund_won !== undefined) {
    const n = Math.trunc(Number(body.refund_won));
    if (!Number.isFinite(n) || n < 0) {
      return NextResponse.json({ error: "환불 금액이 올바르지 않아요" }, { status: 400 });
    }
    if (n > paidWon) {
      return NextResponse.json(
        { error: `결제 금액(${paidWon.toLocaleString()}원)보다 많이 환불할 수 없어요` },
        { status: 400 }
      );
    }
    refundWon = n;
  }

  let retired: { kind: string | null; label: string | null } | null = null;
  if (patch.status === "refunded" && before.status !== "refunded") {
    const { error: refErr } = await supabase.from("crm_payment_refunds").insert({
      center_id: ctx.centerId,
      member_id: before.member_id,
      payment_id: before.id,
      order_id: before.order_id,
      amount_won: refundWon,
      source: "center",
      is_partial: refundWon < (before.amount_won ?? 0),
      reason: body.refund_reason?.trim() || body.note?.trim() || null,
      actor_uid: ctx.uid,
    } as never);
    if (refErr) {
      return NextResponse.json(
        { error: "환불 이력 기록 실패", detail: errDetail(refErr) },
        { status: 500 }
      );
    }

    // 회수하면 연결이 끊기므로, 쿠폰을 찾을 때 쓸 상품 id 를 미리 확보한다
    const { data: linkRow } = await supabase
      .from("crm_payments")
      .select("pass_id, membership_id, rental_id")
      .eq("id", before.id)
      .maybeSingle();
    const link = (linkRow ?? {}) as { pass_id?: number | null; membership_id?: number | null; rental_id?: number | null };
    const retiredProductId = {
      pass: link.pass_id ?? null,
      membership: link.membership_id ?? null,
      rental: link.rental_id ?? null,
    };

    // 🚨 환불하면 발급된 이용권도 회수한다 (2026-09-24 확정)
    const r = await retireIssuedForPayment({
      centerId: ctx.centerId,
      paymentId: before.id,
      actorUid: ctx.uid,
    });
    if (!r.ok) {
      return NextResponse.json(
        { error: r.error ?? "이용권 회수에 실패했어요" },
        { status: 500 }
      );
    }
    retired = { kind: r.kind, label: r.label };

    // 이 결제에 쓴 쿠폰이 있으면 회원에게 돌려준다
    const couponIssueId = await findCouponIssueForPayment({
      centerId: ctx.centerId,
      orderId: before.order_id,
      productKind: r.kind,
      productId:
        r.kind === "membership"
          ? retiredProductId.membership
          : r.kind === "pass"
            ? retiredProductId.pass
            : retiredProductId.rental,
    });
    if (couponIssueId) await restoreCouponAfterRefund(couponIssueId);

    // 묶음 결제면 이 항목만 환불로 표시하고, 전부 환불됐을 때만 주문도 환불로 바꾼다
    await markOrderItemRefunded({
      centerId: ctx.centerId,
      paymentId: before.id,
      amountWon: refundWon,
    });

    /* 마일리지 정산 — 환불 창에서 '돌려주기' 를 켠 경우.
       쓴 포인트는 돌려주고 적립분은 회수한다(온라인 환불과 같은 규칙). */
    if (body.restore_mileage) {
      const mil = await paymentMileage(ctx.centerId, {
        membership_id: retiredProductId.membership,
        pass_id: retiredProductId.pass,
        rental_id: retiredProductId.rental,
      });
      if (mil.used > 0 || mil.earned > 0) {
        const { data: mem } = await supabase
          .from("crm_members")
          .select("mileage")
          .eq("id", before.member_id)
          .eq("center_id", ctx.centerId)
          .maybeSingle();
        const balance = mem?.mileage ?? 0;
        const afterReturn = balance + mil.used;
        const next = Math.max(0, afterReturn - mil.earned);
        await supabase
          .from("crm_members")
          .update({ mileage: next } as never)
          .eq("id", before.member_id)
          .eq("center_id", ctx.centerId);
        const mlogs: Record<string, unknown>[] = [];
        if (mil.used > 0)
          mlogs.push({ center_id: ctx.centerId, member_id: before.member_id, delta: mil.used, reason: "order_refund", balance_after: afterReturn });
        if (mil.earned > 0)
          mlogs.push({ center_id: ctx.centerId, member_id: before.member_id, delta: -mil.earned, reason: "order_refund", balance_after: next });
        if (mlogs.length) await supabase.from("crm_member_mileage_logs").insert(mlogs as never);
      }
    }

    /* 장바구니로 함께 결제한 다른 상품도 같이 환불 */
    await refundCartSiblings({
      centerId: ctx.centerId,
      actorUid: ctx.uid,
      payment: {
        id: before.id,
        member_id: before.member_id,
        paid_at: before.paid_at,
        order_id: before.order_id,
      },
      reason: body.refund_reason ?? null,
      settleMileage: !!body.restore_mileage,
      retire: async (pid) => {
        const rr = await retireIssuedForPayment({ centerId: ctx.centerId, paymentId: pid, actorUid: ctx.uid });
        return { ok: rr.ok, error: rr.error };
      },
    });

    if (r.kind) {
      await supabase.from("crm_audit_logs").insert({
        center_id: ctx.centerId,
        actor_uid: ctx.uid,
        action: "payment.refund",
        entity_type: "crm_payments",
        entity_id: before.id,
        payload: {
          member_id: before.member_id,
          환불금액: refundWon,
          회수항목: RETIRE_KIND_LABEL[r.kind] ?? r.kind,
          상품명: r.label,
          처리경로: "센터에서 환불 처리(장부) · PG 대금은 별도 취소 필요",
          ...(r.locker
            ? { 락커: `반납 ${r.locker.returned}건 · 기간원복 ${r.locker.reverted}건` }
            : {}),
        } as never,
      });
    }
  }

  await supabase.from("crm_audit_logs").insert({
    center_id: ctx.centerId,
    actor_uid: ctx.uid,
    action: "payment.update",
    entity_type: "crm_payments",
    entity_id: paymentId,
    payload: patch as never,
  });
  return NextResponse.json({ ok: true, retired });
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireCrmContext(request);
  if (isCrmError(ctx)) return ctx;
  const perms = await loadPermissionsForContext(ctx);
  if (!perms["sales.delete"]) {
    return NextResponse.json({ error: "결제내역 삭제 권한이 없습니다" }, { status: 403 });
  }

  const { id } = await params;
  const paymentId = Number(id) || 0;
  if (!paymentId) return NextResponse.json({ error: "잘못된 요청" }, { status: 400 });

  const { data: cur } = await supabase
    .from("crm_payments")
    .select("id, member_id, pass_id, membership_id, rental_id, amount_won")
    .eq("id", paymentId)
    .eq("center_id", ctx.centerId)
    .maybeSingle();
  if (!cur) return NextResponse.json({ error: "결제내역을 찾을 수 없어요" }, { status: 404 });

  const memberId = (cur as { member_id: number | null }).member_id ?? null;
  const membershipId = (cur as { membership_id: number | null }).membership_id ?? null;
  const passId = (cur as { pass_id: number | null }).pass_id ?? null;
  const rentalId = (cur as { rental_id: number | null }).rental_id ?? null;
  const refundAmount = (cur as { amount_won: number | null }).amount_won ?? 0;

  // 이 결제에 연결된 '단일 상품'만 삭제. 묶음(장바구니) 결제라도 각 상품이 각자 결제행이므로
  // 한 결제내역을 지우면 그 상품 하나만 삭제된다. (락커 대여권일 때만 해당 락커 원복)
  const removed = {
    counts: { memberships: 0, passes: 0, rentals: 0, lockers_returned: 0, lockers_reverted: 0 },
    memberships: [] as unknown[],
    passes: [] as unknown[],
    rentals: [] as unknown[],
    lockers: [] as unknown[],
  };
  const nowIso = new Date().toISOString();

  // 락커 대여권 삭제 시: 이 구매(±3초)로 배정/연장된 락커만 원복
  if (rentalId && memberId) {
    const { data: rentalInfo } = await supabase
      .from("crm_rentals")
      .select("created_at, item_name, memo")
      .eq("id", rentalId)
      .eq("center_id", ctx.centerId)
      .maybeSingle();
    const ri = rentalInfo as { created_at: string; item_name: string | null; memo: string | null } | null;
    const isLockerRental =
      !!ri &&
      ((ri.memo ?? "").includes("미배정") ||
        /\d+번/.test(ri.memo ?? "") ||
        (ri.memo ?? "").includes("락커") ||
        /^(락커|상가)/.test((ri.item_name ?? "").trim()));
    if (isLockerRental && ri) {
      const lo = new Date(Date.parse(ri.created_at) - 3000).toISOString();
      const hi = new Date(Date.parse(ri.created_at) + 3000).toISOString();
      const { data: lhData } = await supabase
        .from("crm_locker_history")
        .select("locker_id, created_at")
        .eq("center_id", ctx.centerId)
        .eq("member_id", memberId)
        .eq("action", "assign")
        .gte("created_at", lo)
        .lte("created_at", hi);
      const lockerHist = (lhData ?? []) as { locker_id: number; created_at: string }[];
      const lockerIds = Array.from(new Set(lockerHist.map((h) => h.locker_id)));
      for (const lid of lockerIds) {
        const thisAssign = lockerHist
          .filter((h) => h.locker_id === lid)
          .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0];
        if (!thisAssign) continue;
        const { data: prev } = await supabase
          .from("crm_locker_history")
          .select("action, start_date, expires_at")
          .eq("locker_id", lid)
          .lt("created_at", thisAssign.created_at)
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        const { data: lk } = await supabase
          .from("crm_lockers")
          .select("zone_id, number, start_date, expires_at")
          .eq("id", lid)
          .eq("center_id", ctx.centerId)
          .maybeSingle();
        const prevRow = prev as { action: string; start_date: string | null; expires_at: string | null } | null;
        if (prevRow && prevRow.action === "assign") {
          await supabase
            .from("crm_lockers")
            .update({ start_date: prevRow.start_date, expires_at: prevRow.expires_at, updated_at: nowIso } as never)
            .eq("id", lid)
            .eq("center_id", ctx.centerId);
          if (lk) {
            await supabase.from("crm_locker_history").insert({
              center_id: ctx.centerId, locker_id: lid,
              zone_id: (lk as { zone_id: number }).zone_id, number: (lk as { number: number }).number,
              action: "update", member_id: memberId,
              start_date: prevRow.start_date, expires_at: prevRow.expires_at, actor_uid: ctx.uid,
            } as never);
          }
          removed.counts.lockers_reverted++;
          removed.lockers.push({ id: lid, action: "reverted" });
        } else {
          await supabase
            .from("crm_lockers")
            // 비밀번호는 자리에 남겨 둔다 (회수해도 유지 — 다시 배정할 때 그대로 씀)
            .update({ state: "unassigned", assigned_member_id: null, start_date: null, expires_at: null, memo: null, updated_at: nowIso } as never)
            .eq("id", lid)
            .eq("center_id", ctx.centerId);
          if (lk) {
            await supabase.from("crm_locker_history").insert({
              center_id: ctx.centerId, locker_id: lid,
              zone_id: (lk as { zone_id: number }).zone_id, number: (lk as { number: number }).number,
              action: "return", member_id: memberId, actor_uid: ctx.uid,
              // 회수 기록 '만료된 날짜'용 — 회수 직전 기간
              start_date: (lk as { start_date: string | null }).start_date,
              expires_at: (lk as { expires_at: string | null }).expires_at,
            } as never);
          }
          removed.counts.lockers_returned++;
          removed.lockers.push({ id: lid, action: "returned" });
        }
      }
    }
  }

  // 단일 상품 삭제 (연결 결제·예약은 FK CASCADE 로 함께 삭제)
  if (membershipId) {
    await supabase.from("crm_memberships").delete().eq("id", membershipId).eq("center_id", ctx.centerId);
    removed.counts.memberships = 1;
  } else if (passId) {
    await supabase.from("crm_passes").delete().eq("id", passId).eq("center_id", ctx.centerId);
    removed.counts.passes = 1;
  } else if (rentalId) {
    await supabase.from("crm_rentals").delete().eq("id", rentalId).eq("center_id", ctx.centerId);
    removed.counts.rentals = 1;
  }

  // 결제 레코드 삭제 (상품 CASCADE 로 이미 지워졌으면 no-op)
  const { error } = await supabase
    .from("crm_payments")
    .delete()
    .eq("id", paymentId)
    .eq("center_id", ctx.centerId);
  if (error) return NextResponse.json({ error: "삭제 실패", detail: errDetail(error) }, { status: 500 });

  await supabase.from("crm_audit_logs").insert({
    center_id: ctx.centerId,
    actor_uid: ctx.uid,
    action: "payment.delete",
    entity_type: "crm_payments",
    entity_id: paymentId,
    payload: removed as never,
  });

  // 가입 및 등록 알림 — 구매취소(환불). 상품 유형 라벨 + 환불 금액.
  if (memberId) {
    const refundProduct = membershipId ? "회원권" : passId ? "수강권" : rentalId ? "대여권" : "상품";
    after(() =>
      notifyCenterStaffSignupPurchase({
        centerId: ctx.centerId,
        kind: "refund",
        memberId,
        productName: refundProduct,
        amountWon: refundAmount,
      })
    );
  }
  return NextResponse.json({ ok: true, removed });
}
