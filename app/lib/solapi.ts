/**
 * 솔라피(Solapi) SMS API 연동 헬퍼.
 * HMAC-SHA256 서명 인증 → IP 제한 불필요(서버리스/Vercel 적합).
 * 환경변수: SOLAPI_API_KEY, SOLAPI_API_SECRET, SOLAPI_SENDER
 * 문서: https://developers.solapi.com
 */
import crypto from "node:crypto";
import { smsByteLength, smsTypeFor } from "@/app/lib/sms-length";
import type { SmsSendResult } from "@/app/lib/sms-types";

const SOLAPI_BASE = "https://api.solapi.com";

export function solapiConfigured(): boolean {
  return !!(process.env.SOLAPI_API_KEY && process.env.SOLAPI_API_SECRET && process.env.SOLAPI_SENDER);
}

function authHeader(): string {
  const key = process.env.SOLAPI_API_KEY ?? "";
  const secret = process.env.SOLAPI_API_SECRET ?? "";
  const date = new Date().toISOString();
  const salt = crypto.randomBytes(32).toString("hex");
  const signature = crypto.createHmac("sha256", secret).update(date + salt).digest("hex");
  return `HMAC-SHA256 apiKey=${key}, date=${date}, salt=${salt}, signature=${signature}`;
}

export function normalizePhone(p: string): string {
  return (p ?? "").replace(/\D/g, "");
}

/** 문자 byte 길이·유형 — 화면 표시와 같은 기준(한글 2byte, 90byte 초과 시 LMS). sms-length.ts 한 곳에서 계산 */
export function byteLength(s: string): number {
  return smsByteLength(s);
}

export function inferMsgType(msg: string): "SMS" | "LMS" {
  return smsTypeFor(msg);
}

/** 공통 결과 형태(sms-types.ts) — 예전 이름도 유지 */
export type SolapiSendResult = SmsSendResult;

/** 여러 수신자에게 동일 내용 발송(send-many/detail) */
export async function solapiSend(opts: {
  receivers: string[];
  msg: string;
  subject?: string;
  msgType?: "SMS" | "LMS";
  /** 예약 발송 시각(ISO, 예: 2026-12-10T10:00:00+09:00). 없으면 즉시 */
  scheduledDate?: string;
}): Promise<SolapiSendResult> {
  const type = opts.msgType ?? inferMsgType(opts.msg);
  return solapiSendEach({
    items: opts.receivers.map((to) => ({ to, text: opts.msg })),
    subject: opts.subject,
    msgType: type,
    scheduledDate: opts.scheduledDate,
  });
}

/**
 * 수신자마다 내용이 다른 발송(회원 이름·쿠폰코드 등 변수 치환 문구) — 한 번의 요청으로 보낸다.
 * msgType 을 안 주면 건마다 길이로 SMS/LMS 를 고른다.
 */
export async function solapiSendEach(opts: {
  items: { to: string; text: string }[];
  subject?: string;
  msgType?: "SMS" | "LMS";
  /**
   * 예약 발송 시각(ISO). 솔라피가 그룹을 SCHEDULED 로 잡아 두었다가 그 시각에 보낸다.
   * 2026-12-05 실측: 캐시는 예약할 때가 아니라 **발송 시각에** 빠진다 → 그때 잔액이 부족하면 실패.
   * 취소 = solapiCancelSchedule(groupId).
   */
  scheduledDate?: string;
}): Promise<SolapiSendResult> {
  const sender = normalizePhone(process.env.SOLAPI_SENDER ?? "");
  const messages = opts.items.map(({ to, text }) => {
    const type = opts.msgType ?? inferMsgType(text);
    return {
      to: normalizePhone(to),
      from: sender,
      text,
      type,
      ...(type === "LMS" && opts.subject ? { subject: opts.subject } : {}),
    };
  });

  const res = await fetch(`${SOLAPI_BASE}/messages/v4/send-many/detail`, {
    method: "POST",
    headers: { Authorization: authHeader(), "Content-Type": "application/json" },
    body: JSON.stringify({ messages, ...(opts.scheduledDate ? { scheduledDate: opts.scheduledDate } : {}) }),
  });
  const data = await res.json().catch(() => ({}));

  // 실패(인증/발신번호 등) 응답
  if (!res.ok) {
    const msg =
      (data?.errorMessage as string) ||
      (data?.message as string) ||
      `발송 실패(HTTP ${res.status})`;
    return { ok: false, total: messages.length, success: 0, failed: messages.length, message: msg };
  }

  const count = data?.groupInfo?.count ?? {};
  const total = Number(count.total ?? messages.length);
  const failed = Number(count.registeredFailed ?? (data?.failedMessageList?.length ?? 0));
  const success = Math.max(0, total - failed);
  const firstErr = data?.failedMessageList?.[0]?.statusMessage as string | undefined;
  const failedTo = (Array.isArray(data?.failedMessageList) ? data.failedMessageList : [])
    .map((m: { to?: unknown }) => normalizePhone(String(m?.to ?? "")))
    .filter(Boolean) as string[];
  return {
    ok: failed === 0,
    total,
    success,
    failed,
    message: failed === 0 ? (opts.scheduledDate ? "예약 접수 완료" : "발송 접수 완료") : firstErr || "일부 발송 실패",
    groupId: data?.groupInfo?.groupId,
    ...(failedTo.length ? { failedTo } : {}),
  };
}

/** 예약 발송 취소 — 그룹 안 메시지가 모두 '실패(취소)' 처리되고 발송되지 않는다 */
export async function solapiCancelSchedule(groupId: string): Promise<{ ok: boolean; message: string }> {
  const res = await fetch(`${SOLAPI_BASE}/messages/v4/groups/${encodeURIComponent(groupId)}/schedule`, {
    method: "DELETE",
    headers: { Authorization: authHeader() },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    return { ok: false, message: (data?.errorMessage as string) || `예약 취소 실패(HTTP ${res.status})` };
  }
  return { ok: true, message: "예약 취소됨" };
}

export interface SolapiBalance {
  ok: boolean;
  balance: number;
  point: number;
  message?: string;
}

/** 잔액(캐시/포인트) 조회 — 인증 확인 겸용 */
export async function solapiBalance(): Promise<SolapiBalance> {
  const res = await fetch(`${SOLAPI_BASE}/cash/v1/balance`, {
    headers: { Authorization: authHeader() },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    return { ok: false, balance: 0, point: 0, message: (data?.errorMessage as string) || `조회 실패` };
  }
  return { ok: true, balance: Number(data?.balance ?? 0), point: Number(data?.point ?? 0) };
}

export interface SolapiPricing {
  /** 단문(90byte 이하) 1건 단가(원) */
  sms: number;
  /** 장문 1건 단가(원) */
  lms: number;
  /** 이미지(MMS) 1건 단가(원) */
  mms: number;
}

/**
 * 실제 캐시 차감액 / API 표시 단가 비율.
 *
 * 2026-09-06 실측: API 가 알려주는 단가에서 정확히 1% 낮은 금액이 캐시에서 빠진다.
 *   SMS 표시 18원  → 캐시 차감 17.82원 (18 × 0.99)
 *   LMS 표시 45원  → 캐시 차감 44.55원 (45 × 0.99)
 * 화면의 '캐시 잔액'과 같은 기준으로 보여주기 위해 이 비율을 적용한다.
 */
const CASH_DEDUCTION_RATE = 0.99;

/**
 * 발송 1건당 실제 캐시 차감액(원) — '예상 지출 금액' 계산용.
 *
 * 1순위: 환경변수 SOLAPI_PRICE_SMS / _LMS / _MMS (실차감액을 직접 지정. 비율 미적용)
 * 2순위: 솔라피 API 조회값 × CASH_DEDUCTION_RATE
 * 둘 다 없으면 null → 화면에서 금액 표시를 숨긴다.
 */
export async function solapiPricing(): Promise<(SolapiPricing & { source: "env" | "api" }) | null> {
  const envNum = (k: string) => {
    const v = Number(process.env[k]);
    return Number.isFinite(v) && v > 0 ? v : 0;
  };
  const envSms = envNum("SOLAPI_PRICE_SMS");
  if (envSms > 0) {
    return {
      sms: envSms,
      lms: envNum("SOLAPI_PRICE_LMS") || envSms * 2.5,
      mms: envNum("SOLAPI_PRICE_MMS") || envSms * 6,
      source: "env",
    };
  }
  try {
    const res = await fetch(`${SOLAPI_BASE}/pricing/v1/messaging`, {
      headers: { Authorization: authHeader() },
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    if (!data) return null;
    const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
    const round2 = (n: number) => Math.round(n * CASH_DEDUCTION_RATE * 100) / 100;
    const out = {
      sms: round2(num(data.sms)),
      lms: round2(num(data.lms)),
      mms: round2(num(data.mms)),
      source: "api" as const,
    };
    return out.sms > 0 ? out : null;
  } catch {
    return null;
  }
}
