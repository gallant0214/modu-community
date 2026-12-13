/**
 * 네이버 클라우드 SENS(Simple & Easy Notification Service) SMS v2 연동.
 * 솔라피처럼 HMAC 서명 인증이라 고정 IP 없이 서버리스(Vercel)에서 바로 쓸 수 있다.
 *
 * 환경변수: NCP_ACCESS_KEY, NCP_SECRET_KEY, SENS_SERVICE_ID, SENS_SENDER(없으면 SOLAPI_SENDER)
 * 문서: https://api.ncloud-docs.com/docs/sens-sms-send (2026-12-12 확인)
 *
 * 솔라피와 다른 점 — 호출부가 신경 쓸 것
 *  - 요청 1건에 **최대 100명**, 요청 1건에 **유형(SMS/LMS) 하나** → 여기서 나눠 보낸다.
 *  - 예약은 **지금부터 10분 이후**만 가능.
 *  - 요금은 월 후불(카드) → **잔액 조회 API 가 없다**.
 *  - 제목·내용을 EUC-KR 로 보내서 **지원 안 되는 이모지가 있으면 발송 자체가 실패**한다 → 보내기 전에 걸러낸다.
 */
import crypto from "node:crypto";
import { smsByteLength, smsTypeFor } from "@/app/lib/sms-length";
import type { SmsSendResult } from "@/app/lib/sms-types";

const SENS_HOST = "https://sens.apigw.ntruss.com";
const MAX_PER_REQUEST = 100;
/** 예약 최소 리드 — SENS 규정(10분 이내는 예약 불가) */
export const SENS_MIN_SCHEDULE_LEAD_MS = 10 * 60_000;

function env() {
  return {
    accessKey: process.env.NCP_ACCESS_KEY ?? "",
    secretKey: process.env.NCP_SECRET_KEY ?? "",
    serviceId: process.env.SENS_SERVICE_ID ?? "",
    sender: (process.env.SENS_SENDER || process.env.SOLAPI_SENDER || "").replace(/\D/g, ""),
  };
}

export function sensConfigured(): boolean {
  const e = env();
  return !!(e.accessKey && e.secretKey && e.serviceId && e.sender);
}

/** x-ncp-apigw-signature-v2 = Base64(HMAC-SHA256(secret, "METHOD URI\ntimestamp\naccessKey")) */
function headers(method: string, uri: string, withBody: boolean): Record<string, string> {
  const { accessKey, secretKey } = env();
  const timestamp = String(Date.now());
  const signature = crypto
    .createHmac("sha256", secretKey)
    .update(`${method} ${uri}\n${timestamp}\n${accessKey}`, "utf8")
    .digest("base64");
  return {
    "x-ncp-apigw-timestamp": timestamp,
    "x-ncp-iam-access-key": accessKey,
    "x-ncp-apigw-signature-v2": signature,
    ...(withBody ? { "Content-Type": "application/json; charset=utf-8" } : {}),
  };
}

/** EUC-KR 에 있는 기호 — 이모지 판정에 걸리지만 그대로 보내도 되는 것들 */
// ▶◀ 는 유니코드가 이모지로도 분류하지만 EUC-KR(0xA2BA·0xA2B8)에 있는 글자다 — 쿠폰 안내 문구(▶ 쿠폰명)에 쓴다
const EUCKR_SAFE_SYMBOLS = new Set(Array.from("★☆♥♡♠♤♣♧◆◇■□▲△▼▽▶◀●○◎※☎☏♨☜☞↑↓←→♪♬"));

/**
 * SENS 가 받을 수 없는 이모지를 걷어낸다(🎉🎁✅ 등). 그대로 두면 **문자 전체가 발송 실패**한다.
 * 한글·영문·숫자·EUC-KR 기호는 그대로 둔다.
 */
export function stripUnsupportedForSens(s: string): string {
  return Array.from(s ?? "")
    .filter((ch) => {
      if (EUCKR_SAFE_SYMBOLS.has(ch)) return true;
      if (/[\u{FE0F}\u{FE0E}\u{200D}\u{20E3}\u{1F3FB}-\u{1F3FF}]/u.test(ch)) return false; // 변형·결합·피부색
      return !/\p{Extended_Pictographic}/u.test(ch);
    })
    .join("")
    .replace(/[ \t]+\n/g, "\n"); // 이모지 지운 자리에 남은 줄 끝 공백 정리
}

/** 바이트 기준 자르기(EUC-KR 근사 = 한글 2byte) — 제목 40byte 제한 */
function truncateBytes(s: string, max: number): string {
  let out = "";
  for (const ch of s) {
    if (smsByteLength(out + ch) > max) break;
    out += ch;
  }
  return out;
}

/** ISO 시각 → SENS reserveTime "YYYY-MM-DD HH:mm" (Asia/Seoul) */
function toReserveTime(iso: string): string {
  const k = new Date(new Date(iso).getTime() + 9 * 3600 * 1000).toISOString();
  return `${k.slice(0, 10)} ${k.slice(11, 16)}`;
}

/**
 * 수신자마다 내용이 다를 수 있는 발송(회원 이름·쿠폰코드 치환 문구 포함).
 * msgType 이 없으면 건마다 길이로 SMS/LMS 를 고르고, 유형별·100명씩 나눠 요청한다.
 * 반환 groupId = 요청 id 들을 쉼표로 이은 값(예약 취소 때 전부 취소하기 위해).
 */
export async function sensSendEach(opts: {
  items: { to: string; text: string }[];
  subject?: string;
  msgType?: "SMS" | "LMS";
  /** 예약 발송 시각(ISO). 지금부터 10분 이후여야 한다 */
  scheduledDate?: string;
}): Promise<SmsSendResult> {
  const { serviceId, sender } = env();
  const total = opts.items.length;
  if (total === 0) return { ok: false, total: 0, success: 0, failed: 0, message: "수신자가 없습니다" };

  if (opts.scheduledDate && new Date(opts.scheduledDate).getTime() < Date.now() + SENS_MIN_SCHEDULE_LEAD_MS) {
    return { ok: false, total, success: 0, failed: total, message: "예약은 지금부터 10분 이후로만 잡을 수 있어요" };
  }

  // 유형별로 나눈다 — SENS 는 요청 하나에 유형 하나
  const byType = new Map<"SMS" | "LMS", { to: string; content: string }[]>();
  for (const it of opts.items) {
    const content = stripUnsupportedForSens(it.text);
    const type = opts.msgType ?? smsTypeFor(content);
    const list = byType.get(type) ?? [];
    list.push({ to: it.to.replace(/\D/g, ""), content });
    byType.set(type, list);
  }
  const subject = opts.subject ? truncateBytes(stripUnsupportedForSens(opts.subject), 40) : undefined;

  const uri = `/sms/v2/services/${encodeURIComponent(serviceId)}/messages`;
  const requestIds: string[] = [];
  let success = 0;
  let failed = 0;
  let firstError = "";
  // SENS 는 요청 단위로 접수/거절이 갈린다 → 거절된 요청의 번호를 모아 둔다
  const failedTo: string[] = [];

  for (const [type, list] of byType) {
    for (let i = 0; i < list.length; i += MAX_PER_REQUEST) {
      const chunk = list.slice(i, i + MAX_PER_REQUEST);
      const body = {
        type,
        contentType: "COMM",
        countryCode: "82",
        from: sender,
        // 기본 내용은 첫 건으로 두고, 건별 content 가 우선한다(회원별 치환 문구)
        content: chunk[0].content,
        ...(type === "LMS" && subject ? { subject } : {}),
        messages: chunk.map((m) => ({ to: m.to, content: m.content })),
        ...(opts.scheduledDate
          ? { reserveTime: toReserveTime(opts.scheduledDate), reserveTimeZone: "Asia/Seoul" }
          : {}),
      };
      try {
        const res = await fetch(`${SENS_HOST}${uri}`, {
          method: "POST",
          headers: headers("POST", uri, true),
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(20_000),
        });
        const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        if (res.status === 202 && String(data.statusCode) === "202") {
          success += chunk.length;
          if (data.requestId) requestIds.push(String(data.requestId));
        } else {
          failed += chunk.length;
          failedTo.push(...chunk.map((m) => m.to));
          if (!firstError) {
            // 오류 응답은 문서 표기와 실제 필드명이 달라 후보를 모두 본다
            firstError =
              String(data.errorMessage ?? data.message ?? data.error ?? data.statusName ?? "") ||
              `발송 실패(HTTP ${res.status})`;
          }
        }
      } catch (e) {
        failed += chunk.length;
        failedTo.push(...chunk.map((m) => m.to));
        if (!firstError) firstError = e instanceof Error ? e.message : "문자 서버 통신 실패";
      }
    }
  }

  return {
    ok: failed === 0,
    total,
    success,
    failed,
    message:
      failed === 0 ? (opts.scheduledDate ? "예약 접수 완료" : "발송 접수 완료") : firstError || "일부 발송 실패",
    groupId: requestIds.length ? requestIds.join(",") : undefined,
    ...(failedTo.length ? { failedTo } : {}),
  };
}

/** 예약 취소 — groupId 에 묶인 요청 id 를 모두 취소한다(204 = 성공) */
export async function sensCancelSchedule(groupId: string): Promise<{ ok: boolean; message: string }> {
  const { serviceId } = env();
  const ids = groupId.split(",").map((s) => s.trim()).filter(Boolean);
  if (ids.length === 0) return { ok: false, message: "취소할 예약 정보가 없어요" };
  const failures: string[] = [];
  for (const id of ids) {
    const uri = `/sms/v2/services/${encodeURIComponent(serviceId)}/reservations/${encodeURIComponent(id)}`;
    try {
      const res = await fetch(`${SENS_HOST}${uri}`, {
        method: "DELETE",
        headers: headers("DELETE", uri, false),
        signal: AbortSignal.timeout(15_000),
      });
      if (res.status !== 204 && !res.ok) {
        const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        failures.push(String(data.errorMessage ?? data.message ?? `HTTP ${res.status}`));
      }
    } catch (e) {
      failures.push(e instanceof Error ? e.message : "통신 실패");
    }
  }
  return failures.length === 0
    ? { ok: true, message: "예약 취소됨" }
    : { ok: false, message: `예약 취소 실패: ${failures[0]}` };
}

/**
 * 1건 단가(원) — SENS 는 단가 조회 API 가 없어 환경변수로만 받는다.
 * SENS_PRICE_SMS / SENS_PRICE_LMS 가 없으면 null → 화면이 예상 금액을 숨긴다.
 */
export function sensPricing(): { sms: number; lms: number; mms: number } | null {
  const n = (k: string) => {
    const v = Number(process.env[k]);
    return Number.isFinite(v) && v > 0 ? v : 0;
  };
  const sms = n("SENS_PRICE_SMS");
  if (!sms) return null;
  return { sms, lms: n("SENS_PRICE_LMS") || sms * 3, mms: n("SENS_PRICE_MMS") || sms * 10 };
}
