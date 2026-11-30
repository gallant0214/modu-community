import { errDetail } from "@/app/lib/api-error";
import { NextResponse } from "next/server";
import { supabase } from "@/app/lib/supabase";
import { requireCrmContext, isCrmError } from "@/app/lib/crm-auth";
import { requirePermission } from "@/app/lib/crm-permissions";

export const dynamic = "force-dynamic";

/**
 * GET /api/crm/dashboard/weekly-attendance
 * 이번 주 / 저번 주 / 최근 한 달(이번 주 직전 4주) 요일별(일~토) 입장 출석 고객 수(중복 제거 회원 수).
 * → { thisWeek, lastWeek, monthAvg }
 *    thisWeek·lastWeek = { start, end, total, days: [{date, count}] x7 }
 *    monthAvg = { start, end, weeks: 4, total(주 평균 합), days: [{date:"", count(요일 평균, 소수 1자리)}] x7 }
 * 대시보드 그래프는 '이번 주 vs 최근 한 달 평균'(2026-11-30 사장님 요청)으로 그린다.
 */
export async function GET(request: Request) {
  const ctx = await requireCrmContext(request);
  if (isCrmError(ctx)) return ctx;
  const permDenied = await requirePermission(ctx, "dashboard.center_stats");
  if (permDenied) return permDenied;

  const nowKst = new Date(Date.now() + 9 * 3600 * 1000);
  const dow = nowKst.getUTCDay(); // 0=일 .. 6=토
  const ymd = (d: Date) => d.toISOString().slice(0, 10);
  const addDays = (d: Date, n: number) => {
    const x = new Date(d);
    x.setUTCDate(x.getUTCDate() + n);
    return x;
  };
  const thisWeekStart = new Date(Date.UTC(nowKst.getUTCFullYear(), nowKst.getUTCMonth(), nowKst.getUTCDate() - dow));
  const lastWeekStart = addDays(thisWeekStart, -7);
  // 최근 한 달 = 이번 주 직전 4주(꽉 찬 주만 — 진행 중인 이번 주는 평균에 넣지 않는다)
  const MONTH_WEEKS = 4;
  const monthStart = addDays(thisWeekStart, -7 * MONTH_WEEKS);
  const thisWeekEndExcl = addDays(thisWeekStart, 7);

  try {
    const attends: { member_id: number; checked_in_at: string }[] = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await supabase
        .from("crm_attendances")
        .select("member_id, checked_in_at")
        .eq("center_id", ctx.centerId)
        .gte("checked_in_at", `${ymd(monthStart)}T00:00:00+09:00`)
        .lt("checked_in_at", `${ymd(thisWeekEndExcl)}T00:00:00+09:00`)
        .range(from, from + 999);
      if (error) throw error;
      const rows = data ?? [];
      attends.push(...(rows as { member_id: number; checked_in_at: string }[]));
      if (rows.length < 1000) break;
    }

    // 요일별 distinct member set (주별)
    const thisSets = Array.from({ length: 7 }, () => new Set<number>());
    const lastSets = Array.from({ length: 7 }, () => new Set<number>());
    // 최근 4주: 날짜별 distinct → 요일별로 합산 후 4로 나눈다
    const monthByDate = new Map<string, Set<number>>();
    for (const a of attends) {
      const kst = new Date(new Date(a.checked_in_at).getTime() + 9 * 3600 * 1000);
      const d = kst.toISOString().slice(0, 10);
      const day = kst.getUTCDay();
      if (d >= ymd(thisWeekStart) && d < ymd(thisWeekEndExcl)) thisSets[day].add(a.member_id);
      else if (d >= ymd(lastWeekStart) && d < ymd(thisWeekStart)) lastSets[day].add(a.member_id);
      if (d >= ymd(monthStart) && d < ymd(thisWeekStart)) {
        const set = monthByDate.get(d) ?? new Set<number>();
        set.add(a.member_id);
        monthByDate.set(d, set);
      }
    }

    const buildWeek = (start: Date, sets: Set<number>[]) => {
      const days = Array.from({ length: 7 }, (_, i) => ({
        date: ymd(addDays(start, i)),
        count: sets[i].size,
      }));
      return {
        start: ymd(start),
        end: ymd(addDays(start, 6)),
        total: days.reduce((s, d) => s + d.count, 0),
        days,
      };
    };

    const daySums = Array.from({ length: 7 }, () => 0);
    for (const [d, set] of monthByDate) {
      daySums[new Date(`${d}T00:00:00Z`).getUTCDay()] += set.size;
    }
    const avgDays = daySums.map((sum) => ({ date: "", count: Math.round((sum / MONTH_WEEKS) * 10) / 10 }));
    const monthAvg = {
      start: ymd(monthStart),
      end: ymd(addDays(thisWeekStart, -1)),
      weeks: MONTH_WEEKS,
      total: Math.round(avgDays.reduce((s, d) => s + d.count, 0) * 10) / 10,
      days: avgDays,
    };

    return NextResponse.json({
      thisWeek: buildWeek(thisWeekStart, thisSets),
      lastWeek: buildWeek(lastWeekStart, lastSets),
      monthAvg,
    });
  } catch (e) {
    return NextResponse.json(
      { error: "조회 실패", detail: errDetail(e) },
      { status: 500 }
    );
  }
}
