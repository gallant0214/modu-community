import { NextResponse } from "next/server";
import { loadSmsOptoutNumber } from "@/app/lib/crm-sms-optout";
import { SMS_NOT_READY_MESSAGE, smsAllowedForCenter } from "@/app/lib/crm-sms-availability";
import { requireCrmContext, isCrmError } from "@/app/lib/crm-auth";
import { loadPermissionsForContext } from "@/app/lib/crm-permissions";
import {
  smsConfigured,
  smsBalance,
  smsPricing,
  smsProvider,
  smsProviderLabel,
  smsMinScheduleLeadMs,
} from "@/app/lib/sms-provider";

export const dynamic = "force-dynamic";

/**
 * GET /api/crm/sms/remain — 문자 사업자 정보 + 잔액(선불인 솔라피만) + 발송 단가.
 * SENS 는 월 후불이라 잔액이 없다 → prepaid=false 로 알려 화면이 잔액·충전·캐시부족 확인을 숨긴다.
 */
export async function GET(request: Request) {
  const ctx = await requireCrmContext(request);
  if (isCrmError(ctx)) return ctx;
  // 문자 발송은 스페셜바디(center 1) 전용
  if (ctx.centerId !== 1) {
    return NextResponse.json({ error: SMS_NOT_READY_MESSAGE }, { status: 403 });
  }
  const perms = await loadPermissionsForContext(ctx);
  if (perms["messages.send"] === false) {
    return NextResponse.json({ error: "메세지 전송 권한이 없습니다" }, { status: 403 });
  }
  const provider = smsProvider();
  const common = {
    /** 센터의 무료수신거부 번호 — 광고 문자에 자동으로 붙는다(화면 안내·예상 요금 계산용) */
    optout_number: await loadSmsOptoutNumber(ctx.centerId),
    provider,
    provider_label: smsProviderLabel(provider),
    min_schedule_lead_min: Math.round(smsMinScheduleLeadMs() / 60_000),
  };
  if (!smsConfigured()) {
    return NextResponse.json({ configured: false, ...common }, { status: 200 });
  }
  const sender = (
    (provider === "sens" ? process.env.SENS_SENDER || process.env.SOLAPI_SENDER : process.env.SOLAPI_SENDER) ?? ""
  ).replace(/\D/g, "");
  const [r, pricing] = await Promise.all([smsBalance(), smsPricing()]);
  if (!r.ok) {
    return NextResponse.json({ configured: true, ok: false, message: r.message, sender, ...common }, { status: 200 });
  }
  return NextResponse.json({
    configured: true,
    ok: true,
    ...common,
    /** 선불(충전) 방식인가 — false 면 잔액·충전 안내를 띄우지 않는다 */
    prepaid: r.prepaid,
    balance: r.balance,
    point: r.point,
    sender,
    // 예상 지출 금액 계산용 실제 단가(원/건). 조회 실패 시 null → 화면에서 금액 숨김
    pricing,
  });
}
