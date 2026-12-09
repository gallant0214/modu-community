import "server-only";
import { supabase } from "./supabase";
import { saleCategory } from "./crm-sales";
import { PG_ORDER_SELECT, pgDetailFromOrder, type PgDetail, type PgOrderFields } from "./crm-pg-detail";
import { fetchRefundSales } from "./crm-sales-issuance";

/**
 * 기간 매출 라인아이템 — 통계 '매출 리스트'(/api/crm/stats/sales-list)와 외부 연동 API(/api/open/v1/sales) 공용.
 * 🚨 두 곳이 같은 합계를 내야 하므로 규칙은 여기 한 곳에서만 바꾼다.
 *
 * 센터 매출(center-revenue)과 동일한 소스 규칙:
 *   1) crm_sales 원장(BROJ 임포트) — 원장 커버 구간
 *   2) 원장 커버 컷오프(마지막 거래일) 이후의 CRM 결제(crm_payments, paid_at 기준, 취소 제외)
 *   → 이중집계 없이 실제 매출과 리스트 합계가 일치.
 */
export type SalesListItem = {
  date: string; // ISO (tx_at / paid time)
  member_id: number | null;
  member_name: string | null;
  product_name: string;
  category: string; // 회원권 / 수강권 / 대여권 / 락커 / 기타
  amount_won: number;
  payment_method: string | null; // 현금 / 카드 / 문화상품권 / 계좌이체·기타
  registration_type: string | null; // 신규 / 재등록
  source: "ledger" | "issuance";
  /** 판매 경로: 현장 / 회원앱 / 홈페이지 */
  sales_channel: string | null;
  /** 결제자 = 결제한 회원 (원장은 고객명) */
  payer_name: string | null;
  /** 처리 직원 — 현장 결제를 등록한 직원(원장은 판매자). 온라인 결제는 null */
  staff_name: string | null;
  /** 온라인(PG) 결제 상세 — 토스·KG이니시스. 현장 결제는 null */
  pg: PgDetail | null;
  /** crm_payments.id — 환불 건과 짝짓는 키. 원장(BROJ) 건은 null */
  payment_id?: number | null;
};

/** KST 날짜 [startYmd, endExclYmd) 의 매출 라인아이템(최신순) */
export async function loadSalesListItems(
  centerId: number,
  startYmd: string,
  endExclYmd: string,
  options: { preferProductSeller?: boolean } = {}
): Promise<SalesListItem[]> {
  type Item = SalesListItem;
  const items: Item[] = [];

  const CAT_KO: Record<string, string> = {
    membership: "회원권",
    lesson: "수강권",
    rental: "운동복",
    locker: "락커",
    goods: "기타",
  };
  // 원장 결제수단 표기 — 결제채널이 단일 수단이면 그대로 쓴다.
  // (BROJ 원장은 계좌이체 건도 cash_won/card_won 에 금액이 쪼개져 들어와 금액만으로는 구분 불가)
  const salePayMethod = (
    channel: string | null,
    cash: number,
    card: number,
    amount: number
  ): string => {
    const ch = (channel ?? "").trim();
    if (ch === "계좌이체" || ch === "카드" || ch === "현금") return ch;
    const parts: string[] = [];
    if (card > 0) parts.push("카드");
    if (cash > 0) parts.push("현금");
    const other = amount - cash - card;
    if (other > 0) parts.push("기타");
    return parts.length ? parts.join("+") : ch || "기타";
  };
  const methodKo = (pm: string | null): string =>
    pm === "cash"
      ? "현금"
      : pm === "card"
        ? "카드"
        : pm === "transfer"
          ? "계좌이체"
          : pm
            ? "기타"
            : "기타";

  // ── 1) crm_sales 원장 (커버 구간) ──
  const { hasSales, cutoffYmd } = await centerSalesInfo(centerId);
  if (hasSales) {
    type Row = {
      tx_at: string;
      amount_won: number;
      product_type: string | null;
      product_name: string | null;
      member_id: number | null;
      customer_name: string | null;
      cash_won: number;
      card_won: number;
      culture_won: number;
      payment_channel: string | null;
      registration_type: string | null;
      seller_name: string | null;
    };
    const rows = await paginateAll<Row>((f, t) =>
      supabase
        .from("crm_sales")
        .select(
          "tx_at, amount_won, product_type, product_name, member_id, customer_name, cash_won, card_won, culture_won, payment_channel, registration_type, seller_name"
        )
        .eq("center_id", centerId)
        .gte("tx_at", `${startYmd}T00:00:00+09:00`)
        .lt("tx_at", `${endExclYmd}T00:00:00+09:00`)
        .order("tx_at", { ascending: false })
        .range(f, t)
    );
    // 원장에 없는 member_id → 이름 보강
    const missingIds = Array.from(
      new Set(rows.filter((r) => r.member_id && !r.customer_name).map((r) => r.member_id as number))
    );
    const nameMap = await fetchMemberNames(centerId, missingIds);
    for (const r of rows) {
      const cat = saleCategory(r.product_type);
      const memberName = r.customer_name ?? (r.member_id ? nameMap.get(r.member_id) ?? null : null);
      items.push({
        date: r.tx_at,
        member_id: r.member_id,
        member_name: memberName,
        product_name: r.product_name ?? CAT_KO[cat] ?? "상품",
        category: CAT_KO[cat] ?? "기타",
        amount_won: r.amount_won ?? 0,
        payment_method: salePayMethod(r.payment_channel, r.cash_won ?? 0, r.card_won ?? 0, r.amount_won ?? 0),
        registration_type: (r.registration_type ?? "").trim() || null,
        source: "ledger",
        payment_id: null,
        sales_channel: "현장",
        payer_name: memberName,
        staff_name: (r.seller_name ?? "").trim() || null,
        pg: null,
      });
    }
  }

  // ── 2) 컷오프 이후 CRM 신규 결제 (paid_at 기준, BROJ 화면과 통일) ──
  // 기존 로직: 발급 상품(start_date/issued_at) 기반 → 미래 등록도 매출로 잡혀 BROJ 와 불일치
  // 변경: crm_payments 를 paid_at 기준으로 조회 (실제 결제 시점만)
  const issuanceStart =
    hasSales && cutoffYmd ? (nextYmd(cutoffYmd) > startYmd ? nextYmd(cutoffYmd) : startYmd) : startYmd;
  if (issuanceStart < endExclYmd) {
    const pays = await paginateAll<{
      id: number;
      member_id: number | null;
      amount_won: number | null;
      paid_at: string | null;
      method: string | null;
      pass_id: number | null;
      membership_id: number | null;
      rental_id: number | null;
      status: string | null;
      order_id: number | null;
      source: string | null;
      recorded_by_uid: string | null;
    }>((f, t) =>
      supabase
        .from("crm_payments")
        .select(
          "id, member_id, amount_won, paid_at, method, pass_id, membership_id, rental_id, status, order_id, source, recorded_by_uid"
        )
        .eq("center_id", centerId)
        .gte("paid_at", `${issuanceStart}T00:00:00+09:00`)
        .lt("paid_at", `${endExclYmd}T00:00:00+09:00`)
        .neq("status", "cancelled")
        .range(f, t)
    );

    // 상품 이름 lookup 준비
    const passIds = Array.from(new Set(pays.map((p) => p.pass_id).filter(Boolean))) as number[];
    const msIds = Array.from(new Set(pays.map((p) => p.membership_id).filter(Boolean))) as number[];
    const rnIds = Array.from(new Set(pays.map((p) => p.rental_id).filter(Boolean))) as number[];
    const memberIds = Array.from(new Set(pays.map((p) => p.member_id).filter(Boolean))) as number[];
    const orderIds = Array.from(new Set(pays.map((p) => p.order_id).filter(Boolean))) as number[];
    const staffUids = Array.from(new Set(pays.map((p) => p.recorded_by_uid).filter(Boolean))) as string[];

    const [passRes, msRes, rnRes, nameMap, orderRes, staffRes] = await Promise.all([
      passIds.length
        ? supabase.from("crm_passes").select("id, lesson_kind, seller_member_id").eq("center_id", centerId).in("id", passIds)
        : Promise.resolve({ data: [] as { id: number; lesson_kind: string | null; seller_member_id: number | null }[] }),
      msIds.length
        ? supabase.from("crm_memberships").select("id, plan_name, seller_member_id").eq("center_id", centerId).in("id", msIds)
        : Promise.resolve({ data: [] as { id: number; plan_name: string | null; seller_member_id: number | null }[] }),
      rnIds.length
        ? supabase.from("crm_rentals").select("id, item_name, seller_member_id").eq("center_id", centerId).in("id", rnIds)
        : Promise.resolve({ data: [] as { id: number; item_name: string | null; seller_member_id: number | null }[] }),
      fetchMemberNames(centerId, memberIds),
      // 🚨 pg_raw 는 경로별로만 읽는다(토스 응답의 결제별 secret 을 끌어오지 않게) — crm-pg-detail.ts
      orderIds.length
        ? supabase.from("crm_orders").select(PG_ORDER_SELECT).eq("center_id", centerId).in("id", orderIds)
        : Promise.resolve({ data: [] as unknown[] }),
      staffUids.length
        ? supabase
            .from("crm_center_members")
            .select("firebase_uid, display_name")
            .eq("center_id", centerId)
            .in("firebase_uid", staffUids)
        : Promise.resolve({ data: [] as { firebase_uid: string | null; display_name: string | null }[] }),
    ]);
    const pgByOrder = new Map(
      ((orderRes.data ?? []) as unknown as PgOrderFields[]).map((o) => [o.id, pgDetailFromOrder(o)])
    );
    const staffName = new Map(
      ((staffRes.data ?? []) as { firebase_uid: string | null; display_name: string | null }[])
        .filter((r) => r.firebase_uid)
        .map((r) => [r.firebase_uid as string, (r.display_name ?? "").trim() || null])
    );
    const passes = new Map((passRes.data ?? []).map(row => [row.id, row]));
    const memberships = new Map((msRes.data ?? []).map(row => [row.id, row]));
    const rentals = new Map((rnRes.data ?? []).map(row => [row.id, row]));
    const sellerNames = new Map<number, string>();
    if (options.preferProductSeller) {
      for (const result of [passRes, msRes, rnRes]) {
        if ("error" in result && result.error) throw result.error;
      }
      const products = [...passes.values(), ...memberships.values(), ...rentals.values()];
      const ids = [...new Set(products.map(row => row.seller_member_id).filter((id): id is number => id != null))];
      if (ids.length) {
        const { data, error } = await supabase.from("crm_center_members").select("id, display_name")
          .eq("center_id", centerId).in("id", ids);
        if (error) throw error;
        for (const row of data ?? []) {
          if (row.display_name?.trim()) sellerNames.set(row.id, row.display_name.trim());
        }
      }
    }

    for (const p of pays) {
      let productName = "결제";
      let category = "기타";
      if (p.pass_id) { productName = passes.get(p.pass_id)?.lesson_kind ?? "수강권"; category = "수강권"; }
      else if (p.membership_id) { productName = memberships.get(p.membership_id)?.plan_name ?? "회원권"; category = "회원권"; }
      else if (p.rental_id) { productName = rentals.get(p.rental_id)?.item_name ?? "운동복"; category = "운동복"; }
      const pg = p.order_id ? pgByOrder.get(p.order_id) ?? null : null;
      const sellerId = p.pass_id ? passes.get(p.pass_id)?.seller_member_id
        : p.membership_id ? memberships.get(p.membership_id)?.seller_member_id
        : p.rental_id ? rentals.get(p.rental_id)?.seller_member_id : null;
      const recorder = p.recorded_by_uid ? staffName.get(p.recorded_by_uid) ?? null : null;
      const memberName = p.member_id ? nameMap.get(p.member_id) ?? null : null;
      items.push({
        date: p.paid_at ?? `${issuanceStart}T00:00:00+09:00`,
        member_id: p.member_id,
        member_name: memberName,
        product_name: productName,
        category,
        amount_won: p.amount_won ?? 0,
        payment_method: methodKo(p.method),
        registration_type: null,
        source: "issuance",
        payment_id: p.id,
        sales_channel: pg ? pg.channel : p.source === "member_app" ? "회원앱" : "현장",
        payer_name: memberName,
        staff_name: !pg && p.source !== "member_app" && sellerId != null ? sellerNames.get(sellerId) ?? recorder : recorder,
        pg,
      });
    }
  }

  // 최신순 정렬
  items.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  return items;
}

/** 환불 라인아이템 — 외부 연동 API(/api/open/v1/sales)가 환불을 한 줄씩 내보낼 때 쓴다. */
export type RefundListItem = {
  /** 환불 처리 일시 (ISO) */
  refunded_at: string;
  refund_id: number;
  /** 원결제 crm_payments.id */
  payment_id: number | null;
  /** 원결제 일시 (ISO) */
  original_paid_at: string | null;
  member_id: number | null;
  member_name: string | null;
  product_name: string;
  category: string;
  /** 음수 = 돌려준 금액 */
  amount_won: number;
  payment_method: string | null;
  sales_channel: string | null;
  staff_name: string | null;
  is_partial: boolean;
  /** pg = PG 결제 취소로 환불 / center = 센터에서 직접 환불 처리 */
  refund_source: string | null;
  reason: string | null;
  pg_transaction_key: string | null;
  pg: PgDetail | null;
};

/**
 * KST [startYmd, endExclYmd) 에 **처리된** 환불을 한 줄씩.
 * 🚨 어느 환불을 매출에서 뺄지는 fetchRefundSales 가 정한다(통계·정산·대시보드와 같은 규칙).
 *    원장 커버 구간·상품 연결이 끊긴 옛 환불은 거기서 이미 빠진다 — 여기서 다시 판정하지 말 것.
 */
export async function loadRefundListItems(
  centerId: number,
  startYmd: string,
  endExclYmd: string
): Promise<RefundListItem[]> {
  const sales = await fetchRefundSales(centerId, startYmd, endExclYmd);
  if (sales.length === 0) return [];

  const CAT_KO: Record<string, string> = {
    membership: "회원권",
    lesson: "수강권",
    rental: "운동복",
    locker: "락커",
  };
  const METHOD_KO: Record<string, string> = { cash: "현금", card: "카드", transfer: "계좌이체" };

  const refundIds = sales.map((r) => r.refund_id);
  const payIds = Array.from(new Set(sales.map((r) => r.payment_id).filter((v): v is number => !!v)));

  type RefundRow = {
    id: number;
    is_partial: boolean;
    reason: string | null;
    source: string | null;
    actor_uid: string | null;
    pg_transaction_key: string | null;
    order_id: number | null;
  };
  type PayRow = {
    id: number;
    paid_at: string | null;
    order_id: number | null;
    source: string | null;
    pass_id: number | null;
    membership_id: number | null;
    rental_id: number | null;
    product_label: string | null;
  };
  const refundById = new Map<number, RefundRow>();
  const payById = new Map<number, PayRow>();
  for (let i = 0; i < refundIds.length; i += 500) {
    const { data } = await supabase
      .from("crm_payment_refunds")
      .select("id, is_partial, reason, source, actor_uid, pg_transaction_key, order_id")
      .eq("center_id", centerId)
      .in("id", refundIds.slice(i, i + 500));
    for (const r of (data ?? []) as RefundRow[]) refundById.set(Number(r.id), r);
  }
  for (let i = 0; i < payIds.length; i += 500) {
    const { data } = await supabase
      .from("crm_payments")
      .select("id, paid_at, order_id, source, pass_id, membership_id, rental_id, product_label")
      .eq("center_id", centerId)
      .in("id", payIds.slice(i, i + 500));
    for (const p of (data ?? []) as PayRow[]) payById.set(Number(p.id), p);
  }

  const pays = Array.from(payById.values());
  const passIds = Array.from(new Set(pays.map((p) => p.pass_id).filter(Boolean))) as number[];
  const msIds = Array.from(new Set(pays.map((p) => p.membership_id).filter(Boolean))) as number[];
  const rnIds = Array.from(new Set(pays.map((p) => p.rental_id).filter(Boolean))) as number[];
  // 주문번호: 환불행에 order_id 가 있으면 그걸, 없으면 원결제의 order_id
  const orderIds = Array.from(
    new Set(
      sales
        .map((r) => refundById.get(r.refund_id)?.order_id ?? (r.payment_id ? payById.get(r.payment_id)?.order_id : null))
        .filter((v): v is number => !!v)
    )
  );
  const actorUids = Array.from(
    new Set(Array.from(refundById.values()).map((r) => r.actor_uid).filter((v): v is string => !!v))
  );
  const memberIds = Array.from(new Set(sales.map((r) => r.member_id).filter((v): v is number => !!v)));

  const [passRes, msRes, rnRes, orderRes, staffRes, nameMap] = await Promise.all([
    passIds.length
      ? supabase.from("crm_passes").select("id, lesson_kind").in("id", passIds)
      : Promise.resolve({ data: [] as { id: number; lesson_kind: string | null }[] }),
    msIds.length
      ? supabase.from("crm_memberships").select("id, plan_name").in("id", msIds)
      : Promise.resolve({ data: [] as { id: number; plan_name: string | null }[] }),
    rnIds.length
      ? supabase.from("crm_rentals").select("id, item_name").in("id", rnIds)
      : Promise.resolve({ data: [] as { id: number; item_name: string | null }[] }),
    // 🚨 pg_raw 는 경로별로만 읽는다(토스 결제별 secret 차단) — crm-pg-detail.ts
    orderIds.length
      ? supabase.from("crm_orders").select(PG_ORDER_SELECT).eq("center_id", centerId).in("id", orderIds)
      : Promise.resolve({ data: [] as unknown[] }),
    actorUids.length
      ? supabase
          .from("crm_center_members")
          .select("firebase_uid, display_name")
          .eq("center_id", centerId)
          .in("firebase_uid", actorUids)
      : Promise.resolve({ data: [] as { firebase_uid: string | null; display_name: string | null }[] }),
    fetchMemberNames(centerId, memberIds),
  ]);
  const passName = new Map((passRes.data ?? []).map((p) => [p.id, p.lesson_kind ?? "수강권"]));
  const msName = new Map((msRes.data ?? []).map((m) => [m.id, m.plan_name ?? "회원권"]));
  const rnName = new Map((rnRes.data ?? []).map((r) => [r.id, r.item_name ?? "운동복"]));
  const pgByOrder = new Map(
    ((orderRes.data ?? []) as unknown as PgOrderFields[]).map((o) => [o.id, pgDetailFromOrder(o)])
  );
  const staffName = new Map(
    ((staffRes.data ?? []) as { firebase_uid: string | null; display_name: string | null }[])
      .filter((r) => r.firebase_uid)
      .map((r) => [r.firebase_uid as string, (r.display_name ?? "").trim() || null])
  );

  const out: RefundListItem[] = sales.map((r) => {
    const ref = refundById.get(r.refund_id);
    const pay = r.payment_id ? payById.get(r.payment_id) : undefined;
    const orderId = ref?.order_id ?? pay?.order_id ?? null;
    const pg = orderId ? pgByOrder.get(orderId) ?? null : null;
    let productName = pay?.product_label ?? CAT_KO[r.category] ?? "상품";
    if (pay?.pass_id) productName = passName.get(pay.pass_id) ?? productName;
    else if (pay?.membership_id) productName = msName.get(pay.membership_id) ?? productName;
    else if (pay?.rental_id) productName = rnName.get(pay.rental_id) ?? productName;
    return {
      refunded_at: r.refunded_at,
      refund_id: r.refund_id,
      payment_id: r.payment_id,
      original_paid_at: pay?.paid_at ?? null,
      member_id: r.member_id,
      member_name: r.member_id ? nameMap.get(r.member_id) ?? null : null,
      product_name: productName,
      category: CAT_KO[r.category] ?? "기타",
      amount_won: r.amount_won, // fetchRefundSales 가 이미 음수로 준다
      payment_method: r.method ? METHOD_KO[r.method] ?? "기타" : null,
      sales_channel: pg ? pg.channel : pay?.source === "member_app" ? "회원앱" : "현장",
      staff_name: ref?.actor_uid ? staffName.get(ref.actor_uid) ?? null : null,
      is_partial: !!ref?.is_partial,
      refund_source: ref?.source ?? null,
      reason: (ref?.reason ?? "").trim() || null,
      pg_transaction_key: ref?.pg_transaction_key ?? null,
      pg,
    };
  });
  out.sort((a, b) => (a.refunded_at < b.refunded_at ? 1 : a.refunded_at > b.refunded_at ? -1 : 0));
  return out;
}

/** 결제 id → 지금까지 환불된 누적 금액(양수). 결제행에 '이 결제는 환불됐다'를 붙이기 위함 */
export async function loadRefundedTotals(centerId: number, paymentIds: number[]): Promise<Map<number, number>> {
  const map = new Map<number, number>();
  const ids = Array.from(new Set(paymentIds.filter(Boolean)));
  for (let i = 0; i < ids.length; i += 500) {
    const { data } = await supabase
      .from("crm_payment_refunds")
      .select("payment_id, amount_won")
      .eq("center_id", centerId)
      .in("payment_id", ids.slice(i, i + 500));
    for (const r of (data ?? []) as { payment_id: number; amount_won: number | null }[]) {
      map.set(Number(r.payment_id), (map.get(Number(r.payment_id)) ?? 0) + Math.abs(r.amount_won ?? 0));
    }
  }
  return map;
}

async function fetchMemberNames(
  centerId: number,
  ids: number[]
): Promise<Map<number, string>> {
  const map = new Map<number, string>();
  if (!ids.length) return map;
  const chunk = 500;
  for (let i = 0; i < ids.length; i += chunk) {
    const slice = ids.slice(i, i + chunk);
    const { data } = await supabase
      .from("crm_members")
      .select("id, name")
      .eq("center_id", centerId)
      .in("id", slice);
    for (const m of (data ?? []) as { id: number; name: string }[]) map.set(m.id, m.name);
  }
  return map;
}

async function centerSalesInfo(
  centerId: number
): Promise<{ hasSales: boolean; cutoffYmd: string | null }> {
  const { data } = await supabase
    .from("crm_sales")
    .select("tx_at")
    .eq("center_id", centerId)
    .order("tx_at", { ascending: false })
    .limit(1);
  const maxTx = (data?.[0] as { tx_at?: string } | undefined)?.tx_at;
  if (!maxTx) return { hasSales: false, cutoffYmd: null };
  const cutoffYmd = new Date(new Date(maxTx).getTime() + 9 * 3600 * 1000)
    .toISOString()
    .slice(0, 10);
  return { hasSales: true, cutoffYmd };
}

function nextYmd(ymd: string): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

async function paginateAll<T>(
  build: (from: number, to: number) => { then: (fn: (r: unknown) => void) => unknown },
  chunk = 1000
): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += chunk) {
    const to = from + chunk - 1;
    const res = (await build(from, to)) as { data: T[] | null; error: unknown };
    if (res.error) throw res.error;
    const rows = res.data ?? [];
    out.push(...rows);
    if (rows.length < chunk) break;
  }
  return out;
}
