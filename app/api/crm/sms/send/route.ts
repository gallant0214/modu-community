import { NextResponse } from "next/server";
import { applySmsOptout } from "@/app/lib/sms-optout";
import { loadSmsOptoutNumber } from "@/app/lib/crm-sms-optout";
import { SMS_NOT_READY_MESSAGE, smsAllowedForCenter } from "@/app/lib/crm-sms-availability";
import { requireCrmContext, isCrmError } from "@/app/lib/crm-auth";
import { loadPermissionsForContext } from "@/app/lib/crm-permissions";
import {
  smsConfigured,
  smsSend,
  smsBalance,
  smsMinScheduleLeadMs,
  smsProviderLabel,
  inferMsgType,
  normalizePhone,
} from "@/app/lib/sms-provider";
import { logSmsSend } from "@/app/lib/crm-sms-log";

export const dynamic = "force-dynamic";

/**
 * POST /api/crm/sms/send — 솔라피 문자 발송
 * body: { receivers: string[], msg: string, title?: string, testmode?: boolean, test_send?: boolean }
 * 권한: messages.send
 * testmode(기본 true): 실제 발송 없이 인증·수신자·글자수만 검증(솔라피는 native testmode 없음 → 검증만).
 * test_send: 화면의 '테스트 발송' — 테스트 번호 1곳에만 실제로 보낸다(과금). 실수로 여러 명에게 나가지 않게
 *   수신자 1명만 허용하고, 발송 로그 결과에 [테스트 발송] 을 붙여 실제 발송과 구분한다.
 * scheduled_at: 예약 발송 시각(ISO). 솔라피 예약으로 접수 → 그 시각에 발송. 취소는 /api/crm/sms/logs/[id]/cancel.
 *   지금부터 최소 리드(smsMinScheduleLeadMs: 솔라피 5분·SENS 10분) 이후 ~ SCHEDULE_MAX_DAYS 일 이내만. 테스트 발송에는 못 쓴다(항상 즉시).
 */
const SCHEDULE_MAX_DAYS = 90;

/** 솔라피에 넘길 한국 시각 ISO (예: 2026-12-10T10:00:00+09:00) */
function toKstIso(d: Date): string {
  return new Date(d.getTime() + 9 * 3600_000).toISOString().slice(0, 19) + "+09:00";
}
export async function POST(request: Request) {
  const ctx = await requireCrmContext(request);
  if (isCrmError(ctx)) return ctx;
  // 문자 발송은 스페셜바디(center 1) 전용 (발신번호·크레딧 보호)
  if (ctx.centerId !== 1) {
    return NextResponse.json({ error: SMS_NOT_READY_MESSAGE }, { status: 403 });
  }
  const perms = await loadPermissionsForContext(ctx);
  if (perms["messages.send"] === false) {
    return NextResponse.json({ error: "메세지 전송 권한이 없습니다" }, { status: 403 });
  }
  if (!smsConfigured()) {
    return NextResponse.json(
      { error: "문자 발송 설정이 완료되지 않았습니다(관리자 환경변수 확인)" },
      { status: 503 }
    );
  }

  let body: {
    receivers?: unknown;
    msg?: string;
    title?: string;
    testmode?: boolean;
    test_send?: boolean;
    scheduled_at?: string | null;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "잘못된 요청" }, { status: 400 });
  }

  const receivers = Array.isArray(body.receivers)
    ? Array.from(new Set(body.receivers.map((r) => normalizePhone(String(r))).filter(Boolean)))
    : [];
  const title = (body.title ?? "").trim() || undefined;
  // 광고 문자((광고) 표기)면 센터의 무료수신거부 번호를 맨 아래에 붙인다
  const msg = applySmsOptout((body.msg ?? "").trim(), await loadSmsOptoutNumber(ctx.centerId), title);
  const testmode = body.testmode !== false; // 기본 검증(안전). 실제 발송은 명시적으로 false.
  const testSend = body.test_send === true;

  if (receivers.length === 0) return NextResponse.json({ error: "수신번호를 입력해 주세요" }, { status: 400 });
  if (receivers.length > 1000) return NextResponse.json({ error: "한 번에 최대 1,000명까지 발송할 수 있어요" }, { status: 400 });
  if (!msg) return NextResponse.json({ error: "내용을 입력해 주세요" }, { status: 400 });
  if (testSend && receivers.length !== 1)
    return NextResponse.json({ error: "테스트 발송은 번호 한 곳에만 보낼 수 있어요" }, { status: 400 });

  const msgType = inferMsgType(msg);

  // 예약 발송 시각 검증
  let scheduled: Date | null = null;
  if (body.scheduled_at) {
    if (testSend || testmode) {
      return NextResponse.json({ error: "테스트 발송은 예약할 수 없어요" }, { status: 400 });
    }
    scheduled = new Date(body.scheduled_at);
    if (Number.isNaN(scheduled.getTime())) {
      return NextResponse.json({ error: "예약 시각이 올바르지 않아요" }, { status: 400 });
    }
    scheduled.setSeconds(0, 0);
    // 최소 리드는 사업자마다 다르다(솔라피 5분 / SENS 10분)
    const minLeadMs = smsMinScheduleLeadMs();
    if (scheduled.getTime() < Date.now() + minLeadMs) {
      return NextResponse.json(
        { error: `예약 시각은 지금부터 ${Math.round(minLeadMs / 60_000)}분 이후로 골라 주세요` },
        { status: 400 }
      );
    }
    if (scheduled.getTime() > Date.now() + SCHEDULE_MAX_DAYS * 86400_000) {
      return NextResponse.json({ error: `예약은 ${SCHEDULE_MAX_DAYS}일 이내로만 할 수 있어요` }, { status: 400 });
    }
  }

  // 테스트(검증) 모드: 실제 발송 없이 인증만 확인
  if (testmode) {
    const bal = await smsBalance();
    await logSmsSend({
      centerId: ctx.centerId,
      uid: ctx.uid,
      receivers,
      msg,
      msgType,
      title,
      testmode: true,
      resultCode: bal.ok ? 0 : -1,
      resultMsg: bal.ok ? "검증 완료" : bal.message ?? "검증 실패",
      successCnt: 0,
      errorCnt: 0,
    });
    if (!bal.ok) {
      return NextResponse.json({ error: `인증 확인 실패: ${bal.message || "설정 확인 필요"}` }, { status: 502 });
    }
    return NextResponse.json({
      ok: true,
      testmode: true,
      msg_type: msgType,
      success_cnt: receivers.length,
      error_cnt: 0,
      message: bal.prepaid
        ? `검증 완료 (실제 발송 안 함) · 잔액 ${(bal.balance ?? 0).toLocaleString()}원 / ${(bal.point ?? 0).toLocaleString()}P`
        : `검증 완료 (실제 발송 안 함) · ${smsProviderLabel()} (월 후불)`,
    });
  }

  const result = await smsSend({
    receivers,
    msg,
    subject: title,
    msgType,
    scheduledDate: scheduled ? toKstIso(scheduled) : undefined,
  });

  await logSmsSend({
    centerId: ctx.centerId,
    uid: ctx.uid,
    receivers,
    msg,
    msgType,
    title,
    testmode: false,
    resultCode: result.ok ? 1 : -1,
    resultMsg: testSend ? `[테스트 발송] ${result.message}` : result.message,
    successCnt: result.success,
    errorCnt: result.failed,
    groupId: result.groupId ?? null,
    scheduledAt: scheduled ? scheduled.toISOString() : null,
  });

  if (!result.ok) {
    return NextResponse.json(
      { error: `발송 실패: ${result.message || "솔라피 오류"}` },
      { status: 502 }
    );
  }
  return NextResponse.json({
    ok: true,
    testmode: false,
    msg_type: msgType,
    success_cnt: result.success,
    error_cnt: result.failed,
    message: result.message,
    scheduled_at: scheduled ? scheduled.toISOString() : null,
  });
}

