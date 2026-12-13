import { errDetail } from "@/app/lib/api-error";
import { NextResponse, after } from "next/server";
import { SMS_NOT_READY_MESSAGE, smsAllowedForCenter } from "@/app/lib/crm-sms-availability";
import { supabase } from "@/app/lib/supabase";
import { requireCrmContext, isCrmError } from "@/app/lib/crm-auth";
import { loadPermissionsForContext } from "@/app/lib/crm-permissions";
import { notifyMembersByIds } from "@/app/lib/member-notify";
import { inferMsgType, normalizePhone, smsConfigured, smsSend } from "@/app/lib/sms-provider";
import { logSmsSend } from "@/app/lib/crm-sms-log";
import { applySmsOptout } from "@/app/lib/sms-optout";
import { loadSmsOptoutNumber } from "@/app/lib/crm-sms-optout";

/** 솔라피 1회 요청 수신자 상한 */
const SMS_CHUNK = 1000;

export const dynamic = "force-dynamic";

/**
 * GET /api/crm/messages
 * 지난 발송 이력 목록 (최신순). 각 broadcast 의 수신자 수/읽음 카운트 포함.
 */
export async function GET(request: Request) {
  const ctx = await requireCrmContext(request);
  if (isCrmError(ctx)) return ctx;

  // 발송 이력(내용·발송자) 열람도 메세지 전송 권한 필요
  const perms = await loadPermissionsForContext(ctx);
  if (perms["messages.send"] === false) {
    return NextResponse.json({ error: "메세지 전송 권한이 없습니다" }, { status: 403 });
  }

  const { data, error } = await supabase
    .from("crm_message_broadcasts")
    .select(
      "id, title, body, audience_kind, audience_filter, recipient_count, sent_by_name, sent_by_uid, created_at"
    )
    .eq("center_id", ctx.centerId)
    .order("created_at", { ascending: false })
    .limit(100);

  if (error) {
    return NextResponse.json({ error: "조회 실패", detail: errDetail(error) }, { status: 500 });
  }

  // 각 broadcast 의 읽음 카운트
  const ids = (data ?? []).map((b) => b.id);
  const readCounts = new Map<number, number>();
  if (ids.length) {
    const { data: reads } = await supabase
      .from("crm_message_recipients")
      .select("broadcast_id")
      .in("broadcast_id", ids)
      .eq("status", "read");
    for (const r of reads ?? []) {
      readCounts.set(r.broadcast_id, (readCounts.get(r.broadcast_id) ?? 0) + 1);
    }
  }

  return NextResponse.json({
    broadcasts: (data ?? []).map((b) => ({
      ...b,
      read_count: readCounts.get(b.id) ?? 0,
    })),
  });
}

/**
 * POST /api/crm/messages
 * body: {
 *   title, body,
 *   audience_kind: 'all' | 'active' | 'expiring' | 'expired' | 'unassigned' | 'individual',
 *   member_ids?: number[]   // audience_kind='individual' 일 때
 *   within_days?: number    // audience_kind='expiring' 일 때 (기본 7)
 * }
 *
 * 처리:
 *  1) audience_kind 로 수신자 member_id 목록 계산
 *  2) crm_message_broadcasts 1행 insert
 *  3) crm_message_recipients 에 fan-out (status='pending')
 *
 * trainer 는 발송 금지 (owner/admin/manager).
 */
export async function POST(request: Request) {
  const ctx = await requireCrmContext(request);
  if (isCrmError(ctx)) return ctx;

  // 직급권한: 메세지 전송 권한이 꺼진 등급은 발송 불가
  const perms = await loadPermissionsForContext(ctx);
  if (perms["messages.send"] === false) {
    return NextResponse.json(
      { error: "메세지 전송 권한이 없습니다" },
      { status: 403 }
    );
  }

  let body: {
    title?: string;
    body?: string;
    audience_kind?: string;
    member_ids?: number[];
    within_days?: number;
    inactive_days?: number;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "잘못된 요청" }, { status: 400 });
  }

  // 제목은 선택 — 비우면 문자는 제목 없이, 앱 알림은 센터 이름을 제목으로, 발송 이력은 내용 첫 줄로 남긴다
  const title = body.title?.trim() ?? "";
  const bodyText = body.body?.trim();
  const kind = body.audience_kind ?? "";

  if (!bodyText) return NextResponse.json({ error: "내용을 입력해 주세요" }, { status: 400 });
  if (title.length > 60) return NextResponse.json({ error: "제목은 60자 이내로 입력해 주세요" }, { status: 400 });
  if (bodyText.length > 2000) return NextResponse.json({ error: "내용은 2000자 이내로 입력해 주세요" }, { status: 400 });

  const validKinds = ["all", "active", "expiring", "expired", "unassigned", "individual", "dormant"];
  if (!validKinds.includes(kind)) {
    return NextResponse.json({ error: "대상 유형이 잘못됨" }, { status: 400 });
  }

  // 발송 수단 — push(앱 알림) / sms(문자). 미지정이면 기존 동작(푸시)과 동일.
  const rawChannels = Array.isArray((body as { channels?: unknown }).channels)
    ? ((body as { channels: unknown[] }).channels.map(String))
    : ["push"];
  const channels = Array.from(new Set(rawChannels.filter((c) => c === "push" || c === "sms")));
  if (channels.length === 0) {
    return NextResponse.json({ error: "발송 방법을 선택해 주세요" }, { status: 400 });
  }
  const wantsPush = channels.includes("push");
  const wantsSms = channels.includes("sms");
  if (wantsSms && !smsAllowedForCenter(ctx.centerId)) {
    return NextResponse.json({ error: SMS_NOT_READY_MESSAGE }, { status: 403 });
  }
  if (wantsSms && !smsConfigured()) {
    return NextResponse.json({ error: "문자 발송 설정이 완료되지 않았어요" }, { status: 400 });
  }

  const withinDays = Math.max(1, Math.min(60, body.within_days ?? 7));
  const inactiveDays = Math.max(1, Math.min(365, body.inactive_days ?? 14));
  const memberIds = await resolveAudience(ctx.centerId, kind, {
    member_ids: body.member_ids ?? [],
    within_days: withinDays,
    inactive_days: inactiveDays,
  });

  if (memberIds.length === 0) {
    return NextResponse.json(
      { error: "받을 회원이 없어요. 대상을 확인해 주세요." },
      { status: 400 }
    );
  }

  const audienceFilter =
    kind === "individual"
      ? { member_ids: body.member_ids ?? [] }
      : kind === "expiring"
      ? { within_days: withinDays }
      : kind === "dormant"
      ? { inactive_days: inactiveDays }
      : null;

  // 발송자 이름 조회 (스냅샷)
  const { data: sender } = await supabase
    .from("crm_center_members")
    .select("display_name")
    .eq("center_id", ctx.centerId)
    .eq("firebase_uid", ctx.uid)
    .maybeSingle();

  // 제목을 비운 경우 — 이력 표시용 제목 = 내용 첫 줄(30자), 앱 알림 제목 = 센터 이름
  const historyTitle = title || bodyText.split("\n").find((l) => l.trim())!.trim().slice(0, 30);
  let pushTitle = title;
  if (!pushTitle) {
    const { data: center } = await supabase.from("crm_centers").select("name").eq("id", ctx.centerId).maybeSingle();
    pushTitle = (center as { name?: string } | null)?.name || historyTitle;
  }

  const { data: broadcast, error: bErr } = await supabase
    .from("crm_message_broadcasts")
    .insert({
      center_id: ctx.centerId,
      title: historyTitle,
      body: bodyText,
      audience_kind: kind,
      audience_filter: audienceFilter as never,
      recipient_count: memberIds.length,
      sent_by_uid: ctx.uid,
      sent_by_name: sender?.display_name ?? null,
    } as never)
    .select("id")
    .single();

  if (bErr || !broadcast) {
    return NextResponse.json(
      { error: "발송 실패", detail: errDetail(bErr) },
      { status: 500 }
    );
  }

  // fan-out (배치 insert)
  const rows = memberIds.map((mid) => ({
    broadcast_id: broadcast.id,
    center_id: ctx.centerId,
    member_id: mid,
    status: "pending",
  }));

  // Postgres insert 한 번에 대량은 무리. 500씩 나눠서.
  const BATCH = 500;
  for (let i = 0; i < rows.length; i += BATCH) {
    const chunk = rows.slice(i, i + BATCH);
    const { error: rErr } = await supabase
      .from("crm_message_recipients")
      .insert(chunk as never);
    if (rErr) {
      // 실패 시 broadcast 롤백 시도 (best-effort)
      await supabase.from("crm_message_broadcasts").delete().eq("id", broadcast.id);
      return NextResponse.json(
        { error: "수신자 저장 실패", detail: errDetail(rErr) },
        { status: 500 }
      );
    }
  }

  await supabase.from("crm_audit_logs").insert({
    center_id: ctx.centerId,
    actor_uid: ctx.uid,
    action: "message.broadcast",
    entity_type: "crm_message_broadcasts",
    entity_id: broadcast.id,
    payload: {
      audience_kind: kind,
      recipient_count: memberIds.length,
      channels,
    } as never,
  });

  // 회원 앱 알림(푸시 + 알림함) — 백그라운드 발송
  if (wantsPush) {
    after(async () => {
      await notifyMembersByIds(ctx.centerId, memberIds, "message", pushTitle, bodyText, {
        broadcastId: String(broadcast.id),
      });
    });
  }

  // 문자 — 전화번호는 서버에서만 조회한다(클라이언트로 내보내지 않음).
  // 솔라피 1회 상한(1,000명)에 맞춰 나눠 보내고 건수를 합산해 돌려준다.
  let smsResult: { sent: number; failed: number; receivers: number } | null = null;
  if (wantsSms) {
    const receivers = await resolveSmsReceivers(ctx.centerId, memberIds);
    // 광고 문자((광고) 표기)면 센터의 무료수신거부 번호를 문자에만 붙인다(앱 알림은 원문 그대로)
    const smsText = applySmsOptout(bodyText, await loadSmsOptoutNumber(ctx.centerId), title);
    const msgType = inferMsgType(smsText);
    let sent = 0;
    let failed = 0;
    for (let i = 0; i < receivers.length; i += SMS_CHUNK) {
      const chunk = receivers.slice(i, i + SMS_CHUNK);
      const r = await smsSend({ receivers: chunk, msg: smsText, subject: title || undefined, msgType });
      sent += r.success;
      failed += r.failed + (r.ok ? 0 : chunk.length - r.success - r.failed);
      await logSmsSend({
        centerId: ctx.centerId,
        uid: ctx.uid,
        receivers: chunk,
        msg: smsText,
        msgType,
        title: title || undefined,
        testmode: false,
        resultCode: r.ok ? 1 : -1,
        resultMsg: r.message,
        successCnt: r.success,
        errorCnt: r.failed,
        groupId: r.groupId ?? null,
      });
    }
    smsResult = { sent, failed, receivers: receivers.length };
  }

  return NextResponse.json({
    ok: true,
    broadcast_id: broadcast.id,
    recipient_count: memberIds.length,
    channels,
    sms: smsResult,
  });
}

/**
 * audience_kind 별 회원 ID 목록 계산.
 * 오늘 KST 기준 만료일 비교.
 */
/**
 * 문자 수신번호 — 대상 회원 중 연락처 있는 사람만, 같은 번호는 1번(숫자만).
 * 실제 발송과 미리보기(예상 요금)가 같은 함수를 써야 인원이 어긋나지 않는다.
 */
export async function resolveSmsReceivers(centerId: number, memberIds: number[]): Promise<string[]> {
  const phones = new Set<string>();
  const ID_CHUNK = 500;
  for (let i = 0; i < memberIds.length; i += ID_CHUNK) {
    const { data } = await supabase
      .from("crm_members")
      .select("phone")
      .eq("center_id", centerId)
      .in("id", memberIds.slice(i, i + ID_CHUNK));
    for (const r of data ?? []) {
      const p = normalizePhone(String((r as { phone?: string | null }).phone ?? ""));
      if (p) phones.add(p);
    }
  }
  return Array.from(phones);
}

export async function resolveAudience(
  centerId: number,
  kind: string,
  opts: { member_ids?: number[]; within_days?: number; inactive_days?: number }
): Promise<number[]> {
  const today = kstYmd();

  if (kind === "individual") {
    const ids = (opts.member_ids ?? []).filter((n) => Number.isInteger(n) && n > 0);
    if (ids.length === 0) return [];
    // 소속 검증
    const { data } = await supabase
      .from("crm_members")
      .select("id")
      .eq("center_id", centerId)
      .eq("status", "active")
      .in("id", ids);
    return (data ?? []).map((m) => m.id);
  }

  // 전체 active 회원 base — 1000행 상한 우회(paginateAll)
  const allMembers = await paginateAll<{ id: number; last_attended_at: string | null }>((f, t) =>
    supabase
      .from("crm_members")
      .select("id, last_attended_at")
      .eq("center_id", centerId)
      .eq("status", "active")
      .range(f, t)
  );
  const allIds = new Set(allMembers.map((m) => m.id));

  if (kind === "all") return Array.from(allIds);

  // 활성/만료 판단: passes + memberships 조합 (둘 다 paginateAll)
  const [passRows, memRows] = await Promise.all([
    paginateAll<{ member_id: number; expires_at: string }>((f, t) =>
      supabase
        .from("crm_passes")
        .select("member_id, expires_at")
        .eq("center_id", centerId)
        .eq("status", "valid")
        .range(f, t)
    ),
    paginateAll<{ member_id: number; expires_at: string }>((f, t) =>
      supabase
        .from("crm_memberships")
        .select("member_id, expires_at")
        .eq("center_id", centerId)
        .eq("status", "valid")
        .range(f, t)
    ),
  ]);

  const withinDays = opts.within_days ?? 7;
  const cutoff = addDays(today, withinDays);

  const activeIds = new Set<number>();
  const expiringIds = new Set<number>();
  const validMemberIds = new Set<number>();
  for (const r of [...passRows, ...memRows]) {
    validMemberIds.add(r.member_id);
    if (r.expires_at >= today) {
      activeIds.add(r.member_id);
      if (r.expires_at <= cutoff) expiringIds.add(r.member_id);
    }
  }

  if (kind === "active") return Array.from(activeIds).filter((id) => allIds.has(id));
  if (kind === "expiring") return Array.from(expiringIds).filter((id) => allIds.has(id));

  if (kind === "dormant") {
    // 유효 회원(활성 상품 보유) 중 장기 미출석 — 마지막 출석이 inactive_days 이전이거나 출석 이력 없음
    const inactiveDays = opts.inactive_days ?? 14;
    const cutoffDate = addDays(today, -inactiveDays);

    // 마지막 출석일 = max(crm_attendances.checked_in_at, crm_members.last_attended_at)
    const attRows = await paginateAll<{ member_id: number; checked_in_at: string }>((f, t) =>
      supabase
        .from("crm_attendances")
        .select("member_id, checked_in_at")
        .eq("center_id", centerId)
        .range(f, t)
    );
    const lastAtt = new Map<number, string>();
    const bump = (mid: number, ymd: string) => {
      const prev = lastAtt.get(mid);
      if (!prev || ymd > prev) lastAtt.set(mid, ymd);
    };
    for (const a of attRows) {
      if (a.checked_in_at) bump(a.member_id, toKstYmd(a.checked_in_at));
    }
    for (const m of allMembers) {
      if (m.last_attended_at) bump(m.id, m.last_attended_at.slice(0, 10));
    }

    // 활성 상품 보유(유효 회원)면서 마지막 출석이 cutoff 이전(또는 이력 없음)
    return Array.from(activeIds).filter((id) => {
      if (!allIds.has(id)) return false;
      const last = lastAtt.get(id);
      return !last || last < cutoffDate;
    });
  }

  if (kind === "expired") {
    // 활성 상품 없는 회원만
    const expired = Array.from(allIds).filter((id) => !activeIds.has(id) && validMemberIds.has(id));
    return expired;
  }

  if (kind === "unassigned") {
    // 활성 회원이지만 pass/membership 이력 자체가 없는 사람
    return Array.from(allIds).filter((id) => !validMemberIds.has(id));
  }

  return [];
}

function kstYmd(): string {
  const now = new Date();
  const kst = new Date(now.getTime() + 9 * 3600 * 1000);
  return kst.toISOString().slice(0, 10);
}

/** timestamptz(또는 date) 문자열 → KST YYYY-MM-DD */
function toKstYmd(ts: string): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return ts.slice(0, 10);
  return new Date(d.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

function addDays(ymd: string, n: number): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** PostgREST 1000행 상한 우회 — range 로 전량 페이지네이션 */
async function paginateAll<T>(
  build: (from: number, to: number) => { then: (fn: (r: unknown) => void) => unknown },
  chunk = 1000
): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += chunk) {
    const to = from + chunk - 1;
    const res = (await build(from, to)) as { data: T[] | null; error: unknown };
    if (res.error) throw res.error;
    const rows = res.data ?? [];
    out.push(...rows);
    if (rows.length < chunk) break;
  }
  return out;
}
