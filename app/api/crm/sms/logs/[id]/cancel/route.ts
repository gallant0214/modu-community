import { NextResponse } from "next/server";
import { supabase } from "@/app/lib/supabase";
import { SMS_NOT_READY_MESSAGE, smsAllowedForCenter } from "@/app/lib/crm-sms-availability";
import { requireCrmContext, isCrmError } from "@/app/lib/crm-auth";
import { loadPermissionsForContext } from "@/app/lib/crm-permissions";
import { solapiCancelSchedule } from "@/app/lib/solapi";

export const dynamic = "force-dynamic";

/**
 * POST /api/crm/sms/logs/[id]/cancel — 예약 문자 취소 (발송 시각 전까지만)
 * 권한: messages.send. 솔라피 예약 그룹을 취소하고 기록에 취소 시각·직원을 남긴다.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireCrmContext(request);
  if (isCrmError(ctx)) return ctx;
  if (!smsAllowedForCenter(ctx.centerId)) {
    return NextResponse.json({ error: SMS_NOT_READY_MESSAGE }, { status: 403 });
  }
  const perms = await loadPermissionsForContext(ctx);
  if (perms["messages.send"] === false) {
    return NextResponse.json({ error: "메세지 전송 권한이 없습니다" }, { status: 403 });
  }

  const { id } = await params;
  const logId = Number(id);
  if (!logId) return NextResponse.json({ error: "잘못된 요청" }, { status: 400 });

  const { data } = await supabase
    .from("crm_sms_logs")
    .select("id, aligo_msg_id, scheduled_at, canceled_at, result_code")
    .eq("id", logId)
    .eq("center_id", ctx.centerId)
    .maybeSingle();
  const row = data as {
    id: number;
    aligo_msg_id: string | null;
    scheduled_at: string | null;
    canceled_at: string | null;
    result_code: number | null;
  } | null;
  if (!row || !row.scheduled_at) return NextResponse.json({ error: "예약 문자가 아니에요" }, { status: 404 });
  if (row.canceled_at) return NextResponse.json({ error: "이미 취소된 예약이에요" }, { status: 400 });
  if (new Date(row.scheduled_at).getTime() <= Date.now()) {
    return NextResponse.json({ error: "이미 발송 시각이 지나 취소할 수 없어요" }, { status: 400 });
  }
  if (!row.aligo_msg_id || (row.result_code ?? 0) < 0) {
    return NextResponse.json({ error: "접수되지 않은 예약이라 취소할 것이 없어요" }, { status: 400 });
  }

  const r = await solapiCancelSchedule(row.aligo_msg_id);
  if (!r.ok) return NextResponse.json({ error: r.message }, { status: 502 });

  await supabase
    .from("crm_sms_logs")
    .update({ canceled_at: new Date().toISOString(), canceled_by_uid: ctx.uid, result_msg: "예약 취소됨" } as never)
    .eq("id", logId);
  return NextResponse.json({ ok: true });
}
