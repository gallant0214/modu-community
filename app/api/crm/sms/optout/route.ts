import { errDetail } from "@/app/lib/api-error";
import { NextResponse } from "next/server";
import { supabase } from "@/app/lib/supabase";
import { requireCrmContext, isCrmError } from "@/app/lib/crm-auth";
import { ctxHasPermission, requirePermission } from "@/app/lib/crm-permissions";

export const dynamic = "force-dynamic";

/** 숫자만 뽑아 하이픈을 넣는다 — 080-870-1966 / 080-1234-5678 */
function formatOptoutNumber(raw: string): string {
  const d = raw.replace(/\D/g, "");
  if (d.length === 10) return `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}`;
  if (d.length === 11) return `${d.slice(0, 3)}-${d.slice(3, 7)}-${d.slice(7)}`;
  return d;
}

/**
 * GET /api/crm/sms/optout — 센터의 무료수신거부 번호.
 * → { number: string | null, can_edit: boolean }
 * 문자 전송 화면의 [+ 무료수신거부 번호] 버튼이 붙이는 값. 볼 수 있는 사람 = 메세지 전송 권한자.
 */
export async function GET(request: Request) {
  const ctx = await requireCrmContext(request);
  if (isCrmError(ctx)) return ctx;
  const permDenied = await requirePermission(ctx, "messages.send");
  if (permDenied) return permDenied;

  const { data, error } = await supabase
    .from("crm_centers")
    .select("sms_optout_number")
    .eq("id", ctx.centerId)
    .maybeSingle();
  if (error) {
    return NextResponse.json({ error: "조회 실패", detail: errDetail(error) }, { status: 500 });
  }
  return NextResponse.json({
    number: ((data as { sms_optout_number?: string | null } | null)?.sms_optout_number ?? "").trim() || null,
    can_edit: await ctxHasPermission(ctx, "messages.optout_edit"),
  });
}

/**
 * PATCH /api/crm/sms/optout — 무료수신거부 번호 저장. body: { number }
 * 권한 = 직급권한 '무료수신거부 번호 수정'(기본: 대표·관리자). 빈 값이면 지운다(버튼은 발신번호로 대신).
 */
export async function PATCH(request: Request) {
  const ctx = await requireCrmContext(request);
  if (isCrmError(ctx)) return ctx;
  const permDenied = await requirePermission(ctx, "messages.optout_edit");
  if (permDenied) return permDenied;

  let body: { number?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "잘못된 요청" }, { status: 400 });
  }
  const raw = typeof body.number === "string" ? body.number.trim() : "";
  const digits = raw.replace(/\D/g, "");
  if (digits && (digits.length < 8 || digits.length > 11)) {
    return NextResponse.json({ error: "번호를 다시 확인해 주세요 (예: 080-000-0000)" }, { status: 400 });
  }
  const number = digits ? formatOptoutNumber(digits) : null;

  const { error } = await supabase
    .from("crm_centers")
    .update({ sms_optout_number: number, updated_at: new Date().toISOString() })
    .eq("id", ctx.centerId);
  if (error) {
    return NextResponse.json({ error: "저장 실패", detail: errDetail(error) }, { status: 500 });
  }
  return NextResponse.json({ ok: true, number });
}
