import { supabase } from "@/app/lib/supabase";
import { smsConfigured, smsSend, smsSendEach, inferMsgType, normalizePhone } from "@/app/lib/sms-provider";

/**
 * CRM 문자 발송 공용 헬퍼.
 * `/api/crm/sms/send`(수동 발송)와 자동 메세지(자동 발송·테스트 발송)가 함께 쓴다.
 * 발송 결과는 항상 crm_sms_logs 에 남긴다.
 */

// 문자 발송 가능 센터·잠금 문구는 화면과 공유하려고 crm-sms-availability.ts 에 있다.
export {
  SMS_ENABLED_CENTER_IDS,
  smsAllowedForCenter,
  SMS_NOT_READY_MESSAGE,
} from "@/app/lib/crm-sms-availability";
import { smsAllowedForCenter, SMS_NOT_READY_MESSAGE } from "@/app/lib/crm-sms-availability";
import { applySmsOptout } from "@/app/lib/sms-optout";
import { loadSmsOptoutNumber } from "@/app/lib/crm-sms-optout";

export interface CrmSmsResult {
  ok: boolean;
  sent: number;
  failed: number;
  message: string;
}

/**
 * 회원 id 목록 중 **앱 푸시를 받을 수 있는 회원** 집합.
 * 기준 = 등록된 기기 토큰이 있는지 (앱 설치 + 로그인 상태).
 * '스마트 전송'이 푸시/문자를 가르는 판정에 쓴다.
 */
export async function loadPushableMembers(
  centerId: number,
  memberIds: number[]
): Promise<Set<number>> {
  const out = new Set<number>();
  if (memberIds.length === 0) return out;
  // 회원이 다른 센터로도 연동돼 있을 수 있어 uid 기준 토큰도 함께 본다.
  const uidByMember = new Map<string, number>();
  for (let i = 0; i < memberIds.length; i += 500) {
    const chunk = memberIds.slice(i, i + 500);
    const { data } = await supabase
      .from("crm_members")
      .select("id, linked_firebase_uid")
      .eq("center_id", centerId)
      .in("id", chunk);
    for (const m of data ?? []) {
      const uid = (m as { linked_firebase_uid?: string | null }).linked_firebase_uid;
      if (uid) uidByMember.set(uid, m.id);
    }
    const { data: byMember } = await supabase
      .from("crm_member_device_tokens")
      .select("member_id")
      .in("member_id", chunk);
    for (const t of byMember ?? []) out.add(t.member_id);
  }
  const uids = Array.from(uidByMember.keys());
  for (let i = 0; i < uids.length; i += 500) {
    const { data } = await supabase
      .from("crm_member_device_tokens")
      .select("firebase_uid")
      .in("firebase_uid", uids.slice(i, i + 500));
    for (const t of data ?? []) {
      const id = uidByMember.get(t.firebase_uid);
      if (id) out.add(id);
    }
  }
  return out;
}

/** 회원 id 목록 → 휴대폰 번호 (번호 없는 회원은 제외) */
export async function loadMemberPhones(
  centerId: number,
  memberIds: number[]
): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  if (memberIds.length === 0) return out;
  for (let i = 0; i < memberIds.length; i += 500) {
    const chunk = memberIds.slice(i, i + 500);
    const { data } = await supabase
      .from("crm_members")
      .select("id, phone")
      .eq("center_id", centerId)
      .in("id", chunk);
    for (const m of data ?? []) {
      const p = normalizePhone(String(m.phone ?? ""));
      if (p) out.set(m.id, p);
    }
  }
  return out;
}

/**
 * 실제 문자 발송 + 로그 기록.
 * 같은 문구를 여러 명에게 보낼 때 사용(솔라피 단체 발송).
 */
export async function sendCrmSms(opts: {
  centerId: number;
  uid: string;
  receivers: string[];
  msg: string;
  title?: string;
  /** 로그 구분용 (예: "자동메세지", "테스트발송") */
  tag?: string;
  /** 자동 메세지 발송이면 트리거 키 — 로그 화면이 '어떤 자동 메세지'인지 표시·필터한다 */
  autoTriggerKey?: string | null;
}): Promise<CrmSmsResult> {
  const receivers = Array.from(
    new Set(opts.receivers.map((r) => normalizePhone(String(r))).filter(Boolean))
  );
  const rawMsg = (opts.msg ?? "").trim();
  if (receivers.length === 0) return { ok: false, sent: 0, failed: 0, message: "수신번호가 없습니다" };
  if (!rawMsg) return { ok: false, sent: 0, failed: 0, message: "내용이 비어 있습니다" };
  // 🚨 허용 센터가 아니면 여기서 끊는다 — CRM 문자 발송은 모두 이 함수를 지나므로
  //    새 기능이 가드를 빼먹어도 실제 발송은 막힌다.
  if (!smsAllowedForCenter(opts.centerId)) {
    return { ok: false, sent: 0, failed: receivers.length, message: SMS_NOT_READY_MESSAGE };
  }
  if (!smsConfigured()) {
    return { ok: false, sent: 0, failed: receivers.length, message: "문자 발송 설정이 완료되지 않았습니다" };
  }

  // 광고 문자((광고) 표기)면 센터의 무료수신거부 번호를 맨 아래에 붙인다
  const msg = applySmsOptout(rawMsg, await loadSmsOptoutNumber(opts.centerId), opts.title);
  const msgType = inferMsgType(msg);
  const result = await smsSend({ receivers, msg, subject: opts.title, msgType });

  try {
    await supabase.from("crm_sms_logs").insert({
      center_id: opts.centerId,
      sender: process.env.SOLAPI_SENDER ?? "",
      receivers: receivers.join(","),
      receiver_cnt: receivers.length,
      msg,
      msg_type: msgType,
      title: opts.tag ? `[${opts.tag}] ${opts.title ?? ""}`.trim() : opts.title ?? null,
      testmode: false,
      result_code: result.ok ? 1 : -1,
      result_msg: result.message,
      success_cnt: result.success,
      error_cnt: result.failed,
      aligo_msg_id: result.groupId ?? null,
      sent_by_uid: opts.uid,
      auto_trigger_key: opts.autoTriggerKey ?? null,
    } as never);
  } catch {
    /* 로그 실패해도 발송 결과는 그대로 반환 */
  }

  return {
    ok: result.ok,
    sent: result.success,
    failed: result.failed,
    message: result.message,
  };
}

/** 한 번의 사업자 요청에 싣는 최대 건수 — SENS 요청 한도(100)에 맞춘다 */
const BATCH_MAX_ITEMS = 100;

export interface CrmSmsBatchGroup {
  /** 같은 문구를 받을 번호들 */
  receivers: string[];
  msg: string;
  /** 자동 메세지 트리거 키 — 로그 화면 표시·필터용 */
  autoTriggerKey?: string | null;
}

/**
 * 문구가 서로 다른 문자 여러 건을 **한 번의 요청으로** 보내고, 로그는 예전처럼 문구(묶음)마다 한 줄씩 남긴다.
 *
 * 자동 메세지는 회원 이름이 들어가 문구가 회원마다 다르다. 예전엔 sendCrmSms 를 한 건씩 불러
 * 건당 0.5초가 걸렸고, 2026-11-30 쿠폰 393장이 한꺼번에 만료된 날 안내 문자만으로 크론 5분 제한을 넘겨
 * 뒤에 있던 '출석일수 쿠폰 전송'이 통째로 빠졌다. → 요청 1번 + 로그 INSERT 1번으로 줄인다.
 *
 * 반환 = 입력 groups 와 같은 순서의 묶음별 결과.
 * 호출부는 한 번에 넘기는 양을 작게(수신자 합계 100명 안팎) 유지해야 한다 — 이 함수가 끝나야 로그가 남는다.
 */
export async function sendCrmSmsBatch(opts: {
  centerId: number;
  uid: string;
  groups: CrmSmsBatchGroup[];
  title?: string;
  tag?: string;
}): Promise<CrmSmsResult[]> {
  const fail = (n: number, message: string): CrmSmsResult => ({ ok: false, sent: 0, failed: n, message });
  // 광고 문자((광고) 표기)면 센터의 무료수신거부 번호를 맨 아래에 붙인다
  const optoutNumber = smsAllowedForCenter(opts.centerId) ? await loadSmsOptoutNumber(opts.centerId) : null;
  const prepared = opts.groups.map((g) => ({
    receivers: Array.from(new Set(g.receivers.map((r) => normalizePhone(String(r))).filter(Boolean))),
    msg: applySmsOptout((g.msg ?? "").trim(), optoutNumber, opts.title),
    autoTriggerKey: g.autoTriggerKey ?? null,
  }));
  // 🚨 sendCrmSms 와 같은 가드 — 허용 센터가 아니면 여기서 끊는다
  if (!smsAllowedForCenter(opts.centerId)) {
    return prepared.map((g) => fail(g.receivers.length, SMS_NOT_READY_MESSAGE));
  }
  if (!smsConfigured()) {
    return prepared.map((g) => fail(g.receivers.length, "문자 발송 설정이 완료되지 않았습니다"));
  }

  const results: (CrmSmsResult | null)[] = prepared.map((g) =>
    g.receivers.length === 0
      ? fail(0, "수신번호가 없습니다")
      : !g.msg
        ? fail(0, "내용이 비어 있습니다")
        : null
  );
  const items: { to: string; text: string; gi: number }[] = [];
  prepared.forEach((g, gi) => {
    if (results[gi]) return;
    for (const to of g.receivers) items.push({ to, text: g.msg, gi });
  });

  // 묶음별 집계 — 한 묶음이 여러 요청에 걸칠 수 있다(같은 문구 100명 초과)
  const agg = prepared.map(() => ({ sent: 0, failed: 0, message: "", groupIds: [] as string[] }));
  for (let i = 0; i < items.length; i += BATCH_MAX_ITEMS) {
    const chunk = items.slice(i, i + BATCH_MAX_ITEMS);
    let r;
    try {
      r = await smsSendEach({ items: chunk.map(({ to, text }) => ({ to, text })), subject: opts.title });
    } catch (e) {
      r = {
        ok: false,
        total: chunk.length,
        success: 0,
        failed: chunk.length,
        message: e instanceof Error ? e.message : "문자 서버 통신 실패",
      } as Awaited<ReturnType<typeof smsSendEach>>;
    }
    // 누가 실패했나 — 전부 성공 / 사업자가 알려준 번호만 실패 / (번호를 모르면) 전부 실패
    const failedSet = new Set((r.failedTo ?? []).map((p) => normalizePhone(p)));
    const allOk = r.failed === 0 && r.ok;
    const unknownPartial = !allOk && failedSet.size === 0;
    for (const it of chunk) {
      const a = agg[it.gi];
      const itemFailed = allOk ? false : unknownPartial ? true : failedSet.has(it.to);
      if (itemFailed) {
        a.failed += 1;
        if (!a.message) a.message = r.message || "발송 실패";
      } else {
        a.sent += 1;
      }
      if (r.groupId && !a.groupIds.includes(r.groupId)) a.groupIds.push(r.groupId);
    }
  }

  const logRows: Record<string, unknown>[] = [];
  prepared.forEach((g, gi) => {
    if (results[gi]) return;
    const a = agg[gi];
    const ok = a.failed === 0;
    const message = ok ? "발송 접수 완료" : a.message || "발송 실패";
    results[gi] = { ok, sent: a.sent, failed: a.failed, message };
    logRows.push({
      center_id: opts.centerId,
      sender: process.env.SOLAPI_SENDER ?? "",
      receivers: g.receivers.join(","),
      receiver_cnt: g.receivers.length,
      msg: g.msg,
      msg_type: inferMsgType(g.msg),
      title: opts.tag ? `[${opts.tag}] ${opts.title ?? ""}`.trim() : opts.title ?? null,
      testmode: false,
      result_code: ok ? 1 : -1,
      result_msg: message,
      success_cnt: a.sent,
      error_cnt: a.failed,
      aligo_msg_id: a.groupIds.length ? a.groupIds.join(",") : null,
      sent_by_uid: opts.uid,
      auto_trigger_key: g.autoTriggerKey,
    });
  });
  try {
    for (let i = 0; i < logRows.length; i += 200) {
      await supabase.from("crm_sms_logs").insert(logRows.slice(i, i + 200) as never);
    }
  } catch {
    /* 로그 실패해도 발송 결과는 그대로 반환 */
  }

  return results.map((r) => r ?? fail(0, "발송 실패"));
}
