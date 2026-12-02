import { supabase } from "@/app/lib/supabase";
import { rentalKindKey } from "@/app/lib/crm-locker-sync";
import type { SalesCategory } from "@/app/lib/crm-sales";

/**
 * BROJ 매출 원장(crm_sales)은 엑셀 이관 시점까지만 채워져 있다.
 * 그 이후(= CRM 에서 직접 발급한 건)의 매출은 발급 테이블에서 합산해야 한다.
 * 정산(app/lib/crm-settlement.ts)·통계(center-revenue)가 쓰던 규칙을 여기로 모아
 * 대시보드까지 같은 숫자를 쓰게 한다.
 */

export interface IssuanceSale {
  amount_won: number;
  category: SalesCategory;
  member_id: number | null;
  /** 매출 귀속일(KST, YYYY-MM-DD) = **결제일** (2026-12-01 사장님 결정) */
  ymd: string;
  /** 결제수단 cash/card/transfer/etc */
  method: string | null;
  /** crm_payments.id */
  payment_id: number;
}

async function pageAll<T>(
  q: (from: number, to: number) => PromiseLike<{ data: unknown; error: unknown }>
): Promise<T[]> {
  const out: T[] = [];
  const size = 1000;
  for (let from = 0; ; from += size) {
    const { data } = await q(from, from + size - 1);
    const rows = (data ?? []) as T[];
    out.push(...rows);
    if (rows.length < size) break;
  }
  return out;
}

const nextYmd = (v: string) => {
  const d = new Date(`${v}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};

/** 원장이 커버하는 마지막 날(KST). 원장이 아예 없으면 null. */
export async function salesCutoffYmd(centerId: number): Promise<string | null> {
  const { data } = await supabase
    .from("crm_sales")
    .select("tx_at")
    .eq("center_id", centerId)
    .order("tx_at", { ascending: false })
    .limit(1);
  const maxTx = (data?.[0] as { tx_at?: string } | undefined)?.tx_at;
  if (!maxTx) return null;
  return new Date(new Date(maxTx).getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

/** 상품 연결이 끊긴 결제(예전 환불 방식 = 상품 삭제)의 종류를 상품명으로 추정 */
function categoryFromLabel(label: string | null): SalesCategory {
  const name = (label ?? "").trim();
  const kind = rentalKindKey(name, null);
  if (kind === "locker") return "locker";
  if (kind === "apparel") return "rental";
  if (/PT|수강|레슨|필라테스|클래스|OT|O\.T/i.test(name) && !/이용권|회원권|개월|일권/.test(name)) return "lesson";
  return "membership";
}

/**
 * [startYmd, endExclYmd) 중 **원장이 커버하지 못하는 구간**의 CRM 매출 — **결제일 기준**.
 * 원장 컷오프 다음날부터만 집계하므로 fetchSales() 결과와 그대로 더해도 이중집계되지 않는다.
 *
 * 🚨 2026-12-01 사장님 결정: 매출은 '결제한 날' 달에 잡는다.
 *    예전엔 회원권·대여권을 '이용 시작일' 달에 넣어서, 11월에 결제한 12월 시작 재등록이
 *    11월 매출에서 빠지고(9건 1,232,915원) 10월 결제분이 11월에 들어와 재무 시트와 어긋났다.
 *    이제 crm_payments(paid_at, 취소 제외) 를 그대로 쓴다 — 매출 리스트(crm-sales-list)와 같은 원천.
 *    환불은 fetchRefundSales 가 '환불한 달'에 마이너스로 따로 뺀다(환불된 결제도 결제한 달 매출엔 남긴다).
 *    금액 = 실제 결제액(amount_won). 상품가(price_won)와 달리 마일리지·할인 차감 후 금액이다.
 */
export async function fetchIssuanceSales(
  centerId: number,
  startYmd: string,
  endExclYmd: string
): Promise<IssuanceSale[]> {
  const cutoff = await salesCutoffYmd(centerId);
  const from = cutoff && nextYmd(cutoff) > startYmd ? nextYmd(cutoff) : startYmd;
  if (from >= endExclYmd) return [];

  type PayRow = {
    id: number;
    member_id: number | null;
    amount_won: number | null;
    paid_at: string;
    method: string | null;
    membership_id: number | null;
    pass_id: number | null;
    rental_id: number | null;
    product_label: string | null;
  };
  const pays = await pageAll<PayRow>((f, t) =>
    supabase
      .from("crm_payments")
      .select("id, member_id, amount_won, paid_at, method, membership_id, pass_id, rental_id, product_label")
      .eq("center_id", centerId)
      .in("status", ["completed", "refunded"])
      .gte("paid_at", `${from}T00:00:00+09:00`)
      .lt("paid_at", `${endExclYmd}T00:00:00+09:00`)
      .order("id")
      .range(f, t)
  );

  // 대여권은 락커/운동복을 갈라야 한다 — 실물 이름으로.
  const rentalIds = Array.from(new Set(pays.map((p) => p.rental_id).filter((v): v is number => !!v)));
  const rentalById = new Map<number, { item_name: string | null; memo: string | null }>();
  for (let i = 0; i < rentalIds.length; i += 500) {
    const { data } = await supabase
      .from("crm_rentals")
      .select("id, item_name, memo")
      .eq("center_id", centerId)
      .in("id", rentalIds.slice(i, i + 500));
    for (const r of (data ?? []) as { id: number; item_name: string | null; memo: string | null }[]) {
      rentalById.set(Number(r.id), { item_name: r.item_name, memo: r.memo });
    }
  }

  const out: IssuanceSale[] = [];
  for (const p of pays) {
    let category: SalesCategory;
    if (p.membership_id) category = "membership";
    else if (p.pass_id) category = "lesson";
    else if (p.rental_id) {
      const r = rentalById.get(p.rental_id);
      category =
        rentalKindKey(r?.item_name ?? p.product_label ?? null, r?.memo ?? null) === "locker" ? "locker" : "rental";
    } else category = categoryFromLabel(p.product_label);
    out.push({
      amount_won: p.amount_won ?? 0,
      category,
      member_id: p.member_id,
      ymd: new Date(new Date(p.paid_at).getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10),
      method: p.method,
      payment_id: Number(p.id),
    });
  }
  return out;
}

export interface RefundSale {
  /** 음수(환불액) */
  amount_won: number;
  category: SalesCategory;
  member_id: number | null;
  /** 원결제 수단 (cash/card/transfer/etc) — 결제수단별 매출에서도 빼기 위해 */
  method: string | null;
  refunded_at: string;
  /** crm_payment_refunds.id — 외부 연동 API 가 환불 건을 한 줄씩 내보낼 때 쓴다 */
  refund_id: number;
  /** 원결제 crm_payments.id */
  payment_id: number | null;
}

/**
 * [startYmd, endExclYmd) 에 **환불된 금액**(환불한 달 기준, 음수).
 * 결제월 매출은 그대로 두고 환불한 달에 마이너스로 반영한다.
 *
 * BROJ 원장(crm_sales)에는 이관분 환불이 이미 음수로 들어 있으므로,
 * 원장 컷오프 이후 구간만 집계해 이중 차감을 막는다.
 */
export async function fetchRefundSales(
  centerId: number,
  startYmd: string,
  endExclYmd: string
): Promise<RefundSale[]> {
  const cutoff = await salesCutoffYmd(centerId);
  const from = cutoff && nextYmd(cutoff) > startYmd ? nextYmd(cutoff) : startYmd;
  if (from >= endExclYmd) return [];

  const refunds = await pageAll<{
    id: number;
    amount_won: number | null;
    member_id: number | null;
    payment_id: number | null;
    refunded_at: string;
  }>((f, t) =>
    supabase
      .from("crm_payment_refunds")
      .select("id, amount_won, member_id, payment_id, refunded_at")
      .eq("center_id", centerId)
      .gte("refunded_at", `${from}T00:00:00+09:00`)
      .lt("refunded_at", `${endExclYmd}T00:00:00+09:00`)
      .range(f, t)
  );
  if (refunds.length === 0) return [];

  // 카테고리·결제수단은 원결제행에서 가져온다 (상품 연결이 끊긴 과거 건은 상품명으로 추정)
  const payIds = Array.from(new Set(refunds.map((r) => r.payment_id).filter((v): v is number => !!v)));
  type PayInfo = {
    id: number;
    method: string | null;
    membership_id: number | null;
    pass_id: number | null;
    rental_id: number | null;
    product_label: string | null;
  };
  const payById = new Map<number, PayInfo>();
  for (let i = 0; i < payIds.length; i += 500) {
    const { data } = await supabase
      .from("crm_payments")
      .select("id, method, membership_id, pass_id, rental_id, product_label")
      .eq("center_id", centerId)
      .in("id", payIds.slice(i, i + 500));
    for (const p of (data ?? []) as PayInfo[]) payById.set(Number(p.id), p);
  }

  // 대여권은 락커/운동복을 갈라야 한다 — 연결이 남아 있으면 실물에서, 없으면 상품명에서.
  const rentalIds = Array.from(
    new Set(Array.from(payById.values()).map((p) => p.rental_id).filter((v): v is number => !!v))
  );
  const rentalById = new Map<number, { item_name: string | null; memo: string | null }>();
  for (let i = 0; i < rentalIds.length; i += 500) {
    const { data } = await supabase
      .from("crm_rentals")
      .select("id, item_name, memo")
      .eq("center_id", centerId)
      .in("id", rentalIds.slice(i, i + 500));
    for (const r of (data ?? []) as { id: number; item_name: string | null; memo: string | null }[]) {
      rentalById.set(Number(r.id), { item_name: r.item_name, memo: r.memo });
    }
  }

  const categoryOf = (p: PayInfo): SalesCategory | null => {
    if (p.membership_id) return "membership";
    if (p.pass_id) return "lesson";
    if (p.rental_id) {
      const r = rentalById.get(p.rental_id);
      return rentalKindKey(r?.item_name ?? p.product_label ?? null, r?.memo ?? null) === "locker"
        ? "locker"
        : "rental";
    }
    return null;
  };

  const out: RefundSale[] = [];
  for (const r of refunds) {
    const p = r.payment_id ? payById.get(r.payment_id) : undefined;
    if (!p) continue;
    // 상품 연결이 끊긴 환불(2026-09-26 이전 방식 = 환불 시 상품을 삭제)도 뺀다.
    // 매출이 결제(crm_payments) 기준이 된 뒤(2026-12-01)로는 그 결제가 매출에 그대로 남아 있으므로
    // 환불도 함께 빼야 맞다. 종류는 상품명으로 추정.
    const category = categoryOf(p) ?? categoryFromLabel(p.product_label);
    out.push({
      amount_won: -Math.abs(r.amount_won ?? 0),
      category,
      member_id: r.member_id,
      method: p.method ?? null,
      refunded_at: r.refunded_at,
      refund_id: Number(r.id),
      payment_id: r.payment_id,
    });
  }
  return out;
}
