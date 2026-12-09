import { NextResponse } from "next/server";
import { supabase } from "@/app/lib/supabase";
import { requireCrmContext, isCrmError } from "@/app/lib/crm-auth";
import { findCouponIssueForPayment } from "@/app/lib/crm-coupons-server";

export const dynamic = "force-dynamic";

const TABLE = { membership: "crm_memberships", rental: "crm_rentals", pass: "crm_passes" } as const;
const PAY_COL = { membership: "membership_id", rental: "rental_id", pass: "pass_id" } as const;
type Kind = keyof typeof TABLE;

/**
 * GET /api/crm/coupons/used-on?kind=membership|rental|pass&id=
 * 회원 상세 → 보유 상품 상세의 '쿠폰 적용' 칸. 이 상품 결제에 쓰인 쿠폰 이름(없으면 null).
 *  · 온라인 주문 결제 = 주문에 기록된 쿠폰 / 직원 발급 = 상품에 연결된 쿠폰
 */
export async function GET(request: Request) {
  const ctx = await requireCrmContext(request);
  if (isCrmError(ctx)) return ctx;
  const sp = new URL(request.url).searchParams;
  const kind = sp.get("kind") as Kind;
  const id = Number(sp.get("id"));
  if (!(kind in TABLE) || !Number.isFinite(id) || id <= 0) {
    return NextResponse.json({ error: "잘못된 요청입니다" }, { status: 400 });
  }

  // 이 센터의 상품인지 확인
  const { data: own } = await supabase
    .from(TABLE[kind])
    .select("id")
    .eq("id", id)
    .eq("center_id", ctx.centerId)
    .maybeSingle();
  if (!own) return NextResponse.json({ error: "상품을 찾을 수 없어요" }, { status: 404 });

  const { data: pays } = await supabase
    .from("crm_payments")
    .select("order_id")
    .eq("center_id", ctx.centerId)
    .eq(PAY_COL[kind], id);
  const orderIds = Array.from(
    new Set(((pays ?? []) as { order_id: number | null }[]).map((p) => p.order_id).filter((v): v is number => !!v))
  );

  let issueId: number | null = null;
  for (const orderId of orderIds) {
    issueId = await findCouponIssueForPayment({ centerId: ctx.centerId, orderId, productKind: null, productId: null });
    if (issueId) break;
  }
  if (!issueId) {
    issueId = await findCouponIssueForPayment({ centerId: ctx.centerId, orderId: null, productKind: kind, productId: id });
  }
  if (!issueId) return NextResponse.json({ coupon_name: null });

  const { data: iss } = await supabase
    .from("crm_coupon_issues")
    .select("coupon_id, status")
    .eq("id", issueId)
    .eq("center_id", ctx.centerId)
    .maybeSingle();
  const row = iss as { coupon_id: number; status: string } | null;
  // 환불로 쿠폰이 회원에게 돌아간 경우(status issued)는 '없음'
  if (!row || row.status !== "used") return NextResponse.json({ coupon_name: null });
  const { data: c } = await supabase.from("crm_coupons").select("name").eq("id", row.coupon_id).maybeSingle();
  return NextResponse.json({ coupon_name: (c as { name: string } | null)?.name ?? null });
}
