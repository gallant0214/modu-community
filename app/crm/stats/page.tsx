"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useAuth } from "@/app/components/auth-provider";
import { CrmDeniedNotice } from "@/app/crm/_components/crm-denied-notice";
import { ROLE_LABEL, formatWon, parseWon } from "../_components/crm-labels";
import { TrainerSessionsChart, TrainerRevenueChart } from "./_components/trainer-sessions-chart";
import { MarketTrend } from "./_components/market-trend";
import { BusinessSummary } from "./_components/business-summary";
import { ProfitDonut } from "./_components/profit-donut";
import { PayrollList } from "../payroll/_payroll-list";

interface MonthlyResp {
  ym: string;
  summary: {
    newMembers: number;
    memberCount: number;
    lessonMemberCount: number;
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

type Tab = "summary" | "trainer" | "center" | "saleslist" | "settlement" | "payroll" | "market";

const STATS_TABS: readonly Tab[] = ["summary", "trainer", "center", "saleslist", "settlement", "payroll", "market"];

function parseStatsTab(t: string | null): Tab {
  return t && (STATS_TABS as readonly string[]).includes(t) ? (t as Tab) : "center";
}

type DateMode = "year" | "month" | "range";

export default function CrmStatsPage() {
  const { getIdToken } = useAuth();
  // ?tab= 은 useSearchParams 로 읽는다. window.location 은 다른 화면에서 넘어온 직후엔 아직 이전 주소라서
  // 탭이 기본값으로 떨어지고, 같은 화면 안의 ?tab= 링크(경영 요약 → 정산)는 아예 반영되지 않는다.
  const urlTab = useSearchParams().get("tab");
  const [tab, setTab] = useState<Tab>(() => parseStatsTab(urlTab));
  const [seenUrlTab, setSeenUrlTab] = useState(urlTab);
  if (urlTab !== seenUrlTab) {
    setSeenUrlTab(urlTab);
    setTab(parseStatsTab(urlTab));
  }
  // 입력값(pending) — 사용자가 드롭다운/날짜를 바꾸면 여기만 갱신됨
  const [dateMode, setDateMode] = useState<DateMode>("month");
  const [year, setYear] = useState(() => new Date().getFullYear());
  const [ym, setYm] = useState(() => new Date().toISOString().slice(0, 7));
  const [from, setFrom] = useState(() => {
    const d = new Date();
    d.setDate(1);
    return d.toISOString().slice(0, 10);
  });
  const [to, setTo] = useState(() => new Date().toISOString().slice(0, 10));

  // 적용값(applied) — [검색하기] 버튼을 눌러야만 여기가 갱신되고 API 재호출됨
  const [appliedDateMode, setAppliedDateMode] = useState<DateMode>(dateMode);
  const [appliedYear, setAppliedYear] = useState(year);
  const [appliedYm, setAppliedYm] = useState(ym);
  const [appliedFrom, setAppliedFrom] = useState(from);
  const [appliedTo, setAppliedTo] = useState(to);

  const [data, setData] = useState<MonthlyResp | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  // 입력값과 적용값이 달라진 상태 여부 (버튼 강조용)
  const filtersDirty =
    dateMode !== appliedDateMode ||
    (dateMode === "year" && year !== appliedYear) ||
    (dateMode === "month" && ym !== appliedYm) ||
    (dateMode === "range" && (from !== appliedFrom || to !== appliedTo));

  // API 쿼리 문자열 (탭 공용) — 적용값 기준
  const rangeQs = (() => {
    if (appliedDateMode === "year") {
      return `from=${appliedYear}-01-01&to=${appliedYear}-12-31`;
    }
    if (appliedDateMode === "range" && appliedFrom && appliedTo && appliedTo >= appliedFrom) {
      return `from=${appliedFrom}&to=${appliedTo}`;
    }
    return `ym=${appliedYm}`;
  })();

  // 적용된 기간에 포함되는 월 목록 (추가 지출·수입 패널이 이 기준을 따른다)
  const appliedMonths = (() => {
    const push = (out: string[], y: number, m: number) => out.push(`${y}-${String(m).padStart(2, "0")}`);
    const out: string[] = [];
    if (appliedDateMode === "year") {
      for (let m = 1; m <= 12; m++) push(out, appliedYear, m);
      return out;
    }
    if (appliedDateMode === "range" && appliedFrom && appliedTo && appliedTo >= appliedFrom) {
      const [fy, fm] = appliedFrom.split("-").map(Number);
      const [ty, tm] = appliedTo.split("-").map(Number);
      let y = fy;
      let m = fm;
      while ((y < ty || (y === ty && m <= tm)) && out.length < 36) {
        push(out, y, m);
        m += 1;
        if (m > 12) {
          m = 1;
          y += 1;
        }
      }
      return out;
    }
    return [appliedYm];
  })();

  // 화면에 크게 띄울 기간 라벨 — 예: '9월 전체' / '8~9월 전체' / '2025년 전체'
  const nowKst = new Date(Date.now() + 9 * 3600 * 1000);
  const thisYear = nowKst.getUTCFullYear();
  const lastDayOf = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
  const { appliedPeriodLabel, appliedRangeText } = (() => {
    if (appliedDateMode === "year") {
      return { appliedPeriodLabel: `${appliedYear}년 전체`, appliedRangeText: `${appliedYear}-01-01 ~ ${appliedYear}-12-31` };
    }
    if (appliedDateMode === "range" && appliedFrom && appliedTo && appliedTo >= appliedFrom) {
      const [fy, fm, fd] = appliedFrom.split("-").map(Number);
      const [ty, tm, td] = appliedTo.split("-").map(Number);
      const fullMonths = fd === 1 && td === lastDayOf(ty, tm);
      const rangeText = `${appliedFrom} ~ ${appliedTo}`;
      if (fullMonths && fy === ty) {
        const label = fm === tm ? `${fm}월 전체` : `${fm}~${tm}월 전체`;
        return {
          appliedPeriodLabel: fy === thisYear ? label : `${fy}년 ${label}`,
          appliedRangeText: rangeText,
        };
      }
      if (fullMonths) {
        return { appliedPeriodLabel: `${fy}년 ${fm}월 ~ ${ty}년 ${tm}월`, appliedRangeText: rangeText };
      }
      return { appliedPeriodLabel: `${appliedFrom} ~ ${appliedTo}`, appliedRangeText: "직접 선택한 기간" };
    }
    const [my, mm] = appliedYm.split("-").map(Number);
    const label = `${mm}월 전체`;
    return {
      appliedPeriodLabel: my === thisYear ? label : `${my}년 ${label}`,
      appliedRangeText: `${appliedYm}-01 ~ ${appliedYm}-${String(lastDayOf(my, mm)).padStart(2, "0")}`,
    };
  })();

  const applyFilters = () => {
    setAppliedDateMode(dateMode);
    setAppliedYear(year);
    setAppliedYm(ym);
    setAppliedFrom(from);
    setAppliedTo(to);
  };

  // 연도 선택지 (현재 연도 기준 -5 ~ +1)
  const currentYear = new Date().getFullYear();
  const yearOptions = [] as number[];
  for (let y = currentYear + 1; y >= currentYear - 5; y -= 1) yearOptions.push(y);

  const load = useCallback(async () => {
    setError("");
    try {
      const token = await getIdToken();
      if (!token) throw new Error("로그인 정보를 확인할 수 없습니다");
      const res = await fetch(`/api/crm/stats/monthly?${rangeQs}`, {
        headers: { authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json?.error || "조회 실패");
      setData(json);
    } catch (e) {
      setError(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setLoading(false);
    }
  }, [getIdToken, rangeQs]);

  useEffect(() => {
    load();
  }, [load]);

  // 직급 권한 — 경영 요약 탭 노출 여부 (stats.business_summary). null = 확인 중
  const [canSummary, setCanSummary] = useState<boolean | null>(null);
  const [canSalesExcel, setCanSalesExcel] = useState(true);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const token = await getIdToken();
        if (!token) return;
        const res = await fetch("/api/crm/bootstrap", {
          headers: { authorization: `Bearer ${token}` },
          cache: "no-store",
        });
        if (!res.ok) return;
        const j = await res.json();
        const allowed = j?.permissions?.["stats.business_summary"] === true;
        if (cancelled) return;
        setCanSummary(allowed);
        // '매출 내역 엑셀 내보내기'(sales.excel) — 예전엔 어디서도 쓰이지 않던 권한
        setCanSalesExcel(j?.permissions?.["sales.excel"] !== false);
        // 권한 없는데 ?tab=summary 로 들어온 경우 센터 매출로 돌려보냄
        if (!allowed) setTab((t) => (t === "summary" ? "center" : t));
      } catch {
        /* 확인 실패 시 탭을 숨긴 상태 유지 */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [getIdToken]);

  // 현재 탭을 URL(?tab=)에 반영 → 강사 급여 상세에서 뒤로가기 시 같은 탭으로 복귀
  useEffect(() => {
    if (typeof window === "undefined") return;
    const url = new URL(window.location.href);
    if (tab === "center") url.searchParams.delete("tab");
    else url.searchParams.set("tab", tab);
    window.history.replaceState(null, "", url.toString());
  }, [tab]);

  return (
    <div className="px-5 md:px-8 pt-2 pb-6 md:pt-3 md:pb-8 max-w-6xl mx-auto">
      <header className="mb-4 flex flex-wrap items-center gap-3">
        <div className="min-w-0">
          <h1 className="text-[18px] md:text-[20px] font-bold text-[#2A251D] dark:text-zinc-100">
            통계
          </h1>
          <p className="mt-1 text-[13px] text-[#6B5D47] dark:text-zinc-400">
            {tab === "summary"
              ? "매출 대비 지출, 손익분기점, 12개월 추세로 경영 안정성을 한눈에 확인해요."
              : tab === "market"
              ? "센터 반경 내 경쟁업체가 얼마나 새로 생기고 없어졌는지 확인해요."
              : tab === "payroll"
              ? "강사를 선택하면 매출·담당 회원·수업 내역·급여를 확인할 수 있어요."
              : tab === "trainer"
              ? `강사별 매출과 수업 현황을 ${appliedDateMode === "year" ? "연 단위" : appliedDateMode === "month" ? "월 단위" : "지정 기간"}로 확인해요.`
              : tab === "center"
              ? `센터 매출(회원권·운동복·락커·기타)을 ${appliedDateMode === "year" ? "연 단위" : appliedDateMode === "month" ? "월 단위" : "지정 기간"}로 확인해요.`
              : tab === "saleslist"
              ? "선택한 기간에 결제된 상품 내역을 리스트로 확인해요."
              : `총매출에서 고정지출·부가세·직원급여·추가지출을 뺀 순이익을 ${appliedDateMode === "year" ? "연 단위" : appliedDateMode === "month" ? "월 단위" : "지정 기간"}로 정산해요.`}
          </p>
        </div>
        {tab !== "payroll" && tab !== "saleslist" && tab !== "market" && tab !== "summary" && (
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg border border-[#E8E0D0] dark:border-zinc-700 overflow-hidden">
            <ModeBtn active={dateMode === "year"} onClick={() => setDateMode("year")}>
              년도
            </ModeBtn>
            <ModeBtn active={dateMode === "month"} onClick={() => setDateMode("month")}>
              월별
            </ModeBtn>
            <ModeBtn active={dateMode === "range"} onClick={() => setDateMode("range")}>
              직접 선택
            </ModeBtn>
          </div>
          {dateMode === "year" ? (
            <select
              value={year}
              onChange={(e) => setYear(Number(e.target.value))}
              className="px-3 py-1.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 bg-[#FEFCF7] dark:bg-zinc-900 text-[13px] text-[#2A251D] dark:text-zinc-100"
            >
              {yearOptions.map((y) => (
                <option key={y} value={y}>
                  {y}년
                </option>
              ))}
            </select>
          ) : dateMode === "month" ? (
            <input
              type="month"
              value={ym}
              onChange={(e) => setYm(e.target.value)}
              className="px-3 py-1.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 bg-[#FEFCF7] dark:bg-zinc-900 text-[13px] text-[#2A251D] dark:text-zinc-100"
            />
          ) : (
            <div className="inline-flex items-center gap-1">
              <input
                type="date"
                value={from}
                max={to}
                onChange={(e) => setFrom(e.target.value)}
                className="px-2 py-1.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 bg-[#FEFCF7] dark:bg-zinc-900 text-[13px] text-[#2A251D] dark:text-zinc-100"
              />
              <span className="text-[12px] text-[#A89B80]">~</span>
              <input
                type="date"
                value={to}
                min={from}
                onChange={(e) => setTo(e.target.value)}
                className="px-2 py-1.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 bg-[#FEFCF7] dark:bg-zinc-900 text-[13px] text-[#2A251D] dark:text-zinc-100"
              />
            </div>
          )}
          <button
            type="button"
            onClick={applyFilters}
            disabled={loading}
            className={`px-3.5 py-1.5 rounded-lg text-[13px] font-semibold transition-colors disabled:opacity-50 ${
              filtersDirty
                ? "bg-[#6B7B3A] text-white hover:bg-[#5a6932] shadow-sm"
                : "border border-[#E8E0D0] dark:border-zinc-700 text-[#6B5D47] dark:text-zinc-300 bg-[#FEFCF7] dark:bg-zinc-900 hover:bg-[#F5F0E5] dark:hover:bg-zinc-800"
            }`}
            title={filtersDirty ? "선택한 조건으로 조회" : "다시 조회"}
          >
            {loading ? "조회 중…" : filtersDirty ? "검색하기" : "다시 조회"}
          </button>
        </div>
        )}
      </header>

      <div className="mb-5 flex gap-1.5 overflow-x-auto border-b border-[#E8E0D0] dark:border-zinc-800">
        {canSummary && (
          <TabBtn active={tab === "summary"} onClick={() => setTab("summary")}>
            경영 요약
          </TabBtn>
        )}
        <TabBtn active={tab === "center"} onClick={() => setTab("center")}>
          센터 매출
        </TabBtn>
        <TabBtn active={tab === "saleslist"} onClick={() => setTab("saleslist")}>
          매출내역
        </TabBtn>
        <TabBtn active={tab === "trainer"} onClick={() => setTab("trainer")}>
          강사 매출
        </TabBtn>
        <TabBtn active={tab === "settlement"} onClick={() => setTab("settlement")}>
          정산
        </TabBtn>
        <TabBtn active={tab === "payroll"} onClick={() => setTab("payroll")}>
          직원 급여
        </TabBtn>
        <TabBtn active={tab === "market"} onClick={() => setTab("market")}>
          상권 동향
        </TabBtn>
      </div>

      {/* 선택한 기간 — 지금 보고 있는 범위를 크게 표시 */}
      <div className={`mb-4 flex items-baseline gap-2 flex-wrap ${tab === "market" || tab === "summary" ? "hidden" : ""}`}>
        <h2 className="text-[20px] md:text-[22px] font-extrabold text-[#241F18] dark:text-zinc-100">
          {appliedPeriodLabel}
        </h2>
        <span className="text-[12px] text-[#A89B80] dark:text-zinc-500">{appliedRangeText}</span>
      </div>

      {error && (
        <div className="mb-4 px-3 py-2 rounded-lg bg-red-50 dark:bg-red-950/40 text-[13px] text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      {tab === "market" ? (
        <MarketTrend />
      ) : tab === "summary" ? (
        canSummary ? (
          <BusinessSummary
            onOpenSettlement={(ymSel) => {
              // 요약이 보여 준 달 그대로 정산을 연다 (검색하기 없이 바로 조회)
              setDateMode("month");
              setYm(ymSel);
              setAppliedDateMode("month");
              setAppliedYm(ymSel);
              setTab("settlement");
            }}
          />
        ) : (
          <div className="text-[13px] text-[#8C8270]">
            {canSummary === null ? "권한 확인 중…" : "경영 요약을 볼 권한이 없어요."}
          </div>
        )
      ) : tab === "payroll" ? (
        <PayrollList />
      ) : tab === "saleslist" ? (
        <SalesListTab />
      ) : loading ? (
        <div className="text-[13px] text-[#8C8270]">불러오는 중…</div>
      ) : tab === "trainer" ? (
        <TrainerTab data={data} />
      ) : tab === "center" ? (
        <CenterTab rangeQs={rangeQs} canExcel={canSalesExcel} />
      ) : (
        <SettlementTab rangeQs={rangeQs} defaultYm={appliedYm} periodMonths={appliedMonths} />
      )}
    </div>
  );
}

/* ─── CSV 다운로드 (엑셀 호환) ────────────────────────────── */

function downloadCsv(filenameBase: string, rows: (string | number)[][]) {
  const csv = rows
    .map((r) =>
      r.map((cell) => `"${String(cell ?? "").replace(/"/g, '""')}"`).join(",")
    )
    .join("\r\n");
  const bom = "﻿"; // Excel 에서 한글 깨짐 방지
  const blob = new Blob([bom + csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const ts = new Date().toISOString().slice(0, 10);
  a.href = url;
  a.download = `${filenameBase}_${ts}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

/* ─── 강사 매출 탭 ────────────────────────────── */

function TrainerTab({ data }: { data: MonthlyResp | null }) {
  if (!data) return null;

  const exportCsv = () => {
    const header = ["강사", "등급", "신규(건)", "재등록(건)", "체험(건)", "매출(원)", "출석완료(회)", "취소(회)", "노쇼(회)"];
    const body = data.trainers.map((t) => [
      t.name,
      ROLE_LABEL[t.role] ?? t.role,
      t.passes.new,
      t.passes.renewal,
      t.passes.trial,
      t.passes.revenue,
      t.reservations.attended,
      t.reservations.cancelled,
      t.reservations.noshow,
    ]);
    // 합계 행
    const sum = data.trainers.reduce(
      (a, t) => ({
        n: a.n + t.passes.new,
        r: a.r + t.passes.renewal,
        tri: a.tri + t.passes.trial,
        rev: a.rev + t.passes.revenue,
        att: a.att + t.reservations.attended,
        can: a.can + t.reservations.cancelled,
        ns: a.ns + t.reservations.noshow,
      }),
      { n: 0, r: 0, tri: 0, rev: 0, att: 0, can: 0, ns: 0 }
    );
    body.push(["합계", "", sum.n, sum.r, sum.tri, sum.rev, sum.att, sum.can, sum.ns]);
    downloadCsv(`강사매출_${data.ym}`, [header, ...body]);
  };

  return (
    <>
      <section className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-5">
        <Kpi label="레슨 회원 수" value={`${data.summary.lessonMemberCount}명`} />
        <Kpi label="PT매출" value={`${formatWon(data.summary.totalRevenue)}원`} accent />
        <Kpi label="수강권 발급" value={`${data.summary.totalPassCount}건`} />
        <Kpi
          label="재직 강사"
          value={`${data.trainers.length}명`}
          sub={(() => {
            const active = data.trainers.filter(
              (t) => t.passes.total > 0 || t.reservations.attended > 0
            ).length;
            return `이번달 활동 ${active}명`;
          })()}
        />
      </section>

      <div className="mb-3 flex justify-end">
        <button
          type="button"
          onClick={exportCsv}
          disabled={data.trainers.length === 0}
          className="px-3 py-1.5 rounded-lg border border-[#6B7B3A] text-[#6B7B3A] dark:border-[#A8B87A] dark:text-[#A8B87A] text-[12.5px] font-semibold hover:bg-[#6B7B3A]/5 disabled:opacity-50"
        >
          📥 엑셀 다운로드
        </button>
      </div>

      <section className="overflow-x-auto rounded-2xl border border-[#E8E0D0] dark:border-zinc-800">
        <table className="w-full text-[13px]">
          <thead className="bg-[#FBF7EB] dark:bg-zinc-900/80 text-[#6B5D47] dark:text-zinc-400">
            <tr>
              <Th>강사</Th>
              <Th>등급</Th>
              <Th>신규</Th>
              <Th>재등록</Th>
              <Th>체험</Th>
              <Th>매출</Th>
              <Th>출석완료</Th>
              <Th>취소</Th>
              <Th>노쇼</Th>
            </tr>
          </thead>
          <tbody>
            {data.trainers.length === 0 ? (
              <tr>
                <td colSpan={9} className="px-3 py-8 text-center text-[#8C8270]">
                  이번달 활동 데이터가 없습니다.
                </td>
              </tr>
            ) : (
              data.trainers.map((t) => (
                <tr
                  key={t.trainerMemberId}
                  className="border-t border-[#E8E0D0]/70 dark:border-zinc-800 bg-[#FEFCF7] dark:bg-zinc-900 hover:bg-[#FBF7EB] dark:hover:bg-zinc-900/60"
                >
                  <Td>
                    <Link
                      href={`/crm/stats/${t.trainerMemberId}`}
                      className="font-semibold text-[#2A251D] dark:text-zinc-100 hover:text-[#6B7B3A]"
                    >
                      {t.name}
                    </Link>
                  </Td>
                  <Td className="text-[#8C8270]">{ROLE_LABEL[t.role] ?? t.role}</Td>
                  <Td>{t.passes.new}건</Td>
                  <Td>{t.passes.renewal}건</Td>
                  <Td>{t.passes.trial}건</Td>
                  <Td className="font-semibold">{formatWon(t.passes.revenue)}원</Td>
                  <Td>{t.reservations.attended}회</Td>
                  <Td>
                    <Link
                      href={`/crm/stats/${t.trainerMemberId}?tab=cancel`}
                      className="text-[#6B7B3A] dark:text-[#A8B87A] hover:underline font-medium"
                    >
                      {t.reservations.cancelled}회
                    </Link>
                  </Td>
                  <Td className="text-red-600 dark:text-red-400">{t.reservations.noshow}회</Td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </section>

      {/* 강사별 월별 수업 진행 수 (12개월, 강사 선택) */}
      <TrainerSessionsChart />
      {/* 강사별 월별 매출 (12개월, 강사 선택) */}
      <TrainerRevenueChart />
    </>
  );
}

/* ─── 매출내역 탭 (기간별 결제 상품 리스트) ────────────────────────────── */

interface SalesListItem {
  date: string;
  member_name: string | null;
  product_name: string;
  category: string;
  amount_won: number;
  payment_method: string | null;
  registration_type: string | null;
  source: "ledger" | "issuance";
}
interface SalesListResp {
  ym: string;
  count: number;
  total: number;
  items: SalesListItem[];
}

type SalesPreset = "month" | "week" | "custom";

// KST 기준 오늘 YYYY-MM-DD
function kstToday(): string {
  return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}
function addDaysYmd(ymd: string, delta: number): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}
// preset → {from, to} (KST YYYY-MM-DD)
function salesRange(preset: SalesPreset, customFrom: string, customTo: string): { from: string; to: string } {
  const today = kstToday();
  if (preset === "week") {
    // 월요일 시작 ~ 일요일
    const d = new Date(`${today}T00:00:00Z`);
    const dow = d.getUTCDay(); // 0=일
    const toMon = (dow + 6) % 7;
    const from = addDaysYmd(today, -toMon);
    const to = addDaysYmd(from, 6);
    return { from, to };
  }
  if (preset === "custom") return { from: customFrom, to: customTo };
  // month (기본)
  const first = `${today.slice(0, 7)}-01`;
  const [y, m] = today.slice(0, 7).split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  return { from: first, to: last };
}

function SalesListTab() {
  const { getIdToken } = useAuth();
  const [preset, setPreset] = useState<SalesPreset>("month");
  const [customFrom, setCustomFrom] = useState(() => `${kstToday().slice(0, 7)}-01`);
  const [customTo, setCustomTo] = useState(() => kstToday());
  const [applied, setApplied] = useState(() => salesRange("month", "", ""));
  const [data, setData] = useState<SalesListResp | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const token = await getIdToken();
      if (!token) throw new Error("로그인 정보를 확인할 수 없습니다");
      const res = await fetch(`/api/crm/stats/sales-list?from=${applied.from}&to=${applied.to}`, {
        headers: { authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json?.error || "조회 실패");
      setData(json);
    } catch (e) {
      setError(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setLoading(false);
    }
  }, [getIdToken, applied]);

  useEffect(() => {
    load();
  }, [load]);

  // 프리셋 클릭 → 즉시 적용 (custom 은 [검색] 눌러야 적용)
  const pickPreset = (p: SalesPreset) => {
    setPreset(p);
    if (p !== "custom") setApplied(salesRange(p, customFrom, customTo));
  };
  const runCustom = () => {
    if (!customFrom || !customTo || customTo < customFrom) return;
    setApplied({ from: customFrom, to: customTo });
  };

  const exportCsv = () => {
    if (!data || !data.items.length) return;
    const rows: (string | number)[][] = [
      ["날짜", "회원", "상품", "구분", "등록", "결제수단", "금액"],
      ...data.items.map((it) => [
        kstDateHm(it.date),
        it.member_name ?? "",
        it.product_name,
        it.category,
        it.registration_type ?? "",
        it.payment_method ?? "",
        it.amount_won,
      ]),
      ["합계", "", "", "", "", "", data.total],
    ];
    downloadCsv(`매출내역_${applied.from}_${applied.to}`, rows);
  };

  const PRESETS: { key: SalesPreset; label: string }[] = [
    { key: "month", label: "이번달" },
    { key: "week", label: "이번주" },
    { key: "custom", label: "직접선택" },
  ];

  return (
    <div>
      {/* 기간 선택 */}
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <div className="inline-flex rounded-lg border border-[#E8E0D0] dark:border-zinc-700 overflow-hidden">
          {PRESETS.map((p) => (
            <ModeBtn key={p.key} active={preset === p.key} onClick={() => pickPreset(p.key)}>
              {p.label}
            </ModeBtn>
          ))}
        </div>
        {preset === "custom" && (
          <div className="inline-flex items-center gap-1">
            <input
              type="date"
              value={customFrom}
              max={customTo}
              onChange={(e) => setCustomFrom(e.target.value)}
              className="px-2 py-1.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 bg-[#FEFCF7] dark:bg-zinc-900 text-[13px] text-[#2A251D] dark:text-zinc-100"
            />
            <span className="text-[12px] text-[#A89B80]">~</span>
            <input
              type="date"
              value={customTo}
              min={customFrom}
              onChange={(e) => setCustomTo(e.target.value)}
              className="px-2 py-1.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 bg-[#FEFCF7] dark:bg-zinc-900 text-[13px] text-[#2A251D] dark:text-zinc-100"
            />
            <button
              type="button"
              onClick={runCustom}
              disabled={loading}
              className="px-3.5 py-1.5 rounded-lg text-[13px] font-semibold bg-[#6B7B3A] text-white hover:bg-[#5a6932] disabled:opacity-50"
            >
              검색
            </button>
          </div>
        )}
        <span className="text-[12px] text-[#A89B80] dark:text-zinc-500">
          {applied.from === applied.to ? applied.from : `${applied.from} ~ ${applied.to}`}
        </span>
        {data && data.items.length > 0 && (
          <button
            type="button"
            onClick={exportCsv}
            className="ml-auto px-3 py-1.5 rounded-lg text-[12.5px] font-medium border border-[#E8E0D0] dark:border-zinc-700 text-[#6B5D47] dark:text-zinc-300 bg-[#FEFCF7] dark:bg-zinc-900 hover:bg-[#F5F0E5] dark:hover:bg-zinc-800"
          >
            엑셀 다운로드
          </button>
        )}
      </div>

      {error && (
        <div className="mb-4 px-3 py-2 rounded-lg bg-red-50 dark:bg-red-950/40 text-[13px] text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      {/* 합계 요약 */}
      <div className="mb-3 flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <div className="text-[13px] text-[#6B5D47] dark:text-zinc-400">
          결제 건수 <span className="font-bold text-[#2A251D] dark:text-zinc-100">{data?.count ?? 0}</span>건
        </div>
        <div className="text-[13px] text-[#6B5D47] dark:text-zinc-400">
          합계{" "}
          <span className="font-bold text-[#6B7B3A] dark:text-[#A8B87A] tabular-nums">
            {formatWon(data?.total ?? 0)}
          </span>
        </div>
      </div>

      {loading ? (
        <div className="py-8 text-center text-[13px] text-[#8C8270]">불러오는 중…</div>
      ) : !data || data.items.length === 0 ? (
        <div className="px-4 py-10 text-center text-[13px] text-[#8C8270] border border-dashed border-[#E8E0D0] dark:border-zinc-700 rounded-xl">
          이 기간에 결제된 상품이 없습니다.
        </div>
      ) : (
        <div className="rounded-xl border border-[#E8E0D0] dark:border-zinc-800 bg-[#FEFCF7] dark:bg-zinc-900 overflow-x-auto">
          <table className="w-full text-[13px] min-w-[640px]">
            <thead>
              <tr className="border-b border-[#E8E0D0] dark:border-zinc-800 text-[#8C8270] dark:text-zinc-500 text-[12px]">
                <th className="py-2.5 pl-4 pr-2 text-left font-medium">날짜</th>
                <th className="py-2.5 px-2 text-left font-medium">회원</th>
                <th className="py-2.5 px-2 text-left font-medium">상품</th>
                <th className="py-2.5 px-2 text-left font-medium">구분</th>
                <th className="py-2.5 px-2 text-left font-medium">결제수단</th>
                <th className="py-2.5 pr-4 pl-2 text-right font-medium">금액</th>
              </tr>
            </thead>
            <tbody>
              {data.items.map((it, i) => (
                <tr
                  key={i}
                  className="border-b border-[#E8E0D0]/60 dark:border-zinc-800/70 last:border-0"
                >
                  <td className="py-2.5 pl-4 pr-2 whitespace-nowrap text-[#6B5D47] dark:text-zinc-400">
                    {kstDateHm(it.date)}
                  </td>
                  <td className="py-2.5 px-2 text-[#2A251D] dark:text-zinc-100">
                    {it.member_name ?? "—"}
                  </td>
                  <td className="py-2.5 px-2 text-[#2A251D] dark:text-zinc-100">
                    <span>{it.product_name}</span>
                    {it.registration_type && (
                      <span className="ml-1.5 px-1.5 py-0.5 rounded text-[10.5px] font-semibold bg-[#F5F0E5] text-[#8C8270] dark:bg-zinc-800 dark:text-zinc-400">
                        {it.registration_type}
                      </span>
                    )}
                  </td>
                  <td className="py-2.5 px-2">
                    <span
                      className={`px-1.5 py-0.5 rounded text-[11px] font-semibold ${CAT_BADGE[it.category] ?? "bg-[#F5F0E5] text-[#8C8270] dark:bg-zinc-800 dark:text-zinc-400"}`}
                    >
                      {it.category}
                    </span>
                  </td>
                  <td className="py-2.5 px-2 text-[#6B5D47] dark:text-zinc-400">
                    {it.payment_method ?? "—"}
                  </td>
                  <td className="py-2.5 pr-4 pl-2 text-right tabular-nums font-semibold text-[#2A251D] dark:text-zinc-100">
                    {formatWon(it.amount_won)}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="bg-[#FBF7EB] dark:bg-zinc-900/60 font-semibold">
                <td className="py-2.5 pl-4 pr-2 text-[#3A342A] dark:text-zinc-200" colSpan={5}>
                  합계 ({data.count}건)
                </td>
                <td className="py-2.5 pr-4 pl-2 text-right tabular-nums text-[#6B7B3A] dark:text-[#A8B87A]">
                  {formatWon(data.total)}
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
    </div>
  );
}

const CAT_BADGE: Record<string, string> = {
  회원권: "bg-[#6B7B3A]/10 text-[#6B7B3A] dark:bg-[#6B7B3A]/25 dark:text-[#A8B87A]",
  수강권: "bg-sky-100 text-sky-700 dark:bg-sky-950/40 dark:text-sky-300",
  운동복: "bg-amber-100 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300",
  락커: "bg-violet-100 text-violet-700 dark:bg-violet-950/40 dark:text-violet-300",
  기타: "bg-[#F5F0E5] text-[#8C8270] dark:bg-zinc-800 dark:text-zinc-400",
};

// ISO(또는 date) → KST "MM-DD HH:mm" (00:00 이면 날짜만)
function kstDateHm(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso.slice(0, 10);
  const k = new Date(d.getTime() + 9 * 3600 * 1000);
  const mm = String(k.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(k.getUTCDate()).padStart(2, "0");
  const hh = String(k.getUTCHours()).padStart(2, "0");
  const mi = String(k.getUTCMinutes()).padStart(2, "0");
  return hh === "00" && mi === "00" ? `${mm}-${dd}` : `${mm}-${dd} ${hh}:${mi}`;
}

/* ─── 센터 매출 탭 ────────────────────────────── */

interface PaymentBucket {
  cash: number;
  card: number;
  transfer: number;
  other: number;
}
interface RegBucket {
  new: number;
  renewal: number;
  unknown: number;
}
interface CenterRevenueResp {
  ym: string;
  total: number;
  total_ex_vat: number;
  vat_amount: number;
  counts: { memberships: number; passes: number };
  categories: {
    membership: number;
    pass: number;
    locker: number;
    goods: number;
    etc: number;
  };
  categories_ex_vat: {
    membership: number;
    pass: number;
    locker: number;
    goods: number;
    etc: number;
  };
  /** 집계에 쓰인 기간 (배포 전 캐시 응답 대비 optional) */
  period?: { from: string; to: string; is_range: boolean };
  potential_liability: number;
  potential_liability_ex_vat: number;
  potential_liability_vat: number;
  liability_breakdown: {
    membership: number;
    pass: number;
    notStarted: number;
    inProgress: number;
    /** 카드 표시용 (배포 전 캐시 응답 대비 optional) */
    membership_members?: number;
    membership_avg_per_member?: number;
    pass_members?: number;
    pass_sessions?: number;
  };
  /** 선택 기간 잠재부채 변동 (배포 전 캐시 응답 대비 optional) */
  liability_change?: {
    inflow: number;
    outflow: number;
    outflow_sessions: number;
    outflow_elapsed: number;
    net: number;
    consumed_sessions: number;
  };
  payment_totals: {
    total: PaymentBucket;
    membership: PaymentBucket;
    pass: PaymentBucket;
  };
  registration_totals: {
    total: RegBucket;
    membership: RegBucket;
    pass: RegBucket;
  };
}

function CenterTab({ rangeQs, canExcel = true }: { rangeQs: string; canExcel?: boolean }) {
  const { getIdToken } = useAuth();
  const [data, setData] = useState<CenterRevenueResp | null>(null);
  const [loading, setLoading] = useState(true);
  const [denied, setDenied] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const token = await getIdToken();
      if (!token) return;
      const res = await fetch(`/api/crm/stats/center-revenue?${rangeQs}`, {
        headers: { authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      const body = await res.json().catch(() => null);
      if (res.ok) {
        setData(body);
        setDenied(null);
      } else {
        // 🚨 권한 없음을 삼키면 매출이 전부 '0원' 으로 보여 오해한다
        setData(null);
        setDenied(body?.error || "센터 매출을 볼 권한이 없어요");
      }
    } finally {
      setLoading(false);
    }
  }, [getIdToken, rangeQs]);

  useEffect(() => {
    load();
  }, [load]);

  const cats: { key: keyof CenterRevenueResp["categories"]; label: string; href?: string }[] = [
    { key: "membership", label: "회원권 매출 (헬스·락커·운동복)", href: "/crm/memberships" },
    { key: "pass", label: "수강권 매출 (PT·레슨)", href: "/crm/passes" },
  ];

  const exportCsv = () => {
    if (!data) return;
    const rows: (string | number)[][] = [];
    rows.push(["항목", "부가세 포함(원)", "부가세 제외(원)"]);
    rows.push(["센터 매출 합계", data.total, data.total_ex_vat]);
    rows.push(["부가세", data.vat_amount, 0]);
    rows.push([]);
    rows.push(["카테고리별"]);
    for (const c of cats) {
      rows.push([c.label, data.categories[c.key] ?? 0, data.categories_ex_vat[c.key] ?? 0]);
    }
    rows.push([]);
    rows.push(["잠재부채(선수금)", data.potential_liability]);
    rows.push(["  회원권", data.liability_breakdown.membership]);
    rows.push(["  수강권", data.liability_breakdown.pass]);
    rows.push(["  미시작", data.liability_breakdown.notStarted]);
    rows.push(["  진행중", data.liability_breakdown.inProgress]);
    rows.push(["  회원권 대상 인원(명)", data.liability_breakdown.membership_members ?? 0]);
    rows.push(["  회원권 인당 평균", data.liability_breakdown.membership_avg_per_member ?? 0]);
    rows.push(["  수강권 대상 인원(명)", data.liability_breakdown.pass_members ?? 0]);
    rows.push(["  수강권 잔여 회차(회)", data.liability_breakdown.pass_sessions ?? 0]);
    if (data.liability_change) {
      rows.push(["  기간 유입(신규 결제)", data.liability_change.inflow]);
      rows.push(["  기간 소진(이용)", data.liability_change.outflow]);
      rows.push(["    수업 소진", data.liability_change.outflow_sessions]);
      rows.push(["    기간 경과", data.liability_change.outflow_elapsed]);
      rows.push(["  기간 순증감", data.liability_change.net]);
    }
    rows.push([]);
    rows.push(["결제수단별", "현금(원)", "카드(원)", "계좌이체(원)", "기타(원)"]);
    (
      [
        ["전체", data.payment_totals.total],
        ["회원권", data.payment_totals.membership],
        ["수강권", data.payment_totals.pass],
      ] as const
    ).forEach(([label, b]) => {
      rows.push([label, b.cash, b.card, b.transfer, b.other]);
    });
    rows.push([]);
    rows.push(["신규·재등록", "신규(원)", "재등록(원)", "미분류(원)"]);
    (
      [
        ["전체", data.registration_totals.total],
        ["회원권", data.registration_totals.membership],
        ["수강권", data.registration_totals.pass],
      ] as const
    ).forEach(([label, b]) => {
      rows.push([label, b.new, b.renewal, b.unknown]);
    });
    rows.push([]);
    rows.push(["이번달 활동 건수"]);
    rows.push(["회원권 발급 수", data.counts.memberships]);
    rows.push(["수강권 발급 수", data.counts.passes]);
    downloadCsv(`센터매출_${data.ym}`, rows);
  };

  if (loading) {
    return <div className="text-[13px] text-[#8C8270]">불러오는 중…</div>;
  }

  return (
    <>
      <div className="mb-3 flex justify-end">
        <button
          type="button"
          onClick={exportCsv}
          hidden={!canExcel}
          disabled={!data || !canExcel}
          className="px-3 py-1.5 rounded-lg border border-[#6B7B3A] text-[#6B7B3A] dark:border-[#A8B87A] dark:text-[#A8B87A] text-[12.5px] font-semibold hover:bg-[#6B7B3A]/5 disabled:opacity-50"
        >
          📥 엑셀 다운로드
        </button>
      </div>

      {denied && <CrmDeniedNotice message={denied} what="센터 매출" className="mb-4" />}

      {/* 요약 KPI 3종: 부가세 포함 매출 / 부가세 제외 실매출 / 잠재부채 */}
      {!denied && (
      <section className="grid grid-cols-1 md:grid-cols-3 gap-3 mb-4">
        <Kpi label="센터 매출 합계 (부가세 포함)" value={`${formatWon(data?.total ?? 0)}원`} accent />
        <Kpi
          label="실매출 (부가세 제외)"
          value={`${formatWon(data?.total_ex_vat ?? 0)}원`}
          sub={`부가세 ${formatWon(data?.vat_amount ?? 0)}원`}
        />
        <Kpi
          label="잠재부채 (선수금)"
          value={`${formatWon(data?.potential_liability ?? 0)}원`}
          tone="warn"
          sub={`미시작 ${formatWon(data?.liability_breakdown.notStarted ?? 0)}원 · 진행중 ${formatWon(data?.liability_breakdown.inProgress ?? 0)}원`}
        />
      </section>
      )}

      {/* 이번달 활동 건수 */}
      <section className="mb-5 px-4 py-2 rounded-xl border border-[#E8E0D0]/60 dark:border-zinc-800 bg-[#FBF7EB]/40 dark:bg-zinc-900/40 flex items-center justify-between">
        <span className="text-[12.5px] text-[#6B5D47] dark:text-zinc-400">
          이번달 활동
        </span>
        <span className="text-[13px] font-semibold text-[#3A342A] dark:text-zinc-200">
          {(data?.counts.memberships ?? 0) + (data?.counts.passes ?? 0)}건
          <span className="ml-2 text-[11.5px] font-normal text-[#8C8270]">
            (회원권 {data?.counts.memberships ?? 0}, 수강권 {data?.counts.passes ?? 0})
          </span>
        </span>
      </section>

      {/* 카테고리별 매출 */}
      <div className="mb-2 text-[12.5px] font-semibold text-[#3A342A] dark:text-zinc-200">
        카테고리별 매출
      </div>
      <section className="grid grid-cols-1 md:grid-cols-2 gap-3 mb-5">
        {cats.map((c) => {
          const v = data?.categories[c.key] ?? 0;
          const exVat = data?.categories_ex_vat[c.key] ?? 0;
          const tracked = c.key === "membership" || c.key === "pass";
          return (
            <div
              key={c.key}
              className="px-5 py-4 rounded-2xl border border-[#E8E0D0] dark:border-zinc-800 bg-[#FEFCF7] dark:bg-zinc-900"
            >
              <div className="text-[12.5px] text-[#A89B80] dark:text-zinc-500">{c.label}</div>
              <div
                className={`mt-1 text-[18px] font-bold ${tracked ? "text-[#6B7B3A] dark:text-[#A8B87A]" : "text-[#2A251D] dark:text-zinc-100"}`}
              >
                {formatWon(v)}원
              </div>
              {tracked && v > 0 && (
                <div className="mt-0.5 text-[11.5px] text-[#8C8270] dark:text-zinc-500">
                  부가세 제외 {formatWon(exVat)}원
                </div>
              )}
              <div className="mt-2 text-[11.5px] text-[#A89B80] dark:text-zinc-500">
                {tracked ? (
                  <>
                    이번달 발급 기준
                    {c.href && (
                      <>
                        {" "}
                        <a href={c.href} className="text-[#6B7B3A] dark:text-[#A8B87A] hover:underline">
                          상세 보기
                        </a>
                      </>
                    )}
                  </>
                ) : (
                  <>
                    매출 데이터 수집 기능을 준비 중이에요.
                    {c.href && (
                      <>
                        {" "}
                        <a href={c.href} className="text-[#6B7B3A] dark:text-[#A8B87A] hover:underline">
                          관련 페이지로 이동
                        </a>
                      </>
                    )}
                  </>
                )}
              </div>
            </div>
          );
        })}
      </section>

      {/* 결제수단별 매출 */}
      <div className="mb-2 text-[12.5px] font-semibold text-[#3A342A] dark:text-zinc-200">
        결제수단별 매출
      </div>
      <PaymentBreakdown data={data} />

      {/* 신규 / 재등록 매출 */}
      <div className="mt-4 mb-2 text-[12.5px] font-semibold text-[#3A342A] dark:text-zinc-200">
        신규 · 재등록 매출
      </div>
      <RegistrationBreakdown data={data} />

      {/* 부가세 (선택 기간 결제 기준) */}
      <div className="mt-4 mb-2 text-[12.5px] font-semibold text-[#3A342A] dark:text-zinc-200">
        부가세 (선택 기간 결제 기준)
      </div>
      <section className="mb-5 px-5 py-4 rounded-2xl border border-[#E8E0D0] dark:border-zinc-800 bg-[#FBF7EB]/50 dark:bg-zinc-900/60">
        <div className="text-[11.5px] text-[#A89B80]">부가세 (10%)</div>
        <div className="mt-0.5 text-[20px] font-bold text-[#B47B2A] dark:text-amber-300 tabular-nums">
          {formatWon(data?.vat_amount ?? 0)}원
        </div>
        <div className="mt-2.5 text-[11.5px] text-[#A89B80]">
          결제 시 “부가세 포함”으로 체크된 상품만 10%를 분리해 합산해요. 선택한 기간(월/직접 선택)에 결제된 건 기준이에요.
        </div>
      </section>

      {/* 잠재부채 상세 */}
      <div className="mb-2 text-[12.5px] font-semibold text-[#3A342A] dark:text-zinc-200">
        잠재부채 상세
      </div>
      <section className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <div className="px-5 py-4 rounded-2xl border border-[#E8E0D0] dark:border-zinc-800 bg-[#FEFCF7] dark:bg-zinc-900">
          <div className="text-[12.5px] text-[#A89B80]">회원권 잠재부채 (헬스·락커·운동복)</div>
          <div className="mt-1 text-[18px] font-bold text-[#B47B2A] dark:text-amber-300">
            {formatWon(data?.liability_breakdown.membership ?? 0)}원
          </div>
          {(data?.liability_breakdown.membership_members ?? 0) > 0 && (
            <div className="mt-2 flex items-center gap-2 flex-wrap">
              <span className="px-2 py-1 rounded-lg bg-[#FBF7EB] dark:bg-zinc-950/50 border border-[#E8E0D0]/70 dark:border-zinc-800 text-[12px] text-[#6B5D47] dark:text-zinc-300">
                대상 <strong className="text-[#3A342A] dark:text-zinc-100 tabular-nums">
                  {(data?.liability_breakdown.membership_members ?? 0).toLocaleString()}명
                </strong>
              </span>
              <span className="px-2 py-1 rounded-lg bg-[#FBF7EB] dark:bg-zinc-950/50 border border-[#E8E0D0]/70 dark:border-zinc-800 text-[12px] text-[#6B5D47] dark:text-zinc-300">
                인당 평균 <strong className="text-[#3A342A] dark:text-zinc-100 tabular-nums">
                  {formatWon(data?.liability_breakdown.membership_avg_per_member ?? 0)}원
                </strong>
              </span>
            </div>
          )}
          <div className="mt-2 text-[11.5px] text-[#A89B80]">
            아직 이용하지 않은 회원권 금액 (일할 계산) · 인당 평균은 중도 환불 시 1인 평균 예상액이에요
          </div>
        </div>
        <div className="px-5 py-4 rounded-2xl border border-[#E8E0D0] dark:border-zinc-800 bg-[#FEFCF7] dark:bg-zinc-900">
          <div className="text-[12.5px] text-[#A89B80]">수강권 잠재부채 (PT·레슨)</div>
          <div className="mt-1 text-[18px] font-bold text-[#B47B2A] dark:text-amber-300">
            {formatWon(data?.liability_breakdown.pass ?? 0)}원
          </div>
          {(data?.liability_breakdown.pass_members ?? 0) > 0 && (
            <div className="mt-2 flex items-center gap-2 flex-wrap">
              <span className="px-2 py-1 rounded-lg bg-[#FBF7EB] dark:bg-zinc-950/50 border border-[#E8E0D0]/70 dark:border-zinc-800 text-[12px] text-[#6B5D47] dark:text-zinc-300">
                잔여 <strong className="text-[#3A342A] dark:text-zinc-100 tabular-nums">
                  {(data?.liability_breakdown.pass_sessions ?? 0).toLocaleString()}회
                </strong>
              </span>
              <span className="px-2 py-1 rounded-lg bg-[#FBF7EB] dark:bg-zinc-950/50 border border-[#E8E0D0]/70 dark:border-zinc-800 text-[12px] text-[#6B5D47] dark:text-zinc-300">
                대상 <strong className="text-[#3A342A] dark:text-zinc-100 tabular-nums">
                  {(data?.liability_breakdown.pass_members ?? 0).toLocaleString()}명
                </strong>
              </span>
            </div>
          )}
          <div className="mt-2 text-[11.5px] text-[#A89B80]">
            남은 회차 × 회당 단가 (미시작 건은 전액)
          </div>
        </div>
      </section>

      {/* 기간 중 잠재부채 증감 — 총액이 왜 제자리인지(유입 vs 소진) 보여준다 */}
      {data?.liability_change && (
        <section className="mt-3 px-5 py-4 rounded-2xl border border-[#E8E0D0] dark:border-zinc-800 bg-[#FEFCF7] dark:bg-zinc-900">
          <div className="flex items-baseline justify-between gap-2 flex-wrap">
            <div className="text-[12.5px] font-semibold text-[#3A342A] dark:text-zinc-200">
              {liabilityPeriodLabel(data)} 잠재부채 변동
            </div>
            <div className="text-[11.5px] text-[#A89B80]">신규 결제로 쌓인 금액 vs 이용으로 빠진 금액</div>
          </div>
          <div className="mt-3 grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <div className="px-4 py-3 rounded-xl bg-[#FBF7EB]/70 dark:bg-zinc-950/40 border border-[#E8E0D0]/70 dark:border-zinc-800">
              <div className="text-[11.5px] text-[#A89B80]">유입 (신규 결제)</div>
              <div className="mt-0.5 text-[17px] font-bold text-[#B47B2A] dark:text-amber-300 tabular-nums">
                +{formatWon(data.liability_change.inflow)}원
              </div>
            </div>
            <div className="px-4 py-3 rounded-xl bg-[#FBF7EB]/70 dark:bg-zinc-950/40 border border-[#E8E0D0]/70 dark:border-zinc-800">
              <div className="text-[11.5px] text-[#A89B80]">소진 (이용)</div>
              <div className="mt-0.5 text-[17px] font-bold text-[#6B7B3A] dark:text-[#A8B87A] tabular-nums">
                −{formatWon(data.liability_change.outflow)}원
              </div>
              {/* 상품군별 소진 — 회원권(기간 경과) / 수강권(수업 소진) */}
              <div className="mt-1.5 space-y-1">
                <div className="flex items-baseline justify-between gap-2 text-[11.5px]">
                  <span className="text-[#6B5D47] dark:text-zinc-400">
                    회원권 <span className="text-[#A89B80]">(헬스·락커·운동복 기간 경과)</span>
                  </span>
                  <span className="font-semibold text-[#3A342A] dark:text-zinc-200 tabular-nums shrink-0">
                    {formatWon(data.liability_change.outflow_elapsed)}원
                  </span>
                </div>
                <div className="flex items-baseline justify-between gap-2 text-[11.5px]">
                  <span className="text-[#6B5D47] dark:text-zinc-400">
                    수강권 <span className="text-[#A89B80]">(수업 {data.liability_change.consumed_sessions}회 소진)</span>
                  </span>
                  <span className="font-semibold text-[#3A342A] dark:text-zinc-200 tabular-nums shrink-0">
                    {formatWon(data.liability_change.outflow_sessions)}원
                  </span>
                </div>
              </div>
            </div>
            <div className="px-4 py-3 rounded-xl bg-[#FBF7EB]/70 dark:bg-zinc-950/40 border border-[#E8E0D0]/70 dark:border-zinc-800">
              <div className="text-[11.5px] text-[#A89B80]">순증감</div>
              <div
                className={`mt-0.5 text-[17px] font-bold tabular-nums ${
                  data.liability_change.net > 0
                    ? "text-[#B47B2A] dark:text-amber-300"
                    : data.liability_change.net < 0
                      ? "text-[#6B7B3A] dark:text-[#A8B87A]"
                      : "text-[#3A342A] dark:text-zinc-100"
                }`}
              >
                {data.liability_change.net > 0 ? "+" : data.liability_change.net < 0 ? "−" : ""}
                {formatWon(Math.abs(data.liability_change.net))}원
              </div>
              <div className="mt-1 text-[11px] text-[#8C8270] dark:text-zinc-500">
                {data.liability_change.net > 0
                  ? "판 금액이 더 많아 부채가 늘었어요"
                  : data.liability_change.net < 0
                    ? "이용분이 더 많아 부채가 줄었어요"
                    : "변동 없음"}
              </div>
            </div>
          </div>
        </section>
      )}

      <div className="mt-3 px-4 py-3 rounded-xl bg-[#FBF7EB]/60 dark:bg-zinc-900/40 text-[11.5px] text-[#6B5D47] dark:text-zinc-400 leading-relaxed">
        💡 <strong>잠재부채</strong>는 회원이 결제했으나 아직 이용하지 않은 금액이에요. 예) 7월에 60만원 PT 10회를 결제하고 8월부터 시작한다면, 오늘 시점 잠재부채는 60만원. 진행 중인 상품은 남은 일수/횟수 비율로 계산해요.
        <br />
        💡 <strong>총액은 잔액(스톡)</strong>이라 수업을 해도 그만큼 새 결제가 쌓이면 제자리로 보여요. 실제로 얼마나 빠지고 채워졌는지는 위 &lsquo;{liabilityPeriodLabel(data)} 잠재부채 변동&rsquo;에서 확인하세요. (환불분 제외 참고치)
        <br />
        💡 <strong>부가세</strong>는 결제 시 상품에 &quot;부가세 포함&quot; 옵션을 체크한 건만 10% 를 제외한 실매출로 환산해요.
      </div>
    </>
  );
}

/* ─── 결제수단·등록타입 브레이크다운 컴포넌트 ────────────── */

function PaymentBreakdown({ data }: { data: CenterRevenueResp | null }) {
  const rows: {
    label: string;
    bucket: PaymentBucket | undefined;
    tone?: "membership" | "pass";
  }[] = [
    { label: "전체 매출", bucket: data?.payment_totals.total },
    { label: "회원권 매출", bucket: data?.payment_totals.membership, tone: "membership" },
    { label: "수강권 매출", bucket: data?.payment_totals.pass, tone: "pass" },
  ];
  return (
    <section className="overflow-x-auto -mx-2 px-2 rounded-2xl border border-[#E8E0D0] dark:border-zinc-800 bg-[#FEFCF7] dark:bg-zinc-900">
      <table className="w-full text-[13px] min-w-[520px]">
        <thead className="text-[#8C8270] dark:text-zinc-500 border-b border-[#E8E0D0] dark:border-zinc-800">
          <tr>
            <th className="text-left py-2 pl-4 pr-2 font-semibold">구분</th>
            <th className="text-right py-2 px-2 font-semibold">현금</th>
            <th className="text-right py-2 px-2 font-semibold">카드</th>
            <th className="text-right py-2 px-2 font-semibold">계좌이체</th>
            <th className="text-right py-2 pr-4 pl-2 font-semibold">기타</th>
          </tr>
        </thead>
        <tbody className="text-[#2A251D] dark:text-zinc-200">
          {rows.map((r) => (
            <tr
              key={r.label}
              className="border-b border-[#E8E0D0]/50 dark:border-zinc-800/70 last:border-b-0"
            >
              <td className="py-2 pl-4 pr-2 font-semibold">{r.label}</td>
              <td className="py-2 px-2 text-right tabular-nums">
                {formatWon(r.bucket?.cash ?? 0)}원
              </td>
              <td className="py-2 px-2 text-right tabular-nums">
                {formatWon(r.bucket?.card ?? 0)}원
              </td>
              <td className="py-2 px-2 text-right tabular-nums text-[#8C8270]">
                {formatWon(r.bucket?.transfer ?? 0)}원
              </td>
              <td className="py-2 pr-4 pl-2 text-right tabular-nums text-[#8C8270]">
                {formatWon(r.bucket?.other ?? 0)}원
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="px-4 py-2 text-[11px] text-[#A89B80]">
        발급 시 고른 결제수단(현금·카드·계좌) 기준이에요. 기타 = 그 외 수단(상품권·포인트 등)과 결제채널이 확인되지 않는 원장 건.
      </div>
    </section>
  );
}

/** 잠재부채 변동 카드 제목 — 상단에서 고른 기간을 그대로 반영 */
function liabilityPeriodLabel(data: CenterRevenueResp | null): string {
  const p = data?.period;
  if (!p) return "이번달";
  const thisMonth = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 7);
  if (!p.is_range) {
    const ym = p.from.slice(0, 7);
    if (ym === thisMonth) return "이번달";
    const [y, m] = ym.split("-");
    return `${y}년 ${Number(m)}월`;
  }
  // 연/직접 선택 — 한 해 전체면 'YYYY년', 아니면 기간 그대로
  if (p.from.endsWith("-01-01") && p.to.endsWith("-12-31") && p.from.slice(0, 4) === p.to.slice(0, 4)) {
    return `${p.from.slice(0, 4)}년`;
  }
  return `${p.from} ~ ${p.to}`;
}

/** 버킷 내 신규/재등록 비중(%) */
function regPct(bucket: RegBucket | undefined, key: "new" | "renewal"): number {
  const sum = (bucket?.new ?? 0) + (bucket?.renewal ?? 0) + (bucket?.unknown ?? 0);
  if (sum <= 0) return 0;
  return Math.round(((bucket?.[key] ?? 0) / sum) * 100);
}

/** 신규/재등록 비중 한 줄 — 상품군별로 각각 표시 */
function RegRatioRow({ label, bucket }: { label: string; bucket: RegBucket | undefined }) {
  const sum = (bucket?.new ?? 0) + (bucket?.renewal ?? 0) + (bucket?.unknown ?? 0);
  const pctNew = sum > 0 ? Math.round(((bucket?.new ?? 0) / sum) * 100) : 0;
  const pctRe = sum > 0 ? Math.round(((bucket?.renewal ?? 0) / sum) * 100) : 0;
  return (
    <div>
      <div className="flex items-baseline justify-between gap-2 text-[11.5px]">
        <span className="text-[#6B5D47] dark:text-zinc-400 font-medium">{label}</span>
        <span className="text-[#A89B80] shrink-0">
          {sum > 0 ? (
            <>
              <strong className="text-[#6B7B3A] dark:text-[#A8B87A]">신규 {pctNew}%</strong>
              <span className="mx-1">·</span>
              <strong className="text-[#B47B2A] dark:text-amber-300">재등록 {pctRe}%</strong>
            </>
          ) : (
            "매출 없음"
          )}
        </span>
      </div>
      <div className="mt-1 h-2 rounded-full bg-[#EFE7D5] dark:bg-zinc-800 overflow-hidden flex">
        <div
          className="h-full bg-[#6B7B3A]"
          style={{ width: `${pctNew}%` }}
          title={`신규 ${pctNew}% (${formatWon(bucket?.new ?? 0)}원)`}
        />
        <div
          className="h-full bg-[#B47B2A]"
          style={{ width: `${pctRe}%` }}
          title={`재등록 ${pctRe}% (${formatWon(bucket?.renewal ?? 0)}원)`}
        />
      </div>
    </div>
  );
}

function RegistrationBreakdown({ data }: { data: CenterRevenueResp | null }) {
  const total = data?.registration_totals.total;
  const rows: { label: string; bucket: RegBucket | undefined; accent: boolean }[] = [
    { label: "전체 매출", bucket: total, accent: true },
    { label: "회원권 매출", bucket: data?.registration_totals.membership, accent: false },
    { label: "수강권 매출 (PT·레슨)", bucket: data?.registration_totals.pass, accent: false },
  ];
  return (
    <section className="rounded-2xl border border-[#E8E0D0] dark:border-zinc-800 bg-[#FEFCF7] dark:bg-zinc-900 overflow-hidden">
      {/* 요약 바 — 전체 / 회원권 / 수강권 각각의 신규·재등록 비중 */}
      <div className="px-4 pt-3 pb-2.5 space-y-2.5">
        <RegRatioRow label="전체" bucket={total} />
        <RegRatioRow label="회원권 (헬스·락커·운동복)" bucket={data?.registration_totals.membership} />
        <RegRatioRow label="수강권 (PT·레슨)" bucket={data?.registration_totals.pass} />
      </div>

      <div className="overflow-x-auto -mx-2 px-2">
        <table className="w-full text-[13px] min-w-[520px]">
          <thead className="text-[#8C8270] dark:text-zinc-500 border-b border-[#E8E0D0] dark:border-zinc-800">
            <tr>
              <th className="text-left py-2 pl-4 pr-2 font-semibold">구분</th>
              <th className="text-right py-2 px-2 font-semibold">신규</th>
              <th className="text-right py-2 px-2 font-semibold">재등록</th>
              <th className="text-right py-2 pr-4 pl-2 font-semibold">미분류</th>
            </tr>
          </thead>
          <tbody className="text-[#2A251D] dark:text-zinc-200">
            {rows.map((r) => (
              <tr
                key={r.label}
                className={`border-b border-[#E8E0D0]/50 dark:border-zinc-800/70 last:border-b-0 ${r.accent ? "bg-[#FBF7EB]/40 dark:bg-zinc-900/60" : ""}`}
              >
                <td className="py-2 pl-4 pr-2 font-semibold">{r.label}</td>
                <td className="py-2 px-2 text-right tabular-nums text-[#6B7B3A] dark:text-[#A8B87A]">
                  {formatWon(r.bucket?.new ?? 0)}원
                  <span className="block text-[10.5px] text-[#A89B80] font-medium">
                    {regPct(r.bucket, "new")}%
                  </span>
                </td>
                <td className="py-2 px-2 text-right tabular-nums text-[#B47B2A] dark:text-amber-300">
                  {formatWon(r.bucket?.renewal ?? 0)}원
                  <span className="block text-[10.5px] text-[#A89B80] font-medium">
                    {regPct(r.bucket, "renewal")}%
                  </span>
                </td>
                <td className="py-2 pr-4 pl-2 text-right tabular-nums text-[#8C8270]">
                  {formatWon(r.bucket?.unknown ?? 0)}원
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="px-4 py-2 text-[11px] text-[#A89B80]">
        &lsquo;미분류&rsquo; = 결제 원장에 등록타입이 남아있지 않은 legacy/자동유입 건. 신규+재등록 합계와 총 매출의 차이만큼 표시돼요.
      </div>
    </section>
  );
}

/* ─── 정산 탭 ────────────────────────────── */

interface SettlementResp {
  ym: string;
  months: string[];
  months_in_period: number;
  total_revenue: number;
  refund_total?: number;
  total_ex_vat: number;
  vat_amount: number;
  fixed_monthly: number;
  fixed_total: number;
  salary_total: number;
  total_expense?: number;
  staff_breakdown: { id: number; name: string; base: number; commission: number; bonus?: number; cash?: number; total: number }[];
  additional_total: number;
  additional_income_total?: number;
  net_profit: number;
  output_vat?: number;
  input_vat?: number;
  vat_payable?: number;
  card_sales?: number;
  card_fee_percent?: number;
  card_fee?: number;
  labor_ratio?: number | null;
  expense_ratio?: number | null;
  net_margin?: number | null;
}

interface AdditionalExpense {
  id: number;
  ym: string;
  label: string;
  amount_won: number;
  vat_deductible?: boolean;
  memo: string | null;
}

function SettlementTab({
  rangeQs,
  defaultYm,
  periodMonths,
}: {
  rangeQs: string;
  defaultYm: string;
  /** 상단에서 고른 정산 기간에 포함된 월 목록 — 추가 지출·수입도 이 기준을 따른다 */
  periodMonths: string[];
}) {
  const { getIdToken } = useAuth();
  const [data, setData] = useState<SettlementResp | null>(null);
  const [loading, setLoading] = useState(true);

  // 추가 지출·수입은 별도 월 선택 없이 상단 정산 기간을 그대로 사용한다.
  //   목록 = 기간 전체 / 새로 등록하는 건 = 기간의 마지막 달에 귀속
  const ledgerMonths = periodMonths.length > 0 ? periodMonths : [defaultYm];
  const entryYm = ledgerMonths[ledgerMonths.length - 1];
  const multiMonthLedger = ledgerMonths.length > 1;
  const ledgerRangeText = multiMonthLedger
    ? `${ledgerMonths[0]} ~ ${ledgerMonths[ledgerMonths.length - 1]}`
    : entryYm;
  const ledgerMonthsKey = ledgerMonths.join(",");
  const [addList, setAddList] = useState<AdditionalExpense[]>([]);
  const [nLabel, setNLabel] = useState("");
  const [nAmount, setNAmount] = useState("");
  const [nMemo, setNMemo] = useState("");
  const [nVat, setNVat] = useState(false);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState("");
  const [editingId, setEditingId] = useState<number | null>(null);
  const [eLabel, setELabel] = useState("");
  const [eAmount, setEAmount] = useState("");
  const [eMemo, setEMemo] = useState("");
  const [eVat, setEVat] = useState(false);

  const loadSettlement = useCallback(async () => {
    try {
      const token = await getIdToken();
      if (!token) return;
      const res = await fetch(`/api/crm/stats/settlement?${rangeQs}`, {
        headers: { authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      if (res.ok) setData(await res.json());
    } finally {
      setLoading(false);
    }
  }, [getIdToken, rangeQs]);

  const loadAddList = useCallback(async () => {
    const token = await getIdToken();
    if (!token) return;
    const res = await fetch(`/api/crm/additional-expenses?months=${ledgerMonthsKey}`, {
      headers: { authorization: `Bearer ${token}` },
      cache: "no-store",
    });
    if (res.ok) {
      const j = await res.json();
      setAddList(j.items ?? []);
    }
  }, [getIdToken, ledgerMonthsKey]);

  useEffect(() => {
    loadSettlement();
  }, [loadSettlement]);

  // 분기 부가세 집계 — 선택한 월이 속한 분기 전체
  const [quarterData, setQuarterData] = useState<SettlementResp | null>(null);
  const quarterKey = (() => {
    const [yy, mm] = defaultYm.split("-").map(Number);
    return yy && mm ? `${yy}-Q${Math.ceil(mm / 3)}` : null;
  })();
  useEffect(() => {
    if (!quarterKey) return;
    let cancelled = false;
    (async () => {
      const token = await getIdToken();
      if (!token) return;
      const res = await fetch(`/api/crm/stats/settlement?quarter=${quarterKey}`, {
        headers: { authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      if (res.ok && !cancelled) setQuarterData(await res.json());
    })();
    return () => {
      cancelled = true;
    };
  }, [getIdToken, quarterKey]);
  useEffect(() => {
    loadAddList();
  }, [loadAddList]);

  const add = async () => {
    setError("");
    const label = nLabel.trim();
    if (!label) return setError("내용을 입력해 주세요");
    setAdding(true);
    try {
      const token = await getIdToken();
      const res = await fetch("/api/crm/additional-expenses", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ ym: entryYm, label, amount_won: parseWon(nAmount), memo: nMemo.trim() || null, vat_deductible: nVat }),
      });
      const j = await res.json();
      if (!res.ok) throw new Error(j?.error || "추가 실패");
      setNLabel("");
      setNAmount("");
      setNMemo("");
      setNVat(false);
      loadAddList();
      loadSettlement();
    } catch (e) {
      setError(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setAdding(false);
    }
  };

  const startEdit = (x: AdditionalExpense) => {
    setEditingId(x.id);
    setELabel(x.label);
    setEAmount(String(x.amount_won ?? 0));
    setEMemo(x.memo ?? "");
    setEVat(x.vat_deductible === true);
  };
  const saveEdit = async () => {
    if (!editingId) return;
    const label = eLabel.trim();
    if (!label) return setError("내용을 입력해 주세요");
    const token = await getIdToken();
    const res = await fetch(`/api/crm/additional-expenses/${editingId}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ label, amount_won: parseWon(eAmount), memo: eMemo.trim() || null, vat_deductible: eVat }),
    });
    if (res.ok) {
      setEditingId(null);
      loadAddList();
      loadSettlement();
    }
  };
  const remove = async (id: number) => {
    if (!window.confirm("이 추가 지출을 삭제할까요?")) return;
    const token = await getIdToken();
    const res = await fetch(`/api/crm/additional-expenses/${id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    });
    if (res.ok) {
      loadAddList();
      loadSettlement();
    }
  };

  if (loading) {
    return <div className="text-[13px] text-[#8C8270]">불러오는 중…</div>;
  }

  const multiMonth = (data?.months_in_period ?? 1) > 1;
  const net = data?.net_profit ?? 0;
  // 원그래프는 매출이 있고 순이익이 양수일 때만 (음수는 원의 조각으로 나타낼 수 없다)
  const showDonut =
    !!data &&
    data.total_revenue > 0 &&
    (data.net_margin ?? 0) > 0 &&
    data.expense_ratio != null &&
    data.labor_ratio != null;

  return (
    <>
      {/* 순이익 카드 — 오른쪽 원그래프(순이익·인건비·그 외 지출). 순이익이 0 이하면 원그래프 대신 비율 칩 */}
      <section className="mb-4 px-5 py-5 rounded-2xl border-2 border-[#6B7B3A]/40 bg-[#6B7B3A]/5 dark:bg-[#6B7B3A]/10">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <div className="text-[12.5px] text-[#6B5D47] dark:text-zinc-400">순이익</div>
            <div className={`mt-1 text-[26px] font-bold tabular-nums ${net < 0 ? "text-red-600 dark:text-red-400" : "text-[#3A342A] dark:text-zinc-100"}`}>
              {formatWon(net)}원
            </div>
            {multiMonth && (
              <div className="mt-1 text-[11.5px] text-[#A89B80]">
                선택 기간 {data?.months_in_period}개월 합산 (고정지출·직원 고정급은 개월수만큼 반영)
              </div>
            )}
            {data && data.total_revenue > 0 && !showDonut && (
              <div className="mt-3 flex flex-wrap gap-1.5">
                <RatioChip label="순이익률" value={data.net_margin} />
                <RatioChip label="매출 대비 지출" value={data.expense_ratio} />
                <RatioChip label="인건비 비중" value={data.labor_ratio} />
              </div>
            )}
          </div>
          {data && showDonut && (
            <ProfitDonut
              netMargin={data.net_margin ?? 0}
              expenseRatio={data.expense_ratio ?? 0}
              laborRatio={data.labor_ratio ?? 0}
              netProfitWon={net}
              laborWon={data.salary_total}
              otherExpenseWon={Math.max(0, (data.total_expense ?? 0) - data.salary_total)}
            />
          )}
        </div>
      </section>

      {/* 계산 상세 */}
      <section className="mb-5 rounded-2xl border border-[#E8E0D0] dark:border-zinc-800 bg-[#FEFCF7] dark:bg-zinc-900 overflow-hidden">
        <SettleRow
          label="총 매출 (부가세 포함)"
          value={data?.total_revenue ?? 0}
          sub={
            (data?.refund_total ?? 0) > 0
              ? `이 기간 환불 ${formatWon(data?.refund_total ?? 0)}원이 이미 차감된 금액이에요`
              : undefined
          }
          sign=""
          strong
        />
        <SettleRow label="− 고정 지출" value={-(data?.fixed_total ?? 0)} sub={multiMonth ? `월 평균 ${formatWon(data?.fixed_monthly ?? 0)}원 · ${data?.months_in_period}개월 합계 (등록·종료 시점 반영)` : undefined} />
        <SettleRow
          label="− 부가세 (납부 예상)"
          value={-(data?.vat_payable ?? data?.vat_amount ?? 0)}
          sub={`매출세액 ${formatWon(data?.output_vat ?? data?.vat_amount ?? 0)}원 − 매입세액 ${formatWon(data?.input_vat ?? 0)}원`}
        />
        <SettleRow
          label="− 카드 수수료"
          value={-(data?.card_fee ?? 0)}
          sub={
            (data?.card_fee_percent ?? 0) > 0
              ? `카드 매출 ${formatWon(data?.card_sales ?? 0)}원 × ${data?.card_fee_percent}%`
              : "수수료율 미설정 — 설정 › 고정 지출에서 입력하면 반영돼요"
          }
        />
        <SettleRow
          label="− 직원 급여"
          value={-(data?.salary_total ?? 0)}
          sub={`고정급 + 수업료(정산)${data && data.total_revenue > 0 ? ` · 매출 대비 ${ratioText(data.labor_ratio)}` : ""}`}
        />
        <SettleRow label="− 추가 지출" value={-(data?.additional_total ?? 0)} />
        <SettleRow label="+ 추가 수입" value={data?.additional_income_total ?? 0} />
        <div className="flex items-center justify-between px-5 py-3.5 bg-[#6B7B3A]/8 dark:bg-[#6B7B3A]/15 border-t border-[#6B7B3A]/25">
          <span className="text-[13.5px] font-bold text-[#3A342A] dark:text-zinc-100">= 순이익</span>
          <span className={`text-[16px] font-bold tabular-nums ${net < 0 ? "text-red-600 dark:text-red-400" : "text-[#6B7B3A] dark:text-[#A8B87A]"}`}>
            {formatWon(net)}원
          </span>
        </div>
      </section>

      {/* 분기 부가세 */}
      {quarterData && quarterKey && (
        <section className="mb-5 overflow-hidden rounded-2xl border border-[#5A8BB0]/30 bg-[#5A8BB0]/[0.05] dark:bg-[#5A8BB0]/10">
          <div className="flex flex-wrap items-baseline justify-between gap-2 px-5 pb-2 pt-4">
            <div className="text-[13px] font-bold text-[#2A251D] dark:text-zinc-100">
              {quarterKey.replace("-Q", "년 ")}분기 부가세{" "}
              <span className="font-normal text-[#8C8270]">(분기 전체 집계)</span>
            </div>
            <div className="text-[11.5px] text-[#487596] dark:text-[#8FB7D4]">{vatDeadlineText(quarterKey)}</div>
          </div>
          <SettleRow
            label="매출세액"
            value={quarterData.output_vat ?? quarterData.vat_amount}
            sub={`부가세 포함 매출 ${formatWon(quarterData.total_revenue)}원 ÷ 11`}
          />
          <SettleRow label="− 매입세액" value={-(quarterData.input_vat ?? 0)} sub="세금계산서 받은 고정·추가 지출 ÷ 11" />
          <div className="flex items-center justify-between border-t border-[#5A8BB0]/20 bg-[#5A8BB0]/10 px-5 py-3">
            <span className="text-[13px] font-bold text-[#2A251D] dark:text-zinc-100">= 납부 예상 세액</span>
            <span className="text-[15px] font-bold tabular-nums text-[#487596] dark:text-[#8FB7D4]">
              {formatWon(quarterData.vat_payable ?? quarterData.vat_amount)}원
            </span>
          </div>
          <div className="px-5 py-2.5 text-[11px] leading-relaxed text-[#8C8270] dark:text-zinc-500">
            참고용 추정치예요. 이 분기 카드 매출 {formatWon(quarterData.card_sales ?? 0)}원. 매입세액은 여기 등록한 지출
            기준이라 실제 세금계산서와 다를 수 있고, 과세 유형(간이·법인)에 따라 신고 방식이 달라요. 신고 전 세무사
            확인을 권장해요.
          </div>
        </section>
      )}

      {/* 직원 급여 총 지출 */}
      {(data?.staff_breakdown.length ?? 0) > 0 && (
        <>
          <div className="mb-2 text-[12.5px] font-semibold text-[#3A342A] dark:text-zinc-200">
            직원 급여 총 지출
            <span className="ml-2 font-bold tabular-nums text-[#6B7B3A] dark:text-[#A8B87A]">총 {formatWon(data?.salary_total ?? 0)}원</span>
          </div>
          <section className="mb-5 rounded-2xl border border-[#E8E0D0] dark:border-zinc-800 bg-[#FEFCF7] dark:bg-zinc-900 overflow-hidden">
            {data?.staff_breakdown.map((s) => (
              <div key={s.id} className="flex items-center justify-between px-5 py-2.5 border-b border-[#E8E0D0]/50 dark:border-zinc-800/50 last:border-0">
                <span className="text-[13px] text-[#3A342A] dark:text-zinc-300">{s.name}</span>
                <span className="text-[12px] text-[#A89B80] tabular-nums">
                  고정 {formatWon(s.base)} + 수업료 {formatWon(s.commission)}
                  {!!s.bonus && s.bonus > 0 && ` + 성과급 ${formatWon(s.bonus)}`}
                  {!!s.cash && s.cash > 0 && ` + 현금 ${formatWon(s.cash)}`} ={" "}
                  <strong className="text-[#3A342A] dark:text-zinc-200 text-[13px]">{formatWon(s.total)}원</strong>
                </span>
              </div>
            ))}
          </section>
        </>
      )}

      {/* 추가 지출 내역 */}
      <div className="mb-2 flex items-center justify-between gap-2 flex-wrap">
        <span className="text-[12.5px] font-semibold text-[#3A342A] dark:text-zinc-200">
          추가 지출 내역
          <span className="ml-2 font-bold tabular-nums text-[#6B7B3A] dark:text-[#A8B87A]">총 {formatWon(addList.reduce((sum, x) => sum + (x.amount_won ?? 0), 0))}원</span>
        </span>
        <span className="text-[11.5px] text-[#A89B80]">
          {ledgerRangeText}
          {multiMonthLedger && ` · 새 항목은 ${entryYm}에 등록`}
        </span>
      </div>
      <section className="rounded-2xl border border-[#E8E0D0] dark:border-zinc-800 bg-[#FEFCF7] dark:bg-zinc-900 p-3.5 space-y-2.5">
        {/* 입력 */}
        <div className="flex flex-wrap gap-2">
          <input
            className="flex-1 min-w-[140px] px-3 py-2 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 bg-white dark:bg-zinc-950 text-[13px]"
            value={nLabel}
            onChange={(e) => setNLabel(e.target.value.slice(0, 40))}
            placeholder="내용 (예: 에어컨 수리)"
            maxLength={40}
          />
          <input
            className="w-[130px] px-3 py-2 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 bg-white dark:bg-zinc-950 text-[13px] text-right"
            value={nAmount ? formatWon(parseWon(nAmount)) : ""}
            onChange={(e) => setNAmount(e.target.value)}
            inputMode="numeric"
            placeholder="금액(원)"
          />
          <input
            className="w-[150px] px-3 py-2 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 bg-white dark:bg-zinc-950 text-[13px]"
            value={nMemo}
            onChange={(e) => setNMemo(e.target.value.slice(0, 100))}
            placeholder="메모 (선택)"
            maxLength={100}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                add();
              }
            }}
          />
          <button
            onClick={add}
            disabled={adding || !nLabel.trim()}
            className="px-4 py-2 rounded-lg bg-[#6B7B3A] text-white text-[13px] font-semibold hover:bg-[#5a6932] disabled:opacity-60 whitespace-nowrap"
          >
            {adding ? "…" : "+ 추가"}
          </button>
        </div>

        <label className="flex items-center gap-2 text-[12.5px] text-[#3A342A] dark:text-zinc-300 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={nVat}
            onChange={(e) => setNVat(e.target.checked)}
            className="h-4 w-4 accent-[#6B7B3A]"
          />
          세금계산서를 받은 지출이에요
          <span className="text-[11.5px] text-[#A89B80]">(매입세액 공제)</span>
        </label>

        {error && (
          <div className="px-3 py-2 rounded-lg bg-red-50 dark:bg-red-950/40 text-[13px] text-red-700 dark:text-red-300">{error}</div>
        )}

        {addList.length === 0 ? (
          <div className="px-4 py-6 text-center text-[12.5px] text-[#8C8270]">
            {ledgerRangeText} 에 등록된 추가 지출이 없어요.
          </div>
        ) : (
          <ul className="space-y-1.5">
            {addList.map((x) => (
              <li key={x.id} className="px-3 py-2.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-800 bg-white dark:bg-zinc-950">
                {editingId === x.id ? (
                  <div className="flex flex-wrap gap-2">
                    <input
                      className="flex-1 min-w-[140px] px-3 py-1.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 bg-white dark:bg-zinc-950 text-[13px]"
                      value={eLabel}
                      onChange={(e) => setELabel(e.target.value.slice(0, 40))}
                      autoFocus
                    />
                    <input
                      className="w-[120px] px-3 py-1.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 bg-white dark:bg-zinc-950 text-[13px] text-right"
                      value={eAmount ? formatWon(parseWon(eAmount)) : ""}
                      onChange={(e) => setEAmount(e.target.value)}
                      inputMode="numeric"
                    />
                    <input
                      className="w-[130px] px-3 py-1.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 bg-white dark:bg-zinc-950 text-[13px]"
                      value={eMemo}
                      onChange={(e) => setEMemo(e.target.value.slice(0, 100))}
                      placeholder="메모"
                    />
                    <label className="flex items-center gap-1.5 text-[12px] text-[#3A342A] dark:text-zinc-300 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={eVat}
                        onChange={(e) => setEVat(e.target.checked)}
                        className="h-3.5 w-3.5 accent-[#6B7B3A]"
                      />
                      세금계산서
                    </label>
                    <button onClick={saveEdit} className="px-3 py-1.5 rounded-lg bg-[#6B7B3A] text-white text-[12px] font-semibold">저장</button>
                    <button onClick={() => setEditingId(null)} className="px-2 py-1.5 text-[12px] text-[#6B5D47]">취소</button>
                  </div>
                ) : (
                  <div className="flex items-center gap-3">
                    <div className="flex-1 min-w-0">
                      {multiMonthLedger && (
                        <span className="mr-2 rounded-full border border-[#E8E0D0] dark:border-zinc-700 px-1.5 py-0.5 text-[10.5px] font-medium text-[#8C8270] dark:text-zinc-400">
                          {x.ym}
                        </span>
                      )}
                      <span className="text-[13px] font-medium text-[#2A251D] dark:text-zinc-100">{x.label}</span>
                      {x.memo && <span className="ml-2 text-[11.5px] text-[#8C8270]">{x.memo}</span>}
                      {x.vat_deductible && (
                        <span className="ml-2 rounded-full border border-[#5A8BB0]/40 bg-[#5A8BB0]/10 px-1.5 py-0.5 text-[10.5px] font-semibold text-[#487596] dark:text-[#8FB7D4]">
                          세금계산서
                        </span>
                      )}
                    </div>
                    <span className="text-[13px] font-bold text-[#3A342A] dark:text-zinc-100 tabular-nums whitespace-nowrap">{formatWon(x.amount_won)}원</span>
                    <button onClick={() => startEdit(x)} className="px-2 py-1 rounded-md border border-[#E8E0D0] dark:border-zinc-700 text-[12px] text-[#3A342A] dark:text-zinc-300 hover:bg-[#F5F0E5]">수정</button>
                    <button onClick={() => remove(x.id)} className="px-2 py-1 rounded-md border border-red-200 dark:border-red-900/60 text-[12px] text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30">삭제</button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        <div className="text-[11.5px] text-[#A89B80] leading-relaxed">
          여기서 등록한 추가 지출은 해당 월이 정산 기간에 포함될 때 순이익에서 차감돼요.
        </div>
      </section>

      {/* 추가 수입 내역 */}
      <AdditionalLedgerPanel
        endpoint="additional-incomes"
        title="추가 수입 내역"
        placeholder="내용 (예: 자판기 수익, 협찬)"
        footnote="여기서 등록한 추가 수입은 해당 월이 정산 기간에 포함될 때 순이익에 더해져요."
        emptyText="에 등록된 추가 수입이 없어요."
        months={ledgerMonths}
        onChanged={loadSettlement}
      />
    </>
  );
}

/** 추가 지출/수입 공용 관리 패널. 월 선택은 없고 상단 정산 기간(months)을 그대로 따른다. */
function AdditionalLedgerPanel({
  endpoint,
  title,
  placeholder,
  footnote,
  emptyText,
  months,
  onChanged,
}: {
  endpoint: string;
  title: string;
  placeholder: string;
  footnote: string;
  emptyText: string;
  /** 상단에서 고른 정산 기간의 월 목록 */
  months: string[];
  onChanged: () => void;
}) {
  const { getIdToken } = useAuth();
  const ledgerMonths = months.length > 0 ? months : [new Date().toISOString().slice(0, 7)];
  const ym = ledgerMonths[ledgerMonths.length - 1]; // 새 항목 귀속월 = 기간의 마지막 달
  const multiMonth = ledgerMonths.length > 1;
  const rangeText = multiMonth ? `${ledgerMonths[0]} ~ ${ym}` : ym;
  const monthsKey = ledgerMonths.join(",");
  const [list, setList] = useState<AdditionalExpense[]>([]);
  const [nLabel, setNLabel] = useState("");
  const [nAmount, setNAmount] = useState("");
  const [nMemo, setNMemo] = useState("");
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState("");
  const [editingId, setEditingId] = useState<number | null>(null);
  const [eLabel, setELabel] = useState("");
  const [eAmount, setEAmount] = useState("");
  const [eMemo, setEMemo] = useState("");

  const load = useCallback(async () => {
    const token = await getIdToken();
    if (!token) return;
    const res = await fetch(`/api/crm/${endpoint}?months=${monthsKey}`, {
      headers: { authorization: `Bearer ${token}` },
      cache: "no-store",
    });
    if (res.ok) setList((await res.json()).items ?? []);
  }, [getIdToken, endpoint, monthsKey]);
  useEffect(() => {
    load();
  }, [load]);

  const add = async () => {
    setError("");
    const label = nLabel.trim();
    if (!label) return setError("내용을 입력해 주세요");
    setAdding(true);
    try {
      const token = await getIdToken();
      const res = await fetch(`/api/crm/${endpoint}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ ym, label, amount_won: parseWon(nAmount), memo: nMemo.trim() || null }),
      });
      const j = await res.json();
      if (!res.ok) throw new Error(j?.error || "추가 실패");
      setNLabel("");
      setNAmount("");
      setNMemo("");
      load();
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setAdding(false);
    }
  };
  const startEdit = (x: AdditionalExpense) => {
    setEditingId(x.id);
    setELabel(x.label);
    setEAmount(String(x.amount_won ?? 0));
    setEMemo(x.memo ?? "");
  };
  const saveEdit = async () => {
    if (!editingId) return;
    const label = eLabel.trim();
    if (!label) return setError("내용을 입력해 주세요");
    const token = await getIdToken();
    const res = await fetch(`/api/crm/${endpoint}/${editingId}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ label, amount_won: parseWon(eAmount), memo: eMemo.trim() || null }),
    });
    if (res.ok) {
      setEditingId(null);
      load();
      onChanged();
    }
  };
  const remove = async (id: number) => {
    if (!window.confirm("이 항목을 삭제할까요?")) return;
    const token = await getIdToken();
    const res = await fetch(`/api/crm/${endpoint}/${id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    });
    if (res.ok) {
      load();
      onChanged();
    }
  };

  return (
    <>
      <div className="mb-2 mt-5 flex items-center justify-between gap-2 flex-wrap">
        <span className="text-[12.5px] font-semibold text-[#3A342A] dark:text-zinc-200">
          {title}
          <span className="ml-2 font-bold tabular-nums text-[#6B7B3A] dark:text-[#A8B87A]">총 {formatWon(list.reduce((sum, x) => sum + (x.amount_won ?? 0), 0))}원</span>
        </span>
        <span className="text-[11.5px] text-[#A89B80]">
          {rangeText}
          {multiMonth && ` · 새 항목은 ${ym}에 등록`}
        </span>
      </div>
      <section className="rounded-2xl border border-[#E8E0D0] dark:border-zinc-800 bg-[#FEFCF7] dark:bg-zinc-900 p-3.5 space-y-2.5">
        <div className="flex flex-wrap gap-2">
          <input
            className="flex-1 min-w-[140px] px-3 py-2 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 bg-white dark:bg-zinc-950 text-[13px]"
            value={nLabel}
            onChange={(e) => setNLabel(e.target.value.slice(0, 40))}
            placeholder={placeholder}
            maxLength={40}
          />
          <input
            className="w-[130px] px-3 py-2 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 bg-white dark:bg-zinc-950 text-[13px] text-right"
            value={nAmount ? formatWon(parseWon(nAmount)) : ""}
            onChange={(e) => setNAmount(e.target.value)}
            inputMode="numeric"
            placeholder="금액(원)"
          />
          <input
            className="w-[150px] px-3 py-2 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 bg-white dark:bg-zinc-950 text-[13px]"
            value={nMemo}
            onChange={(e) => setNMemo(e.target.value.slice(0, 100))}
            placeholder="메모 (선택)"
            maxLength={100}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                add();
              }
            }}
          />
          <button
            onClick={add}
            disabled={adding || !nLabel.trim()}
            className="px-4 py-2 rounded-lg bg-[#6B7B3A] text-white text-[13px] font-semibold hover:bg-[#5a6932] disabled:opacity-60 whitespace-nowrap"
          >
            {adding ? "…" : "+ 추가"}
          </button>
        </div>

        {error && (
          <div className="px-3 py-2 rounded-lg bg-red-50 dark:bg-red-950/40 text-[13px] text-red-700 dark:text-red-300">{error}</div>
        )}

        {list.length === 0 ? (
          <div className="px-4 py-6 text-center text-[12.5px] text-[#8C8270]">
            {rangeText} {emptyText}
          </div>
        ) : (
          <ul className="space-y-1.5">
            {list.map((x) => (
              <li key={x.id} className="px-3 py-2.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-800 bg-white dark:bg-zinc-950">
                {editingId === x.id ? (
                  <div className="flex flex-wrap gap-2">
                    <input
                      className="flex-1 min-w-[140px] px-3 py-1.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 bg-white dark:bg-zinc-950 text-[13px]"
                      value={eLabel}
                      onChange={(e) => setELabel(e.target.value.slice(0, 40))}
                      autoFocus
                    />
                    <input
                      className="w-[120px] px-3 py-1.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 bg-white dark:bg-zinc-950 text-[13px] text-right"
                      value={eAmount ? formatWon(parseWon(eAmount)) : ""}
                      onChange={(e) => setEAmount(e.target.value)}
                      inputMode="numeric"
                    />
                    <input
                      className="w-[130px] px-3 py-1.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 bg-white dark:bg-zinc-950 text-[13px]"
                      value={eMemo}
                      onChange={(e) => setEMemo(e.target.value.slice(0, 100))}
                      placeholder="메모"
                    />
                    <button onClick={saveEdit} className="px-3 py-1.5 rounded-lg bg-[#6B7B3A] text-white text-[12px] font-semibold">저장</button>
                    <button onClick={() => setEditingId(null)} className="px-2 py-1.5 text-[12px] text-[#6B5D47]">취소</button>
                  </div>
                ) : (
                  <div className="flex items-center gap-3">
                    <div className="flex-1 min-w-0">
                      <span className="text-[13px] font-medium text-[#2A251D] dark:text-zinc-100">{x.label}</span>
                      {x.memo && <span className="ml-2 text-[11.5px] text-[#8C8270]">{x.memo}</span>}
                    </div>
                    <span className="text-[13px] font-bold text-[#3A342A] dark:text-zinc-100 tabular-nums whitespace-nowrap">{formatWon(x.amount_won)}원</span>
                    <button onClick={() => startEdit(x)} className="px-2 py-1 rounded-md border border-[#E8E0D0] dark:border-zinc-700 text-[12px] text-[#3A342A] dark:text-zinc-300 hover:bg-[#F5F0E5]">수정</button>
                    <button onClick={() => remove(x.id)} className="px-2 py-1 rounded-md border border-red-200 dark:border-red-900/60 text-[12px] text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30">삭제</button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        <div className="text-[11.5px] text-[#A89B80] leading-relaxed">{footnote}</div>
      </section>
    </>
  );
}

const ratioText = (r: number | null | undefined) =>
  r == null || !Number.isFinite(r) ? "—" : `${(r * 100).toFixed(1)}%`;

/** 분기 부가세 신고·납부 기한 안내 (개인 일반과세자 기준 일반적 일정) */
function vatDeadlineText(quarterKey: string): string {
  const q = Number(quarterKey.slice(-1));
  if (q === 1) return "신고·납부 기한 4월 25일";
  if (q === 2) return "신고·납부 기한 7월 25일 (상반기 확정)";
  if (q === 3) return "신고·납부 기한 10월 25일";
  return "신고·납부 기한 다음 해 1월 25일 (하반기 확정)";
}

function RatioChip({ label, value }: { label: string; value: number | null | undefined }) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-[#E8E0D0] bg-white px-2.5 py-1 text-[12px] dark:border-zinc-700 dark:bg-zinc-950">
      <span className="text-[#8C8270] dark:text-zinc-500">{label}</span>
      <strong className="tabular-nums text-[#2A251D] dark:text-zinc-100">{ratioText(value)}</strong>
    </span>
  );
}

function SettleRow({
  label,
  value,
  sub,
  strong,
}: {
  label: string;
  value: number;
  sign?: string;
  sub?: string;
  strong?: boolean;
}) {
  return (
    <div className="flex items-center justify-between px-5 py-3 border-b border-[#E8E0D0]/50 dark:border-zinc-800/50">
      <div>
        <div className={`text-[13px] ${strong ? "font-semibold text-[#2A251D] dark:text-zinc-100" : "text-[#3A342A] dark:text-zinc-300"}`}>{label}</div>
        {sub && <div className="mt-0.5 text-[11px] text-[#A89B80]">{sub}</div>}
      </div>
      <span className={`text-[14px] font-semibold tabular-nums ${value < 0 ? "text-[#B47B2A] dark:text-amber-300" : "text-[#3A342A] dark:text-zinc-100"}`}>
        {formatWon(value)}원
      </span>
    </div>
  );
}

/* ─── 공통 ────────────────────────────── */

function ModeBtn({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      className={`px-3 py-1.5 text-[12.5px] font-medium
        ${active
          ? "bg-[#6B7B3A] text-white"
          : "bg-[#FEFCF7] dark:bg-zinc-900 text-[#3A342A] dark:text-zinc-300 hover:bg-[#F5F0E5]"
        }`}
    >
      {children}
    </button>
  );
}

function TabBtn({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      className={`px-3 py-2 -mb-px text-[13px] font-medium border-b-2 transition-colors whitespace-nowrap
        ${active
          ? "border-[#6B7B3A] text-[#6B7B3A] dark:text-[#A8B87A]"
          : "border-transparent text-[#8C8270] dark:text-zinc-500 hover:text-[#3A342A] dark:hover:text-zinc-300"
        }`}
    >
      {children}
    </button>
  );
}

function Kpi({
  label,
  value,
  accent,
  tone,
  sub,
}: {
  label: string;
  value: string;
  accent?: boolean;
  tone?: "warn";
  sub?: string;
}) {
  const valueCls =
    tone === "warn"
      ? "text-[#B47B2A] dark:text-amber-300"
      : accent
      ? "text-[#6B7B3A] dark:text-[#A8B87A]"
      : "text-[#2A251D] dark:text-zinc-100";
  return (
    <div className="px-4 py-3.5 rounded-2xl border border-[#E8E0D0] dark:border-zinc-800 bg-[#FEFCF7] dark:bg-zinc-900">
      <div className="text-[11.5px] text-[#A89B80] dark:text-zinc-500">{label}</div>
      <div className={`mt-1 text-[18px] font-bold ${valueCls}`}>{value}</div>
      {sub && (
        <div className="mt-1 text-[11px] text-[#A89B80] dark:text-zinc-500">{sub}</div>
      )}
    </div>
  );
}
function Th({ children }: { children: React.ReactNode }) {
  return <th className="text-left font-medium px-3 py-2.5 whitespace-nowrap">{children}</th>;
}
function Td({ children, className }: { children: React.ReactNode; className?: string }) {
  return <td className={`px-3 py-3 whitespace-nowrap ${className || ""}`}>{children}</td>;
}
