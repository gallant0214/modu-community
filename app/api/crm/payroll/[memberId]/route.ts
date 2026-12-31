import { NextResponse } from "next/server";
import { supabase } from "@/app/lib/supabase";
import { requireCrmContext, isCrmError } from "@/app/lib/crm-auth";
import { ctxHasPermission } from "@/app/lib/crm-permissions";
import { perSessionFee } from "@/app/lib/crm-commission";
import { listMonths } from "@/app/lib/crm-settlement";
import {
  loadPayHistory,
  payConfigFromMember,
  monthlyCommission,
  monthEndConfig,
  bonusPayoutOf,
  rateOf,
  kstYmdOf,
  type SessionFee,
  type MonthlyCommission,
  type CommissionBonus,
} from "@/app/lib/crm-pay-history";

export const dynamic = "force-dynamic";

/**
 * GET /api/crm/payroll/[memberId]?ym=YYYY-MM  또는 ?from=YYYY-MM-DD&to=YYYY-MM-DD
 *
 * 강사 지급액 계산:
 *  - 기간 내 강사 매출 (crm_passes 발급분, trainer_member_id = memberId)
 *  - 룰 매칭: 강사 override 룰 우선, 없으면 센터 기본 룰
 *  - 룰의 가격 구간(tier)에서 issue_type별 비율/정액 적용
 *
 * 접근 권한:
 *  - admin (owner/admin/manager 등) 은 모든 강사 조회 가능
 *  - trainer 는 본인(memberId === ctx.centerMemberId) 만 조회 가능
 *
 * 응답:
 *   { passes: [...], rules: [...], breakdown: { new, renewal, trial, service, total },
 *     payout: { new, renewal, trial, total, sessionCount: ... } }
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ memberId: string }> }
) {
  const ctx = await requireCrmContext(request);
  if (isCrmError(ctx)) return ctx;

  const { memberId } = await params;
  const trainerId = Number(memberId);
  if (!trainerId) return NextResponse.json({ error: "잘못된 요청" }, { status: 400 });

  const isSelf = trainerId === (ctx.centerMemberId ?? -1);
  if (!isSelf && !(await ctxHasPermission(ctx, "sales.payroll_view"))) {
    return NextResponse.json({ error: "본인 수업료만 조회할 수 있습니다" }, { status: 403 });
  }

  const url = new URL(request.url);
  const fromRaw = url.searchParams.get("from");
  const toRaw = url.searchParams.get("to");
  const ymRaw = url.searchParams.get("ym");

  const isDate = (s: string | null) => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s);
  let startDate: string;
  let nextMonth: string;
  let ym: string;

  if (isDate(fromRaw) && isDate(toRaw)) {
    startDate = fromRaw!;
    const to = new Date(`${toRaw}T00:00:00Z`);
    to.setUTCDate(to.getUTCDate() + 1);
    nextMonth = to.toISOString().slice(0, 10);
    ym = startDate.slice(0, 7);
  } else {
    ym = /^\d{4}-\d{2}$/.test(ymRaw || "")
      ? (ymRaw as string)
      : new Date().toISOString().slice(0, 7);
    const [y, m] = ym.split("-").map(Number);
    startDate = `${ym}-01`;
    nextMonth = new Date(y, m, 1).toISOString().slice(0, 10);
  }

  // 기간에 포함된 월 수 (고정급 개월수 반영 — 정산 탭과 동일 기준). 단일월=1.
  const monthsInPeriod = (() => {
    const start = new Date(`${startDate.slice(0, 7)}-01T00:00:00Z`);
    const end = new Date(`${nextMonth.slice(0, 10)}T00:00:00Z`);
    let n = 0;
    const cur = new Date(start);
    for (let g = 0; g < 240; g += 1) {
      if (cur >= end) break;
      n += 1;
      cur.setUTCMonth(cur.getUTCMonth() + 1);
    }
    return Math.max(1, n);
  })();

  const [{ data: passes }, { data: overrideRules }, { data: defaultRules }] = await Promise.all([
    supabase
      .from("crm_passes")
      .select("id, member_id, lesson_kind, group_capacity, issue_type, price_won, discount_won, total_sessions, issued_at, status, vat_included")
      .eq("center_id", ctx.centerId)
      .eq("trainer_member_id", trainerId)
      .neq("status", "deleted")
      .gte("issued_at", startDate)
      .lt("issued_at", nextMonth),
    supabase
      .from("crm_payout_rules")
      .select("mode, tier_index, min_pass_price_won, max_pass_price_won, new_member_value, renewal_value, trial_value")
      .eq("center_id", ctx.centerId)
      .eq("target_member_id", trainerId)
      .order("tier_index", { ascending: true }),
    supabase
      .from("crm_payout_rules")
      .select("mode, tier_index, min_pass_price_won, max_pass_price_won, new_member_value, renewal_value, trial_value")
      .eq("center_id", ctx.centerId)
      .is("target_member_id", null)
      .order("tier_index", { ascending: true }),
  ]);

  const rules = (overrideRules ?? []).length > 0 ? overrideRules! : defaultRules ?? [];

  // 강사 개인 수업료(정산) 설정
  const { data: trainer } = await supabase
    .from("crm_center_members")
    .select("commission_type, commission_rate, commission_tiers, base_salary, employment_type, cash_pay_enabled, cash_pay_won, commission_bonuses")
    .eq("id", trainerId)
    .eq("center_id", ctx.centerId)
    .maybeSingle();

  /* ── 환불 = '환불한 날'에 마이너스 한 줄 ─────────────────────────
     결제한 줄은 결제일에 그대로 두고, 실제로 돌려준 금액(crm_payment_refunds)을 환불일에 뺀다.
     부분 환불이면 돌려준 만큼만 빠진다. 센터 매출(fetchRefundSales)과 같은 방향.
     0원 환불(서비스 수강권 회수)은 금액이 없어 줄을 만들지 않는다. */
  const refundStartUtc = new Date(`${startDate}T00:00:00+09:00`).toISOString();
  const refundEndUtc = new Date(`${nextMonth}T00:00:00+09:00`).toISOString();
  type RefundLine = {
    refund_id: number;
    refunded_ymd: string;
    amount_won: number;
    is_partial: boolean;
    pass: { id: number; member_id: number | null; lesson_kind: string | null; group_capacity: number | null; issue_type: string | null };
  };
  const refundLines: RefundLine[] = [];
  {
    const { data: refundRows } = await supabase
      .from("crm_payment_refunds")
      .select("id, payment_id, amount_won, refunded_at, is_partial")
      .eq("center_id", ctx.centerId)
      .gt("amount_won", 0)
      .not("payment_id", "is", null)
      .gte("refunded_at", refundStartUtc)
      .lt("refunded_at", refundEndUtc)
      .order("refunded_at", { ascending: true })
      .limit(1000);
    const payIds = Array.from(new Set((refundRows ?? []).map((r) => r.payment_id).filter((v): v is number => !!v)));
    if (payIds.length > 0) {
      const { data: pays } = await supabase
        .from("crm_payments")
        .select("id, pass_id")
        .eq("center_id", ctx.centerId)
        .in("id", payIds)
        .not("pass_id", "is", null);
      const payToPass = new Map((pays ?? []).map((p) => [p.id as number, p.pass_id as number]));
      const passIds = Array.from(new Set(payToPass.values()));
      if (passIds.length > 0) {
        const { data: refundPasses } = await supabase
          .from("crm_passes")
          .select("id, member_id, lesson_kind, group_capacity, issue_type")
          .eq("center_id", ctx.centerId)
          .eq("trainer_member_id", trainerId)
          .neq("status", "deleted")
          .in("id", passIds);
        const passMap = new Map((refundPasses ?? []).map((p) => [p.id as number, p]));
        for (const r of refundRows ?? []) {
          const passId = r.payment_id ? payToPass.get(r.payment_id) : undefined;
          const pass = passId ? passMap.get(passId) : undefined;
          if (!pass) continue;
          refundLines.push({
            refund_id: r.id as number,
            refunded_ymd: kstYmdOf(r.refunded_at as string),
            amount_won: Number(r.amount_won) || 0,
            is_partial: !!r.is_partial,
            pass: pass as RefundLine["pass"],
          });
        }
      }
    }
  }

  // 매출 내역(회원명·연락처 포함) — 지급액 근거가 된 수강권 매출을 표로 보여주기 위함.
  const recMemberIds = Array.from(
    new Set(
      [
        ...(passes ?? []).map((p) => (p as { member_id?: number }).member_id),
        ...refundLines.map((l) => l.pass.member_id ?? undefined),
      ].filter((v): v is number => !!v)
    )
  );
  const { data: recMembers } = recMemberIds.length
    ? await supabase
        .from("crm_members")
        .select("id, name, phone")
        .eq("center_id", ctx.centerId)
        .in("id", recMemberIds)
    : { data: [] };
  const recMemberMap = new Map((recMembers ?? []).map((m) => [m.id, m]));
  const ISSUE_LABEL: Record<string, string> = {
    new: "신규",
    renewal: "재등록",
    trial: "체험",
    service: "서비스",
  };
  const saleRecords = (passes ?? []).map((p) => {
    const pp = p as {
      id: number;
      member_id?: number;
      lesson_kind?: string;
      group_capacity?: number | null;
      issue_type?: string;
      price_won?: number;
      issued_at?: string;
    };
    const mem = pp.member_id ? recMemberMap.get(pp.member_id) : null;
    const isGroup = (pp.group_capacity ?? 1) > 1;
    return {
      id: pp.id,
      key: `pass:${pp.id}`,
      is_refund: false,
      // 이 수강권이 환불된 건인지 (결제 줄에 '환불됨' 표시용)
      refunded: (p as { status?: string }).status === "refunded",
      issued_at: pp.issued_at ?? null,
      member_id: pp.member_id ?? null,
      member_name: mem?.name ?? "(회원 미상)",
      member_phone: mem?.phone ?? null,
      product_name: pp.lesson_kind ?? "수강권",
      amount_won: pp.price_won ?? 0,
      issue_type: pp.issue_type ?? null,
      issue_label: pp.issue_type ? ISSUE_LABEL[pp.issue_type] ?? pp.issue_type : null,
      category: isGroup ? "group" : "personal", // 그룹 수업 / 개인 레슨
    };
  });
  const refundRecords = refundLines.map((l) => {
    const mem = l.pass.member_id ? recMemberMap.get(l.pass.member_id) : null;
    return {
      id: l.pass.id,
      key: `refund:${l.refund_id}`,
      is_refund: true,
      refunded: true,
      issued_at: l.refunded_ymd, // 환불한 날
      member_id: l.pass.member_id ?? null,
      member_name: mem?.name ?? "(회원 미상)",
      member_phone: mem?.phone ?? null,
      product_name: l.pass.lesson_kind ?? "수강권",
      amount_won: -l.amount_won,
      issue_type: l.pass.issue_type ?? null,
      issue_label: l.is_partial ? "부분 환불" : "환불",
      category: (l.pass.group_capacity ?? 1) > 1 ? "group" : "personal",
    };
  });
  // 날짜 최신순 — 환불 줄이 결제 줄 사이에 날짜대로 섞이게
  const records = [...saleRecords, ...refundRecords].sort((a, b) =>
    (a.issued_at ?? "") < (b.issued_at ?? "") ? 1 : (a.issued_at ?? "") > (b.issued_at ?? "") ? -1 : 0
  );
  // 카테고리별 매출 적용 금액 (개인 레슨 / 그룹 수업) — 환불 줄은 음수라 자동으로 빠진다
  const categoryTotals: Record<string, number> = {};
  for (const r of records) {
    categoryTotals[r.category] = (categoryTotals[r.category] ?? 0) + (r.amount_won ?? 0);
  }

  type Rule = {
    mode: string;
    tier_index: number;
    min_pass_price_won: number;
    max_pass_price_won: number | null;
    new_member_value: number;
    renewal_value: number;
    trial_value: number;
  };

  const findRule = (price: number): Rule | null => {
    for (const r of rules as Rule[]) {
      const max = r.max_pass_price_won ?? Number.POSITIVE_INFINITY;
      if (price >= r.min_pass_price_won && price <= max) return r;
    }
    return null;
  };

  // breakdown = 판매(발급) 매출 실적 (매출 탭 표시용). 지급액 산정과는 별개.
  const breakdown = { new: 0, renewal: 0, trial: 0, service: 0, total: 0 };
  const payout = { new: 0, renewal: 0, trial: 0, total: 0 };

  for (const p of passes ?? []) {
    const price = p.price_won ?? 0;
    breakdown.total += price;
    if (p.issue_type === "new") breakdown.new += p.price_won ?? 0;
    else if (p.issue_type === "renewal") breakdown.renewal += p.price_won ?? 0;
    else if (p.issue_type === "trial") breakdown.trial += p.price_won ?? 0;
    else if (p.issue_type === "service") breakdown.service += p.price_won ?? 0;

    const rule = findRule(p.price_won ?? 0);
    if (!rule) continue;
    const valueFor =
      p.issue_type === "new"
        ? rule.new_member_value
        : p.issue_type === "renewal"
        ? rule.renewal_value
        : p.issue_type === "trial"
        ? rule.trial_value
        : 0;

    const amount =
      rule.mode === "rate"
        ? Math.round(((p.price_won ?? 0) * Number(valueFor)) / 100)
        : Math.round(Number(valueFor) * (p.total_sessions ?? 0)); // 정액제는 세션 수만큼

    payout.total += amount;
    if (p.issue_type === "new") payout.new += amount;
    else if (p.issue_type === "renewal") payout.renewal += amount;
    else if (p.issue_type === "trial") payout.trial += amount;
  }
  // 환불분을 판매 매출에서 뺀다 (지급액 payout 은 수업 진행 기준이라 건드리지 않는다)
  let refundTotal = 0;
  for (const l of refundLines) {
    refundTotal += l.amount_won;
    breakdown.total -= l.amount_won;
    const t = l.pass.issue_type;
    if (t === "new") breakdown.new -= l.amount_won;
    else if (t === "renewal") breakdown.renewal -= l.amount_won;
    else if (t === "trial") breakdown.trial -= l.amount_won;
    else if (t === "service") breakdown.service -= l.amount_won;
  }

  // 🚨 수업료 설정은 이력(crm_staff_pay_history) 기준 — 수업일·각 달 말일에 유효한 설정으로 계산
  const payVersions = (await loadPayHistory(ctx.centerId, [trainerId])).get(trainerId);
  const payFallback = payConfigFromMember(trainer);
  // ── 지급액 근거 = "진행(출석) 수업 소진분" ──────────────────────────
  // 판매 시점이 아니라 수업을 진행할 때마다 커미션이 쌓인다.
  //   진행 수업료(회당) = perSessionFee(pass) = 부가세제외가 ÷ 총횟수
  //   revenue(커미션 기준) = Σ(기간 내 출석 예약의 회당 수업료)
  // 기간: startDate~nextMonth (KST) → UTC 변환해 starts_at 으로 조회.
  // 진행 수업 = 출석(attended) + 노쇼(noshow). 둘 다 회차가 소진되는 '수업 진행'으로 처리.
  const startUtc = new Date(`${startDate}T00:00:00+09:00`).toISOString();
  const endUtc = new Date(`${nextMonth}T00:00:00+09:00`).toISOString();
  const { data: attendedRes } = await supabase
    .from("crm_reservations")
    .select("id, pass_id, member_id, status, starts_at")
    .eq("center_id", ctx.centerId)
    .eq("trainer_member_id", trainerId)
    .in("status", ["attended", "noshow"])
    .gte("starts_at", startUtc)
    .lt("starts_at", endUtc)
    .order("starts_at", { ascending: true });
  const attendedPassIds = Array.from(
    new Set((attendedRes ?? []).map((r) => r.pass_id).filter((v): v is number => !!v))
  );
  const attendedMemberIds = Array.from(
    new Set((attendedRes ?? []).map((r) => (r as { member_id?: number }).member_id).filter((v): v is number => !!v))
  );
  const [{ data: sessionPasses }, { data: sessionMembers }] = await Promise.all([
    attendedPassIds.length
      ? supabase
          .from("crm_passes")
          // discount_won 필수 — perSessionFee 가 (정가−할인) 기준이라 빠지면 정산 탭과 금액이 달라짐
          .select("id, price_won, discount_won, vat_included, total_sessions, lesson_kind, commission_rate")
          .eq("center_id", ctx.centerId)
          .in("id", attendedPassIds)
      : Promise.resolve({ data: [] as { id: number; price_won: number | null; discount_won: number | null; vat_included: boolean | null; total_sessions: number | null; lesson_kind: string | null; commission_rate: number | null }[] }),
    attendedMemberIds.length
      ? supabase.from("crm_members").select("id, name, phone").eq("center_id", ctx.centerId).in("id", attendedMemberIds)
      : Promise.resolve({ data: [] as { id: number; name: string; phone: string | null }[] }),
  ]);
  const sessionPassMap = new Map((sessionPasses ?? []).map((p) => [p.id, p]));
  const sessionMemberMap = new Map(
    ((sessionMembers ?? []) as { id: number; name: string; phone: string | null }[]).map((m) => [m.id, m])
  );
  // 회당 수업료(부가세 제외)까지 라인별로 수집 → 아래에서 커미션율 적용해 수업료 산출
  const rawSessionLines: {
    id: number;
    starts_at: string;
    member_id: number | null;
    member_name: string;
    member_phone: string | null;
    lesson_kind: string | null;
    status: string;
    per_session_won: number;
    /** 이 수업이 속한 수강권의 커미션 요율 override(%). null=강사 기본요율 */
    override_rate: number | null;
  }[] = [];
  let sessionRevenue = 0;
  let sessionCount = 0;
  for (const r of attendedRes ?? []) {
    const rr = r as { id: number; pass_id: number | null; member_id: number | null; status: string; starts_at: string };
    const p = rr.pass_id ? sessionPassMap.get(rr.pass_id) : null;
    if (!p) continue;
    const per = perSessionFee(p);
    sessionRevenue += per;
    sessionCount += 1;
    const mem = rr.member_id ? sessionMemberMap.get(rr.member_id) : null;
    rawSessionLines.push({
      id: rr.id,
      starts_at: rr.starts_at,
      member_id: rr.member_id,
      member_name: mem?.name ?? "—",
      member_phone: mem?.phone ?? null,
      lesson_kind: p.lesson_kind ?? null,
      status: rr.status,
      per_session_won: per,
      override_rate:
        (p as { commission_rate?: number | null }).commission_rate != null
          ? Number((p as { commission_rate?: number | null }).commission_rate)
          : null,
    });
  }

  // 커미션 % 는 진행 수업료(부가세 제외) 합 기준 — 달마다 '수업일에 유효한 설정' 요율 적용
  const revenue = sessionRevenue;
  const periodMonths = listMonths(startDate, nextMonth);
  const lastYm = periodMonths[periodMonths.length - 1];
  const sessionsByMonth = new Map<string, SessionFee[]>();
  for (const l of rawSessionLines) {
    const mym = kstYmdOf(l.starts_at).slice(0, 7);
    const list = sessionsByMonth.get(mym) ?? [];
    list.push({ at: l.starts_at, fee: l.per_session_won, overrideRate: l.override_rate });
    sessionsByMonth.set(mym, list);
  }
  const monthCalc = new Map<string, MonthlyCommission>();
  let commissionPayout = 0;
  let baseSalary = 0;
  let bonusPayout = 0;
  let cashPay = 0;
  let configChanged = false;
  const achievedBonuses: CommissionBonus[] = [];
  for (const mym of periodMonths) {
    const mc = monthlyCommission(sessionsByMonth.get(mym) ?? [], payVersions, payFallback, mym);
    monthCalc.set(mym, mc);
    if (mc.split) configChanged = true;
    // 고정급·현금 지급·성과급 조건 = 그 달 말일 기준 설정
    const endCfg = monthEndConfig(payVersions, mym, payFallback);
    commissionPayout += mc.payout;
    baseSalary += Math.max(0, Number(endCfg?.base_salary ?? 0));
    if (endCfg?.cash_pay_enabled) cashPay += Math.max(0, Number(endCfg.cash_pay_won ?? 0));
    const b = bonusPayoutOf(endCfg, mc.revenue, mc.sessions, mc.payout);
    bonusPayout += b.payout;
    achievedBonuses.push(...b.achieved);
  }
  // 화면 표시용 설정 = 조회 기간 마지막 달 말일 기준
  const displayCfg = monthEndConfig(payVersions, lastYm, payFallback);
  const commissionType = displayCfg?.commission_type ?? "fixed";
  const commissionRate = Number(displayCfg?.commission_rate ?? 0);
  const commissionTiers = displayCfg?.commission_tiers ?? [];
  const effectiveRate =
    revenue > 0 ? Math.round((commissionPayout / revenue) * 10000) / 100 : rateOf(displayCfg, 0);

  // 라인별 수업료 = 회당 수업료 × 그 수업일에 유효한 요율
  const sessionLines = rawSessionLines.map((l) => {
    // 수강권 override 요율이 있으면 그 요율, 없으면 그 수업일의 기본요율.
    const mc = monthCalc.get(kstYmdOf(l.starts_at).slice(0, 7));
    const r = l.override_rate != null ? l.override_rate : mc ? mc.rateAt(l.starts_at) : 0;
    return { ...l, rate: r, fee_won: Math.round((l.per_session_won * r) / 100) };
  });
  const sessionFeeTotal = sessionLines.reduce((s, l) => s + l.fee_won, 0);

  const bonuses = displayCfg?.commission_bonuses ?? [];
  const cashEnabled = !!displayCfg?.cash_pay_enabled;

  const totalPay = baseSalary + commissionPayout + bonusPayout + cashPay;

  // 프리랜서(사업소득)는 3.3% 원천징수 후 실지급. 단 현금 지급분은 원천징수 제외
  const employmentType = (trainer?.employment_type as string) ?? null;
  const isFreelance = employmentType === "freelance";
  const WITHHOLDING_RATE = 0.033; // 소득세 3% + 지방소득세 0.3%
  const taxableForWithholding = Math.max(0, totalPay - cashPay);
  const withholdingTax = isFreelance ? Math.round(taxableForWithholding * WITHHOLDING_RATE) : 0;
  const netPay = totalPay - withholdingTax;

  return NextResponse.json({
    ym,
    passes: passes ?? [],
    records,
    category_totals: categoryTotals,
    rules,
    breakdown,
    // 조회 기간에 환불로 빠진 금액(양수). breakdown.total 은 이미 이만큼 뺀 값
    refund_total: refundTotal,
    payout,
    sessionCount,
    has_override: (overrideRules ?? []).length > 0,
    commission: {
      type: commissionType,
      rate: commissionRate,
      tiers: commissionTiers,
      effective_rate: effectiveRate,
      base: revenue, // 부가세 제외 수업료 기준
      payout: commissionPayout,
      // 조회 기간 중 설정이 바뀌어 날짜별로 나눠 계산했는지
      config_changed_in_period: configChanged,
    },
    pay_history: payVersions ?? [],
    base_salary: baseSalary,
    // 진행 수업(출석·노쇼) 라인별 수업료 + 합계 (수업 내역 탭)
    session_lines: sessionLines,
    session_fee_total: sessionFeeTotal,
    bonuses,
    achieved_bonuses: achievedBonuses,
    bonus_payout: bonusPayout,
    cash_pay_enabled: cashEnabled,
    cash_pay: cashPay,
    total_pay: totalPay,
    employment_type: employmentType,
    is_freelance: isFreelance,
    withholding_rate: WITHHOLDING_RATE,
    withholding_tax: withholdingTax,
    net_pay: netPay,
  });
}
