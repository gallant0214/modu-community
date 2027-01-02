"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useAuth } from "@/app/components/auth-provider";
import { CrmDonutChart } from "../_components/crm-donut-chart";
import { PAYMENT_METHOD_LABEL, formatWon } from "../_components/crm-labels";
import { TrainerDashboard } from "./_trainer-dashboard";
import { SimpleDashboard } from "./_simple-dashboard";
import { CustomerStatusView } from "./_components/customer-status-view";
import { MemberConversionCard } from "./_components/member-conversion-card";
import { WeeklyAttendanceChart } from "./_components/weekly-attendance-chart";
import { JoinLinkModal } from "./_components/join-link-modal";
import { MonthlyStackedBars } from "./_components/monthly-stacked-bars";

interface TrendPoint {
  ym: string;
  revenue: number;
  membershipRevenue: number;
  revenuePrev?: number;
  membershipRevenuePrev?: number;
}

interface MonthlyResp {
  ym: string;
  summary: {
    newMembers: number;
    memberCount: number;
    totalRevenue: number;
    totalPassCount: number;
  };
  paymentBreakdown: Record<string, number>;
  trainers: {
    trainerMemberId: number;
    name: string;
    role: string;
    passes: { new: number; renewal: number; trial: number; service: number; total: number; revenue: number };
    reservations: { attended: number; cancelled: number; noshow: number; booked: number };
  }[];
}

interface GenderCount {
  count: number;
  male: number;
  female: number;
}

interface SummaryResp {
  period: "day" | "week" | "month" | "month_select" | "range";
  range: { from: string; to: string };
  members: {
    /** 지난 기간을 볼 때만 — 전체·유효·만기·홀딩 회원 수가 이 날짜(YYYY-MM-DD) 기준 */
    as_of?: string | null;
    total: GenderCount;
    active: GenderCount;
    expired: GenderCount;
    newly: GenderCount;
    reregistered: GenderCount;
    /** 현재 홀딩(일시정지) 중인 회원 — 배포 전 캐시 응답 대비 optional */
    holding?: GenderCount;
  };
  attendance: {
    attended: GenderCount;
    working: GenderCount;
    inactive15d?: GenderCount;
    weekly?: { label: string; count: number }[];
    weeklyAvg?: { label: string; count: number }[];
    weekStart?: string;
  };
  revenue: {
    membership: number;
    lesson: number;
    lessonByGender?: {
      male: number;
      female: number;
    };
    locker: number;
    goods: number;
    rental: number;
    total: number;
  };
  active_by_type: {
    new: number;
    renewal: number;
    unknown: number;
  };
  active_by_product?: {
    lesson: number;
    membership: number;
    pass_valid?: number;
    membership_valid?: number;
  };
  action?: {
    expiring7d: number;
    expiring30d: number;
    expiredLockers?: number;
    outstanding: {
      members: number;
      total: number;
      lesson: number;
      membership: number;
    };
  };
  classes: {
    group: { count: number; applicants: number; pending?: number };
    personal: { count: number; applicants: number; pending?: number };
    ot: { count: number; applicants: number; pending?: number };
  };
}

interface BootstrapResp {
  role: "owner" | "admin" | "manager" | "trainer";
  /** 직급(등급) 라벨 — 아르바이트·FC 등 비교육 직급 판별용 */
  gradeLabel?: string | null;
  centerKind?: "solo" | "center";
  displayName: string | null;
  centerName: string;
  permissions: Record<string, boolean>;
}

/** 수업을 하지 않는 직급(수업·수업료 지표를 숨기고 간단 대시보드) */
const NON_TEACHING_GRADES = ["아르바이트", "FC"];

/** 센터 대시보드(센터 전체 집계)를 보는가 = 직급권한 '통계 화면 보기'. 개인 CRM 은 항상 개인 대시보드.
 *  🚨 예전엔 역할(trainer)로 정해서, 강사 등급에 통계 권한을 켜줘도 센터 대시보드를 볼 수 없었다. */
function seesCenterDashboard(me: BootstrapResp | null): boolean {
  return !!me && me.centerKind !== "solo" && me.permissions?.["stats.view"] === true;
}

const DONUT_COLORS = ["#6B7B3A", "#B47B2A", "#A8B87A", "#E8C088", "#8C8270"];

const ROLE_LABEL: Record<string, string> = {
  owner: "대표자",
  admin: "관리자",
  manager: "팀장",
  trainer: "강사",
};

type Period = "day" | "week" | "month" | "month_select" | "range";

/** YYYY-MM → 해당 월 말일(YYYY-MM-DD, KST). */
function lastDayOfMonth(ym: string): string {
  const [y, m] = ym.split("-").map(Number);
  const d = new Date(Date.UTC(y, m, 0)); // m월의 0일 = 전월 말일 → (m, 0)=당월 말일
  return d.toISOString().slice(0, 10);
}
/** 오늘(KST) YYYY-MM-DD. */
function kstTodayYmd(): string {
  return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

export default function CrmDashboardPage() {
  const { getIdToken } = useAuth();
  const [trend, setTrend] = useState<TrendPoint[]>([]);
  const [monthly, setMonthly] = useState<MonthlyResp | null>(null);
  const [summary, setSummary] = useState<SummaryResp | null>(null);
  const [me, setMe] = useState<BootstrapResp | null>(null);
  const [period, setPeriod] = useState<Period>("month");
  // 월선택: 조회할 YYYY-MM (기본=이번 달). 기간선택: 시작/종료 YYYY-MM-DD.
  const [selMonth, setSelMonth] = useState<string>(() => kstTodayYmd().slice(0, 7));
  const [rangeFrom, setRangeFrom] = useState<string>(() => kstTodayYmd().slice(0, 8) + "01");
  const [rangeTo, setRangeTo] = useState<string>(() => kstTodayYmd());
  const [joinModal, setJoinModal] = useState<"qr" | "link" | null>(null);
  const [view, setView] = useState<"overview" | "customers" | "finance">("overview");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  // 계약서 미작성 유효회원
  const [noContract, setNoContract] = useState<{ id: number; name: string; phone: string | null }[] | null>(null);
  const [ncOpen, setNcOpen] = useState(false);

  const load = useCallback(async () => {
    setError("");
    try {
      const token = await getIdToken();
      if (!token) throw new Error("로그인 정보를 확인할 수 없습니다");
      const auth = { authorization: `Bearer ${token}` };
      // 먼저 컨텍스트 확인 → 트레이너 모드면 센터 집계 API 는 호출하지 않음(트레이너 대시보드가 자체 조회).
      const d = await fetch("/api/crm/bootstrap", { headers: auth, cache: "no-store" });
      const meData: BootstrapResp | null = d.ok ? await d.json() : null;
      setMe(meData);
      // 센터 대시보드 대상이 아니면(개인 CRM·통계 권한 없음) 센터 집계 API 를 호출하지 않는다
      if (!seesCenterDashboard(meData)) return;

      // 월선택·기간선택은 명시 구간(from/to)을 함께 전달.
      let summaryUrl = `/api/crm/dashboard/summary?period=${period}`;
      if (period === "month_select") {
        summaryUrl += `&from=${selMonth}-01&to=${lastDayOfMonth(selMonth)}`;
      } else if (period === "range" && rangeFrom && rangeTo && rangeFrom <= rangeTo) {
        summaryUrl += `&from=${rangeFrom}&to=${rangeTo}`;
      }
      // 결제 방법·강사 랭킹도 월선택·기간선택을 따라간다. 그 외(일간·주간·월간)는 이번 달.
      // 🚨 이번 달은 KST 로 명시 — 서버 기본값은 UTC 라 매달 1일 오전 9시 전엔 지난달이 나온다.
      let monthlyUrl = `/api/crm/stats/monthly?ym=${kstTodayYmd().slice(0, 7)}`;
      if (period === "month_select") {
        monthlyUrl = `/api/crm/stats/monthly?from=${selMonth}-01&to=${lastDayOfMonth(selMonth)}`;
      } else if (period === "range" && rangeFrom && rangeTo && rangeFrom <= rangeTo) {
        monthlyUrl = `/api/crm/stats/monthly?from=${rangeFrom}&to=${rangeTo}`;
      }
      const [a, b, c] = await Promise.all([
        fetch("/api/crm/stats/trend", { headers: auth }),
        fetch(monthlyUrl, { headers: auth }),
        fetch(summaryUrl, { headers: auth, cache: "no-store" }),
      ]);
      if (!a.ok || !b.ok || !c.ok) {
        const err = !a.ok ? await a.json() : !b.ok ? await b.json() : await c.json();
        throw new Error(err?.error || "조회 실패");
      }
      setTrend(((await a.json()).months ?? []) as TrendPoint[]);
      setMonthly(await b.json());
      setSummary(await c.json());
    } catch (e) {
      setError(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setLoading(false);
    }
  }, [getIdToken, period, selMonth, rangeFrom, rangeTo]);

  useEffect(() => {
    load();
  }, [load]);

  // 계약서 미작성 유효회원 — 직급권한 '대시보드 센터 고객현황…' 이 있을 때만, 한 번만 조회
  useEffect(() => {
    if (!seesCenterDashboard(me) || me?.permissions?.["dashboard.center_stats"] !== true) return;
    (async () => {
      const token = await getIdToken();
      if (!token) return;
      const res = await fetch("/api/crm/dashboard/no-contract-members", {
        headers: { authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      if (res.ok) setNoContract((await res.json()).members ?? []);
    })();
  }, [me, getIdToken]);

  // 센터 대시보드 대상이 아니면:
  //   비교육 직급(아르바이트·FC) → 수업 지표 없는 간단 대시보드 / 그 외 → 본인 수업 위주 대시보드
  if (me && !seesCenterDashboard(me)) {
    if (me.centerKind !== "solo" && me.gradeLabel && NON_TEACHING_GRADES.includes(me.gradeLabel)) {
      return <SimpleDashboard centerName={me.centerName} displayName={me.displayName} />;
    }
    return <TrainerDashboard centerName={me.centerName} displayName={me.displayName} />;
  }
  // bootstrap 로딩 중 (센터/트레이너 판정 전) — 잠깐 로딩만 표시해 센터 대시보드 깜빡임 방지.
  if (loading && !me) {
    return (
      <div className="px-5 md:px-8 pt-2 pb-6 max-w-6xl mx-auto py-16 text-center text-[13px] text-[#8C8270]">
        불러오는 중…
      </div>
    );
  }

  // 재무 지표(매출/결제/랭킹) 가시성 — dashboard.finance 권한 기반 (owner 는 서버측에서 항상 true)
  const canFinance = me?.permissions?.["dashboard.finance"] ?? false;
  // '대시보드 회원·출석·수업 지표 보기'(dashboard.members) — 예전엔 쓰이지 않던 권한.
  // 기본값이 전 직급 허용이라 끄지 않는 한 지금과 동일하게 보인다.
  const canMemberStats = me?.permissions?.["dashboard.members"] !== false;
  // 고객 현황 탭 = 직급권한 '대시보드 센터 고객현황·주간 출석·계약서 미작성 회원 보기'
  const canCustomers = me?.permissions?.["dashboard.center_stats"] === true;

  const todayLabel = (() => {
    const d = new Date();
    const k = new Date(d.getTime() + 9 * 3600 * 1000);
    return `${k.getUTCFullYear()}년 ${String(k.getUTCMonth() + 1).padStart(2, "0")}월 ${String(k.getUTCDate()).padStart(2, "0")}일`;
  })();
  const rangeLabel = summary
    ? summary.range.from === summary.range.to
      ? summary.range.to
      : `${summary.range.from} ~ ${summary.range.to}`
    : "";
  const registrationTotal = summary
    ? summary.members.newly.count + summary.members.reregistered.count
    : 0;
  const periodLabel =
    period === "day"
      ? "일간"
      : period === "week"
        ? "주간"
        : period === "month_select"
          ? `${selMonth.replace("-", "년 ")}월`
          : period === "range"
            ? "기간"
            : "월간";

  // 결제 방법·강사 랭킹·출석 순위가 보여주는 기간 — 월선택·기간선택이면 그 기간, 아니면 이번 달
  const detailRange =
    period === "month_select"
      ? { from: `${selMonth}-01`, to: lastDayOfMonth(selMonth) }
      : period === "range" && rangeFrom && rangeTo && rangeFrom <= rangeTo
        ? { from: rangeFrom, to: rangeTo }
        : null;
  const detailLabel = detailRange ? (period === "month_select" ? periodLabel : "선택 기간") : "이번달";

  // 매출 추이 그래프 — 막대 = 최근 12개월(롤링), 선 = 1년 전 같은 달.
  // trend 는 최근 12개월 배열이고 각 항목에 1년 전 같은 달 값(revenuePrev)이 들어 있다.
  const revMonths = trend.map((t) => t.ym);
  const revRange =
    revMonths.length > 0
      ? `최근 12개월(${revMonths[0]} ~ ${revMonths[revMonths.length - 1]})`
      : "최근 12개월";
  const ptCur = trend.map((t) => t.revenue);
  const ptPrev = trend.map((t) => t.revenuePrev ?? 0);
  const msCur = trend.map((t) => t.membershipRevenue ?? 0);
  const msPrev = trend.map((t) => t.membershipRevenuePrev ?? 0);
  /** 금액 축·라벨용 짧은 표기 (1,234만 / 1.2억) */
  const wonShort = (v: number) =>
    v >= 100000000
      ? `${(v / 100000000).toFixed(1)}억`
      : v >= 10000
        ? `${Math.round(v / 10000).toLocaleString()}만`
        : `${Math.round(v).toLocaleString()}`;

  return (
    <div className="px-5 md:px-8 pt-2 pb-6 md:pt-3 md:pb-8 max-w-6xl mx-auto">
      <header className="mb-5 rounded-2xl border border-[#E4D9C6] dark:border-zinc-800 bg-white/80 dark:bg-zinc-900 px-4 py-4 md:px-5 md:py-5 shadow-sm">
        <div className="flex flex-col md:flex-row md:items-start md:justify-between gap-4">
          <div>
            <p className="text-[12px] font-semibold text-[#7F6F55] dark:text-zinc-500">
              {me?.centerName ?? "CRM"}
            </p>
            <h1 className="mt-1 text-[24px] md:text-[28px] leading-tight font-bold text-[#241F18] dark:text-zinc-100">
              대시보드
            </h1>
            <p className="mt-1.5 text-[13px] text-[#6B5D47] dark:text-zinc-400">
              {me?.displayName ? (
                <>
                  <strong className="text-[#2A251D] dark:text-zinc-100">{me.displayName}</strong>{" "}
                  <span className="text-[#8C8270]">· {ROLE_LABEL[me.role] ?? me.role}</span>
                </>
              ) : (
                "센터 운영 현황"
              )}
              <span className="ml-2 text-[#A89B80]">· {todayLabel}</span>
            </p>
          </div>

          <div className="flex flex-col items-start md:items-end gap-2">
            <div className="inline-flex flex-wrap self-start rounded-lg border border-[#D9CDB8] dark:border-zinc-700 bg-[#F8F4EC] dark:bg-zinc-950 p-1 gap-0.5">
              {(["day", "week", "month", "month_select", "range"] as const).map((p) => (
                <button
                  key={p}
                  onClick={() => setPeriod(p)}
                  className={`px-3 py-1.5 rounded-md text-[12.5px] font-semibold transition-colors
                    ${period === p
                      ? "bg-[#2F3A2B] text-white dark:bg-[#A8B87A] dark:text-zinc-950"
                      : "text-[#6B5D47] dark:text-zinc-400 hover:bg-white/80 dark:hover:bg-zinc-800"
                    }`}
                >
                  {p === "day"
                    ? "일간"
                    : p === "week"
                      ? "주간"
                      : p === "month"
                        ? "월간"
                        : p === "month_select"
                          ? "월선택"
                          : "기간선택"}
                </button>
              ))}
            </div>
            {period === "month_select" && (
              <input
                type="month"
                value={selMonth}
                max={kstTodayYmd().slice(0, 7)}
                onChange={(e) => e.target.value && setSelMonth(e.target.value)}
                className="self-start rounded-lg border border-[#D9CDB8] dark:border-zinc-700 bg-white dark:bg-zinc-900 px-3 py-1.5 text-[12.5px] text-[#2A251D] dark:text-zinc-100"
              />
            )}
            {period === "range" && (
              <div className="flex items-center gap-1.5 self-start flex-wrap">
                <input
                  type="date"
                  value={rangeFrom}
                  max={rangeTo || kstTodayYmd()}
                  onChange={(e) => e.target.value && setRangeFrom(e.target.value)}
                  className="rounded-lg border border-[#D9CDB8] dark:border-zinc-700 bg-white dark:bg-zinc-900 px-2.5 py-1.5 text-[12.5px] text-[#2A251D] dark:text-zinc-100"
                />
                <span className="text-[#8C8270] text-[12.5px]">~</span>
                <input
                  type="date"
                  value={rangeTo}
                  min={rangeFrom}
                  max={kstTodayYmd()}
                  onChange={(e) => e.target.value && setRangeTo(e.target.value)}
                  className="rounded-lg border border-[#D9CDB8] dark:border-zinc-700 bg-white dark:bg-zinc-900 px-2.5 py-1.5 text-[12.5px] text-[#2A251D] dark:text-zinc-100"
                />
              </div>
            )}
            {/* 센터 연결 QR 생성 (결제링크 버튼은 2026-12-01 요청으로 대시보드에서 뺌 — 컴포넌트는 pay-link-button.tsx 에 남김) */}
            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                onClick={() => setJoinModal("qr")}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#6B7B3A] bg-[#6B7B3A] text-white text-[12px] font-semibold hover:bg-[#5a6932]"
              >
                <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M4 4h6v6H4V4zm10 0h6v6h-6V4zM4 14h6v6H4v-6zm10 3h3m-3 3h6m0-6v.01M17 14h3" />
                </svg>
                센터 연결 QR 생성
              </button>
            </div>
          </div>
        </div>
        {joinModal && <JoinLinkModal mode={joinModal} onClose={() => setJoinModal(null)} />}

        {summary && (
          <section className="mt-5 grid grid-cols-2 lg:grid-cols-3 gap-2">
            <DashboardHeroMetric
              label="유효 회원"
              value={`${summary.members.active.count.toLocaleString()}명`}
              hint={`${summary.members.as_of ? `${summary.members.as_of} 기준 · ` : ""}전체 ${summary.members.total.count.toLocaleString()}명`}
              tone="green"
            />
            <DashboardHeroMetric
              label={canFinance ? `${periodLabel} 매출` : `${periodLabel} 수업`}
              value={
                canFinance
                  ? `${formatWon(summary.revenue.total)}원`
                  : `${summary.classes.personal.count + summary.classes.group.count + summary.classes.ot.count}건`
              }
              hint={canFinance ? rangeLabel : `신청자 ${summary.classes.personal.applicants + summary.classes.group.applicants + summary.classes.ot.applicants}명`}
              tone="gold"
            />
            <DashboardHeroMetric
              label="신규/재등록"
              value={`${registrationTotal.toLocaleString()}건`}
              hint={`신규 ${summary.members.newly.count.toLocaleString()} · 재등록 ${summary.members.reregistered.count.toLocaleString()}`}
              tone="default"
            />
          </section>
        )}
      </header>

      {/* 상단 탭: 대시보드 / 고객현황 / 재무현황 (전체 집계라 trainer 제외) */}
      <div className="mb-4 flex gap-1 border-b border-[#E8E0D0] dark:border-zinc-800">
        <DashTab active={view === "overview"} onClick={() => setView("overview")}>
          대시보드
        </DashTab>
        {canCustomers && (
          <DashTab active={view === "customers"} onClick={() => setView("customers")}>
            고객현황
          </DashTab>
        )}
        {canFinance && (
          <DashTab active={view === "finance"} onClick={() => setView("finance")}>
            재무현황
          </DashTab>
        )}
      </div>

      {view === "customers" && canCustomers ? (
        <CustomerStatusView />
      ) : (
      <>
      {error && (
        <div className="mb-4 px-3 py-2 rounded-lg bg-red-50 dark:bg-red-950/40 text-[13px] text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      {loading ? (
        <div className="text-[13px] text-[#8C8270] py-8 text-center">불러오는 중…</div>
      ) : (
        <div className="space-y-4">
          {/* 운영 알림 */}
          {summary && view === "overview" && (
            <>
              <SectionHeader title="운영 알림" subtitle="재등록·수금 우선 확인 대상" />
              <section className={`grid grid-cols-2 gap-2 ${canFinance ? "lg:grid-cols-5" : "lg:grid-cols-3"}`}>
                <Link href="/crm/members?status=valid&expire=7d">
                  <ActionInsightCard
                    label="7일 이내 만료"
                    value={`${(summary.action?.expiring7d ?? 0).toLocaleString()}명`}
                    hint="재등록 안내 대상"
                    tone="warn"
                  />
                </Link>
                <Link href="/crm/members?status=valid&expire=30d">
                  <ActionInsightCard
                    label="30일 이내 만료"
                    value={`${(summary.action?.expiring30d ?? 0).toLocaleString()}명`}
                    hint="이번달 케어 대상"
                    tone="gold"
                  />
                </Link>
                <Link href="/crm/lockers">
                  <ActionInsightCard
                    label="만료된 락커"
                    value={`${(summary.action?.expiredLockers ?? 0).toLocaleString()}개`}
                    hint="회수·재배정 대상"
                    tone="warn"
                  />
                </Link>
                {/* 계약서 미작성 유효회원 — 클릭 시 명단 모달 */}
                <button type="button" onClick={() => setNcOpen(true)} className="w-full text-left">
                  <ActionInsightCard
                    label="계약서 미작성"
                    value={noContract == null ? "…" : `${noContract.length.toLocaleString()}명`}
                    hint="유효회원 · 눌러서 명단 보기"
                    tone="gold"
                  />
                </button>
                {canFinance && (
                  <>
                    <Link href="/crm/members?payment=outstanding">
                      <ActionInsightCard
                        label="미수 회원"
                        value={`${(summary.action?.outstanding.members ?? 0).toLocaleString()}명`}
                        hint={`레슨 ${formatWon(summary.action?.outstanding.lesson ?? 0)} · 이용권 ${formatWon(summary.action?.outstanding.membership ?? 0)}`}
                        tone="red"
                      />
                    </Link>
                    <Link href="/crm/members?payment=outstanding">
                      <ActionInsightCard
                        label="미수금"
                        value={`${formatWon(summary.action?.outstanding.total ?? 0)}원`}
                        hint="부분결제·미납 합계"
                        tone="red"
                      />
                    </Link>
                  </>
                )}
              </section>
            </>
          )}

          {/* 회원 통계 — dashboard.members 권한 */}
          {summary && canMemberStats && view === "overview" && (
            <SectionHeader
              title="회원 통계"
              subtitle={`${summary.range.from === summary.range.to ? summary.range.to : `${summary.range.from} ~ ${summary.range.to}`} · 총 ${summary.members.total.count.toLocaleString()}명${summary.members.as_of ? ` · 유효·홀딩·만기 회원은 ${summary.members.as_of} 기준` : ""}`}
            />
          )}
          {summary && view === "overview" && (
            <>
              <section className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-3">
                <GenderStatCard
                  label="유효 회원"
                  data={summary.members.active}
                  accent
                  hint="회원권이나 PT 수강권 중 하나라도 이용 중인 회원 수예요. 둘 다 있는 회원은 1명으로 세고, PT 횟수를 다 쓴 수강권은 빼요. 그래서 PT만 다니는 회원만큼 아래 '회원권 유효회원'보다 많을 수 있어요."
                />
                <GenderStatCard
                  label="홀딩 회원"
                  data={summary.members.holding ?? { count: 0, male: 0, female: 0 }}
                  tone="hold"
                  ratioNote={(() => {
                    const h = summary.members.holding?.count ?? 0;
                    const a = summary.members.active.count;
                    if (!h) return "홀딩 없음";
                    return a > 0 ? `유효 중 ${Math.round((h / a) * 100)}%` : undefined;
                  })()}
                />
                <GenderStatCard label="만기 회원" data={summary.members.expired} tone="warn" />
                <GenderStatCard
                  label="신규 가입"
                  data={summary.members.newly}
                  ratioNote={(() => {
                    const t = summary.members.newly.count + summary.members.reregistered.count;
                    if (!t) return "이 기간 등록 없음";
                    return `등록 중 ${Math.round((summary.members.newly.count / t) * 100)}%`;
                  })()}
                />
                <GenderStatCard
                  label="재등록"
                  data={summary.members.reregistered}
                  ratioNote={(() => {
                    const t = summary.members.newly.count + summary.members.reregistered.count;
                    if (!t) return "이 기간 등록 없음";
                    return `등록 중 ${Math.round((summary.members.reregistered.count / t) * 100)}%`;
                  })()}
                />
              </section>

              {/* 유효회원 상품별 구분 (회원권 / 수강권 — 둘 다 보유하면 양쪽 카운트) */}
              {summary.active_by_product && (
                <section className="grid grid-cols-2 gap-3">
                  <div className="rounded-xl border border-[#E8E0D0] dark:border-zinc-800 bg-[#FEFCF7] dark:bg-zinc-900 px-4 py-3">
                    <div className="text-[12px] text-[#8C8270] dark:text-zinc-500">회원권 유효회원</div>
                    <div className="mt-0.5 text-[20px] font-extrabold text-[#3A342A] dark:text-zinc-100 tabular-nums">
                      {(summary.active_by_product.membership_valid ?? 0).toLocaleString()}
                      <span className="ml-0.5 text-[13px] font-semibold text-[#A89B80]">명</span>
                    </div>
                  </div>
                  <div className="rounded-xl border border-[#E8E0D0] dark:border-zinc-800 bg-[#FEFCF7] dark:bg-zinc-900 px-4 py-3">
                    <div className="text-[12px] text-[#8C8270] dark:text-zinc-500">수강권 유효회원</div>
                    <div className="mt-0.5 text-[20px] font-extrabold text-[#3A342A] dark:text-zinc-100 tabular-nums">
                      {(summary.active_by_product.pass_valid ?? 0).toLocaleString()}
                      <span className="ml-0.5 text-[13px] font-semibold text-[#A89B80]">명</span>
                    </div>
                  </div>
                </section>
              )}

              {/* 신규 vs 재등록 비율 스택바 (이번 기간 등록) */}
              {(summary.members.newly.count + summary.members.reregistered.count) > 0 && (
                <RegistrationMixBar
                  newly={summary.members.newly.count}
                  reregistered={summary.members.reregistered.count}
                />
              )}

              {/* 신규 → 재등록 전환률 (월별) */}
              {canCustomers && <MemberConversionCard />}

              {/* 유효 회원 신규/재등록 구성 도넛 (전체 스냅샷) */}
              {(summary.active_by_type.new + summary.active_by_type.renewal + summary.active_by_type.unknown) > 0 && (
                <div className="rounded-xl border border-[#E4D9C6] dark:border-zinc-800 bg-white/80 dark:bg-zinc-900 px-5 py-4 shadow-sm">
                  <div className="flex items-center justify-between mb-2">
                    <h3 className="text-[14px] font-semibold text-[#2A251D] dark:text-zinc-100">
                      유효 회원 구성 (신규 vs 재등록)
                    </h3>
                    <span className="text-[11.5px] text-[#8C8270]">
                      총 {summary.members.active.count.toLocaleString()}명
                    </span>
                  </div>
                  <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
                    <div>
                      <div className="mb-2 text-[12px] font-semibold text-[#6B5D47] dark:text-zinc-400">
                        신규/재등록
                      </div>
                      <CrmDonutChart
                        valueKind="count"
                        showLegendValue
                        slices={[
                          {
                            label: "신규",
                            value: summary.active_by_type.new,
                            color: "#6B7B3A",
                          },
                          {
                            label: "재등록",
                            value: summary.active_by_type.renewal,
                            color: "#B47B2A",
                          },
                          ...(summary.active_by_type.unknown > 0
                            ? [{ label: "구분 없음", value: summary.active_by_type.unknown, color: "#A89B80" }]
                            : []),
                        ]}
                      />
                    </div>
                    <div className="lg:border-l lg:border-[#E8E0D0] lg:pl-4 dark:lg:border-zinc-800">
                      <div className="mb-2 text-[12px] font-semibold text-[#6B5D47] dark:text-zinc-400">
                        남/여 성비
                      </div>
                      <CrmDonutChart
                        valueKind="count"
                        showLegendValue
                        slices={[
                          { label: "남성", value: summary.members.active.male, color: "#5A8BB0" },
                          { label: "여성", value: summary.members.active.female, color: "#C76C8E" },
                          ...(
                            summary.members.active.count -
                              summary.members.active.male -
                              summary.members.active.female >
                            0
                              ? [
                                  {
                                    label: "기타",
                                    value:
                                      summary.members.active.count -
                                      summary.members.active.male -
                                      summary.members.active.female,
                                    color: "#A89B80",
                                  },
                                ]
                              : []
                          ),
                        ]}
                      />
                    </div>
                    <div className="lg:border-l lg:border-[#E8E0D0] lg:pl-4 dark:lg:border-zinc-800">
                      <div className="mb-2 text-[12px] font-semibold text-[#6B5D47] dark:text-zinc-400">
                        레슨/일반 이용권
                      </div>
                      <CrmDonutChart
                        valueKind="count"
                        showLegendValue
                        slices={[
                          {
                            label: "레슨권",
                            value: summary.active_by_product?.lesson ?? 0,
                            color: "#8B6BAA",
                          },
                          {
                            label: "이용권",
                            value: summary.active_by_product?.membership ?? 0,
                            color: "#6B7B3A",
                          },
                        ]}
                      />
                    </div>
                  </div>
                </div>
              )}
            </>
          )}

          {/* 출석 통계 */}
          {summary && view === "overview" && (
            <>
              <SectionHeader
                title="출석 통계"
                subtitle="출석 흐름과 장기 미출석 유효회원"
              />
              <section className="grid gap-3">
                {/* 주간 입장 출석 고객 수 — 최근 한 달(직전 4주) 요일별 평균 vs 이번 주. 직급권한 '대시보드 센터 고객현황…' */}
                {canCustomers && (
                  <div className="px-5 py-4 rounded-xl border border-[#E4D9C6] dark:border-zinc-800 bg-white/80 dark:bg-zinc-900 shadow-sm">
                    <h3 className="text-[14px] font-semibold text-[#2A251D] dark:text-zinc-100 mb-3">
                      주간 입장 출석 고객 수
                    </h3>
                    <WeeklyAttendanceChart />
                  </div>
                )}
                <Link href="/crm/members?status=valid&absence=15d" className="block md:max-w-xs">
                  <GenderStatCard
                    label="15일 이상 미출석"
                    data={summary.attendance.inactive15d ?? { count: 0, male: 0, female: 0 }}
                    tone="warn"
                    ratioNote="목록 보기"
                  />
                </Link>
              </section>
            </>
          )}

          {/* 매출 통계 — 재무현황 탭 (dashboard.finance 권한) */}
          {summary && canFinance && view === "finance" && (
            <>
              <SectionHeader
                title="매출 통계"
                subtitle={
                  <>
                    총 매출{" "}
                    <strong className="text-[#6B7B3A] dark:text-[#A8B87A]">
                      {formatWon(summary.revenue.total)}원
                    </strong>
                  </>
                }
              />
              <section className="grid grid-cols-2 md:grid-cols-5 gap-3">
                <RevenueCard label="이용권" value={summary.revenue.membership} />
                <RevenueCard label="레슨권" value={summary.revenue.lesson} note="개인 레슨 + 그룹 수업" />
                <RevenueCard label="락커" value={summary.revenue.locker} />
                <RevenueCard label="운동복" value={summary.revenue.rental} />
                <RevenueCard label="운동 용품" value={summary.revenue.goods} />
              </section>

              {/* 전체 매출 카테고리 도넛 (이용권/레슨권/대여권) */}
              {summary.revenue.total > 0 && (
                <div className="rounded-xl border border-[#E4D9C6] dark:border-zinc-800 bg-white/80 dark:bg-zinc-900 px-5 py-4 shadow-sm">
                  <div className="flex items-center justify-between mb-2">
                    <h3 className="text-[14px] font-semibold text-[#2A251D] dark:text-zinc-100">
                      매출 카테고리 구성
                    </h3>
                    <span className="text-[11.5px] text-[#8C8270]">
                      총 {formatWon(summary.revenue.total)}원
                    </span>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
                    <div>
                      <div className="mb-2 text-[12px] font-semibold text-[#6B5D47] dark:text-zinc-400">
                        전체 매출
                      </div>
                      <CrmDonutChart
                        valueKind="money"
                        showLegendValue
                        legendPosition="bottom"
                        slices={[
                          { label: "이용권", value: summary.revenue.membership, color: "#6B7B3A" },
                          { label: "레슨권", value: summary.revenue.lesson, color: "#8B6BAA" },
                          { label: "대여권", value: summary.revenue.rental, color: "#5A8BB0" },
                        ]}
                      />
                    </div>
                    <div className="md:border-l md:border-[#E8E0D0] md:pl-4 dark:md:border-zinc-800">
                      <div className="mb-2 text-[12px] font-semibold text-[#6B5D47] dark:text-zinc-400">
                        이용권 세부 구성
                      </div>
                      <CrmDonutChart
                        valueKind="money"
                        showLegendValue
                        legendPosition="bottom"
                        slices={[
                          { label: "이용권", value: summary.revenue.membership, color: "#6B7B3A" },
                          { label: "운동복", value: summary.revenue.rental, color: "#5A8BB0" },
                          { label: "라커", value: summary.revenue.locker, color: "#B47B2A" },
                        ]}
                      />
                    </div>
                    <div className="xl:border-l xl:border-[#E8E0D0] xl:pl-4 dark:xl:border-zinc-800">
                      <div className="mb-2 text-[12px] font-semibold text-[#6B5D47] dark:text-zinc-400">
                        레슨권 세부 구성
                      </div>
                      <CrmDonutChart
                        valueKind="money"
                        showLegendValue
                        legendPosition="bottom"
                        slices={[
                          { label: "남", value: summary.revenue.lessonByGender?.male ?? 0, color: "#5A8BB0" },
                          { label: "여", value: summary.revenue.lessonByGender?.female ?? 0, color: "#C77D7D" },
                        ]}
                      />
                    </div>
                    {monthly && (
                      <div className="md:border-l md:border-[#E8E0D0] md:pl-4 dark:md:border-zinc-800">
                        <div className="mb-2 text-[12px] font-semibold text-[#6B5D47] dark:text-zinc-400">
                          {detailLabel} 결제 방법
                        </div>
                        <CrmDonutChart
                          valueKind="money"
                          showLegendValue
                          legendPosition="bottom"
                          slices={Object.entries(monthly.paymentBreakdown).map(([k, v], i) => ({
                            label: PAYMENT_METHOD_LABEL[k] ?? k,
                            value: v,
                            color: DONUT_COLORS[i % DONUT_COLORS.length],
                          }))}
                        />
                      </div>
                    )}
                  </div>
                </div>
              )}
            </>
          )}

          {/* 수업 통계 — dashboard.members 권한 */}
          {summary && canMemberStats && view === "overview" && (
            <>
              <SectionHeader title="수업 통계" subtitle="예약 건수 / 신청자 / 미진행(결제했으나 미예약 잔여 세션)" />
              <section className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <ClassCard label="개인 레슨" data={summary.classes.personal} />
                <ClassCard
                  label="그룹 수업"
                  data={summary.classes.group}
                />
                <ClassCard
                  label="OT (오리엔테이션)"
                  data={summary.classes.ot}
                />
              </section>
            </>
          )}

          {/* PT/이용권 매출 추이 — 재무현황 탭 */}
          {canFinance && view === "finance" && (
          <>
          <SectionHeader title="이번달 상세" subtitle="최근 12개월 매출 추이" />
          <section className="grid gap-3">
            <div className="px-5 py-4 rounded-xl border border-[#E4D9C6] dark:border-zinc-800 bg-white/80 dark:bg-zinc-900 shadow-sm">
              <h3 className="text-[14px] font-semibold text-[#2A251D] dark:text-zinc-100 mb-0.5">
                월별 PT매출 추이
              </h3>
              <p className="text-[11.5px] text-[#8C8270] dark:text-zinc-500 mb-2">
                막대 {revRange} / 선 1년 전 같은 달
              </p>
              <MonthlyStackedBars
                months={revMonths}
                series={[{ label: "최근 12개월", color: "#6B7B3A", values: ptCur }]}
                line={{ label: "1년 전 같은 달", color: "#C76C8E", values: ptPrev }}
                mode="count"
                unit="원"
                formatValue={wonShort}
              />
            </div>
            <div className="px-5 py-4 rounded-xl border border-[#E4D9C6] dark:border-zinc-800 bg-white/80 dark:bg-zinc-900 shadow-sm">
              <h3 className="text-[14px] font-semibold text-[#2A251D] dark:text-zinc-100 mb-0.5">
                월별 이용권 매출 추이
              </h3>
              <p className="text-[11.5px] text-[#8C8270] dark:text-zinc-500 mb-2">
                막대 {revRange} / 선 1년 전 같은 달
              </p>
              <MonthlyStackedBars
                months={revMonths}
                series={[{ label: "최근 12개월", color: "#5A8BB0", values: msCur }]}
                line={{ label: "1년 전 같은 달", color: "#B47B2A", values: msPrev }}
                mode="count"
                unit="원"
                formatValue={wonShort}
              />
            </div>
          </section>
          </>
          )}

          {/* 강사 랭킹 — PT매출은 재무현황 탭, 수업완료는 대시보드 탭 */}
          {monthly && monthly.trainers.length > 0 && (view === "overview" || (view === "finance" && canFinance)) && (
            <>
              <SectionHeader title="강사 랭킹" subtitle={`${detailLabel} 실적`} />
              <section className="grid gap-3 md:grid-cols-1">
                {canFinance && view === "finance" && (
                  <RankBox
                    title="PT매출 TOP 5"
                    rows={[...monthly.trainers]
                      .sort((a, b) => b.passes.revenue - a.passes.revenue)
                      .slice(0, 5)
                      .map((t) => ({ label: t.name, value: `${formatWon(t.passes.revenue)}원` }))}
                  />
                )}
                {view === "overview" && (
                  <RankBox
                    title="수업완료 TOP 5"
                    rows={[...monthly.trainers]
                      .sort((a, b) => b.reservations.attended - a.reservations.attended)
                      .slice(0, 5)
                      .map((t) => ({ label: t.name, value: `${t.reservations.attended}회` }))}
                  />
                )}
              </section>
            </>
          )}

          {/* 출석 순위 — 대시보드 탭에만 (회원앱 홈과 동일, 이번 달 출석일수, 실명 전체) */}
          {view === "overview" && <AttendanceRankingSection range={detailRange} label={detailLabel} />}
        </div>
      )}
      </>
      )}

      {/* 계약서 미작성 회원 명단 모달 */}
      {ncOpen && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center px-4" onClick={() => setNcOpen(false)}>
          <div
            className="w-full max-w-md max-h-[80vh] flex flex-col rounded-2xl bg-[#FEFCF7] dark:bg-zinc-950 border border-[#E8E0D0] dark:border-zinc-800 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-5 py-3.5 border-b border-[#E8E0D0]/70 dark:border-zinc-800">
              <h2 className="text-[15px] font-bold text-[#2A251D] dark:text-zinc-100">
                계약서 미작성 회원 {noContract ? `(${noContract.length}명)` : ""}
              </h2>
              <button onClick={() => setNcOpen(false)} aria-label="닫기" className="p-1 -m-1 text-[#A89B80] hover:text-[#3A342A] dark:hover:text-zinc-200">
                <svg className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>
            <div className="px-4 py-2 text-[11.5px] text-[#8C8270] dark:text-zinc-500">
              유효 회원권·수강권 보유 회원 중 서명된 전자계약서가 없는 회원이에요. 이름을 누르면 회원 상세로 이동합니다.
            </div>
            <div className="flex-1 overflow-y-auto px-3 pb-4">
              {noContract == null ? (
                <div className="py-10 text-center text-[13px] text-[#8C8270]">불러오는 중…</div>
              ) : noContract.length === 0 ? (
                <div className="py-10 text-center text-[13px] text-[#8C8270]">모든 유효회원이 계약서를 작성했어요 👍</div>
              ) : (
                <ul className="divide-y divide-[#EFE7D5] dark:divide-zinc-800">
                  {noContract.map((m) => (
                    <li key={m.id}>
                      <Link
                        href={`/crm/members/${m.id}`}
                        className="flex items-center justify-between gap-3 px-2 py-2.5 rounded-lg hover:bg-[#F5F0E5] dark:hover:bg-zinc-900"
                      >
                        <span className="text-[14px] font-semibold text-[#2A251D] dark:text-zinc-100">{m.name}</span>
                        <span className="text-[12.5px] text-[#8C8270] dark:text-zinc-500">{m.phone ?? ""}</span>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function DashTab({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      className={`px-3.5 py-2 -mb-px text-[13.5px] font-semibold border-b-2 transition-colors whitespace-nowrap ${
        active
          ? "border-[#6B7B3A] text-[#6B7B3A] dark:text-[#A8B87A]"
          : "border-transparent text-[#8C8270] dark:text-zinc-500 hover:text-[#3A342A] dark:hover:text-zinc-300"
      }`}
    >
      {children}
    </button>
  );
}

function SectionHeader({ title, subtitle }: { title: string; subtitle?: React.ReactNode }) {
  return (
    <div className="pt-2 pb-1.5 flex items-end justify-between gap-2 flex-wrap">
      <h2 className="text-[15px] font-bold text-[#241F18] dark:text-zinc-100">{title}</h2>
      {subtitle && (
        <span className="text-[11.5px] text-[#8C8270] dark:text-zinc-500">{subtitle}</span>
      )}
    </div>
  );
}

function DashboardHeroMetric({
  label,
  value,
  hint,
  tone,
}: {
  label: string;
  value: string;
  hint: string;
  tone: "default" | "green" | "blue" | "gold";
}) {
  const toneCls =
    tone === "green"
      ? "text-[#2F6F54] dark:text-emerald-300"
      : tone === "blue"
      ? "text-[#315F7D] dark:text-sky-300"
      : tone === "gold"
      ? "text-[#8A641D] dark:text-amber-300"
      : "text-[#241F18] dark:text-zinc-100";

  return (
    <div className="rounded-xl border border-[#E8E0D0]/80 dark:border-zinc-800 bg-[#FFFEFB] dark:bg-zinc-950/40 px-3 py-2.5 min-w-0">
      <div className="text-[11px] font-semibold text-[#8C8270] dark:text-zinc-500">{label}</div>
      <div className={`mt-1 text-[17px] md:text-[18px] font-bold truncate ${toneCls}`}>{value}</div>
      <div className="mt-0.5 text-[11px] text-[#A89B80] dark:text-zinc-500 truncate">{hint}</div>
    </div>
  );
}

function RegistrationMixBar({
  newly,
  reregistered,
}: {
  newly: number;
  reregistered: number;
}) {
  const total = newly + reregistered;
  const newPct = total > 0 ? (newly / total) * 100 : 0;
  const rePct = total > 0 ? (reregistered / total) * 100 : 0;
  return (
    <div className="rounded-xl border border-[#E4D9C6] dark:border-zinc-800 bg-white/80 dark:bg-zinc-900 px-4 py-3 shadow-sm">
      <div className="flex items-center justify-between mb-2 text-[12.5px] text-[#3A342A] dark:text-zinc-200">
        <span className="font-semibold">선택 기간 등록 구성</span>
        <span className="text-[#8C8270]">총 {total.toLocaleString()}건</span>
      </div>
      <div className="relative h-3 rounded-full overflow-hidden bg-[#F5F0E5] dark:bg-zinc-800 flex">
        <div
          className="h-full bg-[#6B7B3A] transition-all"
          style={{ width: `${newPct}%` }}
          title={`신규 ${newly}명 (${newPct.toFixed(1)}%)`}
        />
        <div
          className="h-full bg-[#B47B2A] transition-all"
          style={{ width: `${rePct}%` }}
          title={`재등록 ${reregistered}명 (${rePct.toFixed(1)}%)`}
        />
      </div>
      <div className="mt-2 flex items-center justify-between text-[11.5px]">
        <span className="flex items-center gap-1.5 text-[#6B7B3A] dark:text-[#A8B87A]">
          <span className="w-2 h-2 rounded-full bg-[#6B7B3A]" />
          신규 <strong className="font-bold">{newly.toLocaleString()}</strong>명
          <span className="text-[#8C8270]">({newPct.toFixed(1)}%)</span>
        </span>
        <span className="flex items-center gap-1.5 text-[#B47B2A] dark:text-amber-300">
          <span className="w-2 h-2 rounded-full bg-[#B47B2A]" />
          재등록 <strong className="font-bold">{reregistered.toLocaleString()}</strong>명
          <span className="text-[#8C8270]">({rePct.toFixed(1)}%)</span>
        </span>
      </div>
    </div>
  );
}

function ActionInsightCard({
  label,
  value,
  hint,
  tone,
}: {
  label: string;
  value: string;
  hint: string;
  tone: "warn" | "gold" | "red";
}) {
  const toneCls =
    tone === "red"
      ? "text-[#B84A3A] dark:text-red-300"
      : tone === "gold"
      ? "text-[#8A641D] dark:text-amber-300"
      : "text-[#B47B2A] dark:text-amber-300";
  const ringCls =
    tone === "red"
      ? "hover:border-[#B84A3A]/45 hover:bg-red-50/50 dark:hover:bg-red-950/20"
      : "hover:border-[#B47B2A]/45 hover:bg-amber-50/50 dark:hover:bg-amber-950/20";

  return (
    <div className={`h-full px-3 py-2.5 rounded-xl border border-[#E4D9C6] dark:border-zinc-800 bg-white/80 dark:bg-zinc-900 shadow-sm transition-colors ${ringCls}`}>
      <div className="text-[11.5px] font-semibold text-[#8C8270] dark:text-zinc-500 truncate">{label}</div>
      <div className={`mt-0.5 text-[18px] font-bold truncate ${toneCls}`}>{value}</div>
      <div className="mt-0.5 text-[11px] text-[#8C8270] dark:text-zinc-500 truncate">{hint}</div>
    </div>
  );
}

function GenderStatCard({
  label,
  data,
  accent,
  tone,
  ratioNote,
  hint,
}: {
  label: string;
  data: GenderCount;
  accent?: boolean;
  tone?: "warn" | "hold";
  ratioNote?: string;
  /** 카드 우측 상단 (?) 에 마우스를 올리면(모바일은 탭) 뜨는 설명 */
  hint?: string;
}) {
  const mainCls =
    tone === "warn"
      ? "text-[#B47B2A] dark:text-amber-300"
      : tone === "hold"
      ? "text-[#8B6BB1] dark:text-purple-300"
      : accent
      ? "text-[#6B7B3A] dark:text-[#A8B87A]"
      : "text-[#2A251D] dark:text-zinc-100";
  return (
    <div className="relative px-4 py-3.5 rounded-xl border border-[#E4D9C6] dark:border-zinc-800 bg-white/80 dark:bg-zinc-900 shadow-sm">
      {hint && (
        <div className="group absolute right-2.5 top-2.5 z-10">
          <button
            type="button"
            aria-label={`${label} 설명`}
            className="flex h-[18px] w-[18px] items-center justify-center rounded-full border border-[#D9CDB6] dark:border-zinc-600 text-[11px] font-bold leading-none text-[#A89B80] dark:text-zinc-400 transition-colors hover:border-[#6B7B3A] hover:text-[#6B7B3A] focus:outline-none focus-visible:border-[#6B7B3A] focus-visible:text-[#6B7B3A] dark:hover:border-[#A8B87A] dark:hover:text-[#A8B87A]"
          >
            ?
          </button>
          <div
            role="tooltip"
            className="pointer-events-none invisible absolute right-0 top-full mt-1.5 w-[min(15rem,calc(50vw-1.5rem))] rounded-lg bg-[#2A251D] dark:bg-zinc-100 px-3 py-2 text-[11.5px] leading-relaxed text-white dark:text-zinc-900 opacity-0 shadow-lg transition-opacity duration-150 group-hover:visible group-hover:opacity-100 group-focus-within:visible group-focus-within:opacity-100"
          >
            {hint}
          </div>
        </div>
      )}
      <div className="text-[12px] text-[#8C8270] dark:text-zinc-500 pr-6">{label}</div>
      <div className={`mt-1 text-[22px] font-bold ${mainCls}`}>
        {data.count.toLocaleString()}
        <span className="text-[12px] font-medium ml-1 text-[#8C8270]">명</span>
      </div>
      {ratioNote && (
        <div className="mt-0.5 text-[11px] font-medium text-[#B47B2A] dark:text-amber-300">
          {ratioNote}
        </div>
      )}
      <div className="mt-1.5 flex items-center gap-3 text-[11.5px] text-[#6B5D47] dark:text-zinc-400">
        <span className="flex items-center gap-1">
          <span className="w-1.5 h-1.5 rounded-full bg-[#5A8BB0]" />
          남성 {data.male.toLocaleString()}
        </span>
        <span className="flex items-center gap-1">
          <span className="w-1.5 h-1.5 rounded-full bg-[#C76C8E]" />
          여성 {data.female.toLocaleString()}
        </span>
      </div>
    </div>
  );
}

function RevenueCard({ label, value, note }: { label: string; value: number; note?: string }) {
  return (
    <div className="px-4 py-3.5 rounded-xl border border-[#E4D9C6] dark:border-zinc-800 bg-white/80 dark:bg-zinc-900 shadow-sm">
      <div className="text-[12px] text-[#8C8270] dark:text-zinc-500">{label}</div>
      <div className={`mt-1 text-[18px] font-bold ${value > 0 ? "text-[#6B7B3A] dark:text-[#A8B87A]" : "text-[#3A342A] dark:text-zinc-300"}`}>
        {formatWon(value)}
        <span className="text-[12px] font-medium ml-0.5 text-[#8C8270]">원</span>
      </div>
      {note && <div className="mt-0.5 text-[10.5px] text-[#A89B80]">{note}</div>}
    </div>
  );
}

function ClassCard({
  label,
  data,
  note,
}: {
  label: string;
  data: { count: number; applicants: number; pending?: number };
  note?: string;
}) {
  return (
    <div className="px-4 py-3.5 rounded-xl border border-[#E4D9C6] dark:border-zinc-800 bg-white/80 dark:bg-zinc-900 shadow-sm">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-[13px] font-bold text-[#241F18] dark:text-zinc-100">{label}</h3>
        {note && <span className="text-[10.5px] text-[#A89B80]">{note}</span>}
      </div>
      <div className="mt-3 grid grid-cols-3 gap-2">
        <div className="rounded-lg bg-[#F8F4EC] dark:bg-zinc-950/50 px-3 py-2">
          <div className="text-[10.5px] font-semibold text-[#8C8270] dark:text-zinc-500">수업</div>
          <div className="mt-0.5 text-[20px] leading-none font-bold text-[#241F18] dark:text-zinc-100">
            {data.count.toLocaleString()}
            <span className="text-[11px] ml-0.5 font-medium text-[#8C8270]">건</span>
          </div>
        </div>
        <div className="rounded-lg bg-[#F8F4EC] dark:bg-zinc-950/50 px-3 py-2">
          <div className="text-[10.5px] font-semibold text-[#8C8270] dark:text-zinc-500">신청자</div>
          <div className="mt-0.5 text-[20px] leading-none font-bold text-[#2F6F54] dark:text-emerald-300">
            {data.applicants.toLocaleString()}
            <span className="text-[11px] ml-0.5 font-medium text-[#8C8270]">명</span>
          </div>
        </div>
        <div className="rounded-lg bg-[#F8F4EC] dark:bg-zinc-950/50 px-3 py-2">
          <div className="text-[10.5px] font-semibold text-[#8C8270] dark:text-zinc-500">미진행</div>
          <div className="mt-0.5 text-[20px] leading-none font-bold text-[#8A641D] dark:text-amber-300">
            {(data.pending ?? 0).toLocaleString()}
            <span className="text-[11px] ml-0.5 font-medium text-[#8C8270]">건</span>
          </div>
        </div>
      </div>
    </div>
  );
}

function RankBox({
  title,
  rows,
}: {
  title: string;
  rows: { label: string; value: string }[];
}) {
  return (
    <div className="px-5 py-4 rounded-xl border border-[#E4D9C6] dark:border-zinc-800 bg-white/80 dark:bg-zinc-900 shadow-sm">
      <h3 className="text-[14px] font-semibold text-[#2A251D] dark:text-zinc-100 mb-2">{title}</h3>
      {rows.length === 0 ? (
        <div className="text-[12.5px] text-[#8C8270] py-3">데이터 없음</div>
      ) : (
        <ol className="space-y-1.5">
          {rows.map((r, i) => (
            <li key={i} className="flex items-center justify-between gap-2 text-[13px]">
              <span className="flex items-center gap-2 truncate">
                <Medal place={i + 1} />
                <span className="truncate text-[#3A342A] dark:text-zinc-300">{r.label}</span>
              </span>
              <span className="font-semibold text-[#6B7B3A] dark:text-[#A8B87A] shrink-0">{r.value}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

/** 출석 순위 (이번 달 출석일수) — 회원앱 홈과 동일 데이터, CRM 은 실명 전체 표시 */
function AttendanceRankingSection({
  range,
  label,
}: {
  range: { from: string; to: string } | null;
  label: string;
}) {
  const rangeFrom = range?.from ?? "";
  const rangeTo = range?.to ?? "";
  const { getIdToken } = useAuth();
  const [rows, setRows] = useState<{ rank: number; member_id: number; name: string; days: number }[]>([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    (async () => {
      try {
        const token = await getIdToken();
        if (!token) return;
        const qs = rangeFrom && rangeTo ? `?from=${rangeFrom}&to=${rangeTo}` : "";
        const res = await fetch(`/api/crm/dashboard/attendance-ranking${qs}`, {
          headers: { authorization: `Bearer ${token}` },
          cache: "no-store",
        });
        if (res.ok) setRows((await res.json()).ranking ?? []);
      } finally {
        setLoading(false);
      }
    })();
  }, [getIdToken, rangeFrom, rangeTo]);

  return (
    <>
      <SectionHeader title="출석 순위" subtitle={`${label} · 출석일수`} />
      <section>
        <div className="px-5 py-4 rounded-xl border border-[#E4D9C6] dark:border-zinc-800 bg-white/80 dark:bg-zinc-900 shadow-sm">
          {loading ? (
            <div className="text-[12.5px] text-[#8C8270] py-3">불러오는 중…</div>
          ) : rows.length === 0 ? (
            <div className="text-[12.5px] text-[#8C8270] py-3">이 기간에 출석 기록이 없습니다.</div>
          ) : (
            <ol className="space-y-1.5 max-h-[460px] overflow-y-auto pr-1">
              {rows.map((r) => (
                <li key={r.member_id} className="flex items-center justify-between gap-2 text-[13px]">
                  <span className="flex items-center gap-2 min-w-0">
                    <Medal place={r.rank} />
                    <Link
                      href={`/crm/members/${r.member_id}`}
                      className="truncate text-[#3A342A] dark:text-zinc-300 hover:underline"
                    >
                      {r.name}
                    </Link>
                  </span>
                  <span className="font-semibold text-[#6B7B3A] dark:text-[#A8B87A] shrink-0">{r.days}일</span>
                </li>
              ))}
            </ol>
          )}
        </div>
      </section>
    </>
  );
}

function Medal({ place }: { place: number }) {
  const color =
    place === 1 ? "bg-[#E8C088]" : place === 2 ? "bg-[#C5C5C5]" : place === 3 ? "bg-[#D4A37C]" : "bg-[#F5F0E5]";
  const text = place <= 3 ? "text-[#2A251D]" : "text-[#A89B80]";
  return (
    <span className={`inline-flex items-center justify-center w-5 h-5 rounded-full text-[10px] font-bold ${color} ${text}`}>
      {place}
    </span>
  );
}
