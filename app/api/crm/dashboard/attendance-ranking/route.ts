import { errDetail } from "@/app/lib/api-error";
import { NextResponse } from "next/server";
import { supabase } from "@/app/lib/supabase";
import { requireCrmContext, isCrmError } from "@/app/lib/crm-auth";

export const dynamic = "force-dynamic";

/**
 * GET /api/crm/dashboard/attendance-ranking[?from=YYYY-MM-DD&to=YYYY-MM-DD]
 * 출석 순위(기본 이번 달 KST, from/to 를 주면 그 기간) — 회원별 출석한 '일수' 기준. CRM 대시보드용.
 * 회원앱과 같은 RPC(crm_member_attendance_ranking)를 쓰되,
 * CRM(운영자) 화면이라 이름을 마스킹하지 않고 전체를 그대로 내려준다.
 */
export async function GET(request: Request) {
  const ctx = await requireCrmContext(request);
  if (isCrmError(ctx)) return ctx;

  // from/to(포함)가 오면 그 기간, 없으면 이번 달(회원앱 홈과 같은 함수)
  const url = new URL(request.url);
  const ymd = /^\d{4}-\d{2}-\d{2}$/;
  const from = url.searchParams.get("from") || "";
  const to = url.searchParams.get("to") || "";
  const hasRange = ymd.test(from) && ymd.test(to) && from <= to;
  let toExcl = "";
  if (hasRange) {
    const d = new Date(`${to}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + 1);
    toExcl = d.toISOString().slice(0, 10);
  }

  // 신규 RPC — 생성된 Database 타입에 없어 rpc 호출만 any 캐스트
  const { data, error } = hasRange
    ? await (supabase as any).rpc("crm_member_attendance_ranking_range", {
        p_center_id: ctx.centerId,
        p_from: from,
        p_to_excl: toExcl,
      })
    : await (supabase as any).rpc("crm_member_attendance_ranking", {
        p_center_id: ctx.centerId,
      });
  if (error) {
    return NextResponse.json({ error: "조회 실패", detail: errDetail(error) }, { status: 500 });
  }
  type Row = { rank: number; member_id: number; name: string; days: number };
  const rows = (data ?? []) as Row[];

  // 전체 순위, 실명 그대로 (마스킹 없음)
  const ranking = rows
    .map((r) => ({ rank: Number(r.rank), member_id: Number(r.member_id), name: r.name, days: Number(r.days) }))
    .sort((a, b) => a.rank - b.rank);

  return NextResponse.json({ ranking, total: ranking.length });
}
