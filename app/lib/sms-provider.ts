/**
 * 문자 발송 사업자 전환 지점 — 호출부는 솔라피/SENS 를 직접 부르지 말고 여기만 쓴다.
 *
 * 환경변수 SMS_PROVIDER = "sens" 이면 네이버 클라우드 SENS, 그 외(미설정 포함)는 솔라피.
 * 2026-12-12 결정: 솔라피가 비싸 SENS 로 옮기되, 솔라피는 **예비로 남겨 이 값 하나로 되돌린다.**
 * 🚨 자동 폴백(한쪽 실패 시 다른 쪽으로 재발송)은 하지 않는다 — 접수만 되고 응답이 늦은 경우
 *    두 번 나갈 수 있어서. 사업자는 사람이 환경변수로만 바꾼다.
 */
import {
  solapiConfigured,
  solapiSend,
  solapiSendEach,
  solapiCancelSchedule,
  solapiBalance,
  solapiPricing,
  normalizePhone,
  inferMsgType,
  byteLength,
} from "@/app/lib/solapi";
import {
  sensConfigured,
  sensSendEach,
  sensCancelSchedule,
  sensPricing,
  SENS_MIN_SCHEDULE_LEAD_MS,
} from "@/app/lib/sens";
import type { SmsSendResult } from "@/app/lib/sms-types";

export type { SmsSendResult };
export { normalizePhone, inferMsgType, byteLength };

export type SmsProvider = "solapi" | "sens";

export function smsProvider(): SmsProvider {
  return (process.env.SMS_PROVIDER ?? "").trim().toLowerCase() === "sens" ? "sens" : "solapi";
}

export function smsProviderLabel(p: SmsProvider = smsProvider()): string {
  return p === "sens" ? "네이버 클라우드 SENS" : "솔라피";
}

export function smsConfigured(): boolean {
  return smsProvider() === "sens" ? sensConfigured() : solapiConfigured();
}

/** 여러 수신자에게 같은 내용 */
export async function smsSend(opts: {
  receivers: string[];
  msg: string;
  subject?: string;
  msgType?: "SMS" | "LMS";
  scheduledDate?: string;
}): Promise<SmsSendResult> {
  if (smsProvider() === "sens") {
    return sensSendEach({
      items: opts.receivers.map((to) => ({ to, text: opts.msg })),
      subject: opts.subject,
      msgType: opts.msgType ?? inferMsgType(opts.msg),
      scheduledDate: opts.scheduledDate,
    });
  }
  return solapiSend(opts);
}

/** 수신자마다 다른 내용(회원별 치환 문구) */
export async function smsSendEach(opts: {
  items: { to: string; text: string }[];
  subject?: string;
  msgType?: "SMS" | "LMS";
  scheduledDate?: string;
}): Promise<SmsSendResult> {
  return smsProvider() === "sens" ? sensSendEach(opts) : solapiSendEach(opts);
}

export async function smsCancelSchedule(groupId: string): Promise<{ ok: boolean; message: string }> {
  return smsProvider() === "sens" ? sensCancelSchedule(groupId) : solapiCancelSchedule(groupId);
}

/** 예약 최소 리드 — 솔라피 5분 / SENS 10분 */
export function smsMinScheduleLeadMs(): number {
  return smsProvider() === "sens" ? SENS_MIN_SCHEDULE_LEAD_MS : 5 * 60_000;
}

export interface SmsBalanceInfo {
  ok: boolean;
  /** 선불(충전) 방식인가 — SENS 는 월 후불이라 false, 잔액 개념이 없다 */
  prepaid: boolean;
  balance: number | null;
  point: number | null;
  message?: string;
}

export async function smsBalance(): Promise<SmsBalanceInfo> {
  if (smsProvider() === "sens") {
    return { ok: true, prepaid: false, balance: null, point: null };
  }
  const r = await solapiBalance();
  return { ok: r.ok, prepaid: true, balance: r.balance, point: r.point, message: r.message };
}

export async function smsPricing(): Promise<{ sms: number; lms: number; mms: number } | null> {
  return smsProvider() === "sens" ? sensPricing() : solapiPricing();
}
