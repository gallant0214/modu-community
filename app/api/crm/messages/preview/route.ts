import { NextResponse } from "next/server";
import { requireCrmContext, isCrmError } from "@/app/lib/crm-auth";
import { requirePermission } from "@/app/lib/crm-permissions";
import { resolveAudience, resolveSmsReceivers } from "../route";

export const dynamic = "force-dynamic";

/**
 * POST /api/crm/messages/preview
 * body: { audience_kind, member_ids?, within_days?, with_sms? }
 * → { count: number, sms_count?: number }
 * sms_count = 문자가 실제로 나갈 번호 수(연락처 있는 회원, 중복 번호 1번) — with_sms 일 때만 센다.
 * 대상 유형 선택 시 실제 몇 명에게 갈지 미리 보여주기 위한 endpoint.
 */
export async function POST(request: Request) {
  const ctx = await requireCrmContext(request);
  if (isCrmError(ctx)) return ctx;
  const permDenied = await requirePermission(ctx, "messages.send");
  if (permDenied) return permDenied;

  let body: {
    audience_kind?: string;
    member_ids?: number[];
    within_days?: number;
    inactive_days?: number;
    with_sms?: boolean;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "잘못된 요청" }, { status: 400 });
  }

  const kind = body.audience_kind ?? "";
  const validKinds = ["all", "active", "expiring", "expired", "unassigned", "individual", "dormant"];
  if (!validKinds.includes(kind)) {
    return NextResponse.json({ error: "대상 유형이 잘못됨" }, { status: 400 });
  }

  const memberIds = await resolveAudience(ctx.centerId, kind, {
    member_ids: body.member_ids ?? [],
    within_days: body.within_days ?? 7,
    inactive_days: body.inactive_days ?? 14,
  });

  const smsCount = body.with_sms ? (await resolveSmsReceivers(ctx.centerId, memberIds)).length : undefined;
  return NextResponse.json({ count: memberIds.length, ...(smsCount != null ? { sms_count: smsCount } : {}) });
}
