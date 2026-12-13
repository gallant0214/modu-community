import { NextResponse } from "next/server";
import { isCronAuthorized } from "@/app/lib/cron-auth";
import { supabase } from "@/app/lib/supabase";
import { smsAllowedForCenter } from "@/app/lib/crm-sms";
import { dispatchQueued, type QueuedRow } from "@/app/lib/crm-auto-message";
import { isDayOfImmediate } from "@/app/lib/auto-message-triggers";
import {
  SCAN_TRIGGERS,
  computeMatches,
  renderMessage,
  paymentText,
  basisText,
  loadCenterName,
  loadCenterPhone,
  loadCenterAddress,
  loadCenterHours,
  loadJoinLink,
  kstYmd,
  type TriggerSetting,
} from "@/app/api/crm/auto-messages/_engine";

export const dynamic = "force-dynamic";
// 명시해 둔다 — 아래 TIME_BUDGET_MS 가 이 값보다 충분히 작아야 한다.
export const maxDuration = 300;

/** 이 시간을 넘기면 새 발송을 시작하지 않고 끝낸다(강제 종료 전에 스스로 멈춤). 남은 건은 다음 시간에 이어서 */
const TIME_BUDGET_MS = 220_000;
/** 놓친 발송을 뒤늦게 이어 보내는 마지막 시각(KST 시) — 밤 9시 이후엔 보내지 않는다 */
const CATCHUP_LAST_HOUR = 20;
/** 대기열 한 번에 넣는 행 수 */
const QUEUE_INSERT_CHUNK = 200;

/**
 * GET /api/cron/crm-auto-messages — 매시간 실행(vercel.json).
 *
 * 센터가 [자동 메세지]에서 켠(enabled) 설정을, 지정한 발송 시각(config.send_hour, KST)에
 * 조건에 맞는 회원에게 실제 발송한다.
 *  - 일정/횟수 기준: 지정 시각(send_hour)에만 발송
 *  - 즉시(신규·재등록): 당일 매시간 실행 중 첫 회차에 발송(중복은 dedupe 로 방지)
 *  - 즉시(만료 당일 등 isDayOfImmediate): 기준일 당일 send_hour(기본 10시)에 발송
 *
 * 🚨 실제 발송은 반드시 공용 헬퍼 dispatchQueued() 를 쓴다.
 *   예전엔 이 파일이 발송 로직을 따로 갖고 있어 methods 를 push/sms 로만 봤고,
 *   그 결과 **'스마트 전송'으로 설정한 알림이 자동 발송에서 통째로 빠졌다**
 *   (회원권 만료 전 안내가 2026-09 ~ 11 내내 한 건도 안 나갔다).
 *   쿠폰 첨부·쿠폰 변수 정리·푸시 전송 로그도 모두 그 헬퍼가 함께 처리한다.
 *
 * 🚨 한 트리거의 대량 발송이 다른 트리거를 굶기지 않게 한다 (2026-11-30 사고).
 *   그날 쿠폰 393장이 한꺼번에 만료돼 '쿠폰 만료' 안내를 한 건씩 보내다 5분 제한에 걸렸고,
 *   뒤 순서였던 '출석일수 기준 쿠폰 전송'이 실행되지 않아 대상 회원 2명이 쿠폰을 못 받았다.
 *   (그 트리거는 '만료 7일 전 그날'만 대상이라 다음 날 다시 잡히지도 않는다.)
 *   대책 4가지:
 *    1) 대기열 적재·문자 발송을 한 건씩이 아니라 묶어서 한다.
 *    2) 먼저 모든 트리거의 대상을 계산한 뒤, **쿠폰이 붙는 발송 → 대상이 적은 발송** 순으로 보낸다.
 *    3) 시간 예산(TIME_BUDGET_MS)을 넘기면 스스로 멈춘다.
 *    4) 발송 시각에 끝내지 못한 트리거는 **다음 시간 실행이 이어서** 보낸다
 *       (last_scan_ymd 가 오늘이 아니면 미완료. 밤 9시 전까지만).
 *
 * 중복 방지: crm_auto_message_queue 의 (center_id, dedupe_key) 유니크.
 *   같은 트리거·회원·날짜는 하루 1회만 발송.
 */
export async function GET(request: Request) {
  if (!isCronAuthorized(request)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const startedAt = Date.now();
  const deadline = startedAt + TIME_BUDGET_MS;
  const hour = new Date(Date.now() + 9 * 3600 * 1000).getUTCHours(); // KST 시(0~23)
  const today = kstYmd();

  const { data: settings, error: settingsErr } = await supabase
    .from("crm_auto_message_settings")
    .select(
      "id, center_id, trigger_key, send_basis, send_days, send_count, methods, message_body, coupon_id, config, last_scan_ymd, updated_at"
    )
    .eq("enabled", true)
    .order("id", { ascending: true });
  if (settingsErr) {
    // 설정을 못 읽으면 아무것도 안 보내고 조용히 끝나므로, 실패를 드러낸다
    console.error("[cron auto-messages] settings load error", settingsErr.message);
    return NextResponse.json({ ok: false, error: settingsErr.message }, { status: 500 });
  }

  type SettingRow = {
    id: number;
    center_id: number;
    trigger_key: string;
    send_basis: string;
    send_days: number | null;
    send_count: number | null;
    methods: unknown;
    message_body: string;
    coupon_id: number | null;
    config: {
      send_hour?: number;
      send_days_dir?: "before" | "after";
      expiry_basis?: "period" | "sessions";
      attendance_rules?: { product_id: number; max_days: number; coupon_id: number }[];
      exclude_zero_attendance?: boolean;
    } | null;
    last_scan_ymd: string | null;
    updated_at: string | null;
  };

  const centerCache = new Map<
    number,
    { name: string; appLink: string; phone: string; address: string; hours: string }
  >();
  let sentPush = 0;
  let sentSms = 0;
  let processed = 0;
  let skippedDup = 0;
  let resumed = 0;
  let timedOut = false;
  const errors: string[] = [];
  const MAX_SENDS = 3000; // 폭주 방지 안전장치

  // ── 0) 이번 실행에서 돌 설정을 고르고, 대상을 먼저 전부 계산한다 ──────────────
  type Job = {
    s: SettingRow;
    setting: TriggerSetting;
    methods: string[];
    matches: Awaited<ReturnType<typeof computeMatches>>;
    /** 시각 지정 발송(끝나면 last_scan_ymd 를 적는다). false = 매시간 확인하는 즉시형 */
    scheduled: boolean;
    /** 발송 시각에 못 끝내 뒤늦게 이어 보내는 실행 */
    catchUp: boolean;
  };
  const jobs: Job[] = [];

  for (const s of (settings ?? []) as SettingRow[]) {
    if (!SCAN_TRIGGERS.has(s.trigger_key)) continue;

    const cfg = s.config ?? {};
    const sendHour = typeof cfg.send_hour === "number" ? cfg.send_hour : 10;
    // 즉시(신규·재등록)는 시각 무관(등록 뒤 첫 실행에 발송).
    // 일정/횟수 기준과 '만료 당일' 같은 날짜형 즉시는 지정 시각에만 — 안 그러면 자정에 나간다.
    // (수강권 만료 시 + 횟수 소진은 마지막 회차 직후에 알려야 해서 매시간 확인 그대로)
    const eventLike = s.send_basis === "immediate" && !isDayOfImmediate(s.trigger_key, cfg.expiry_basis);
    let catchUp = false;
    if (!eventLike && sendHour !== hour) {
      // 오늘 발송 시각에 끝내지 못한 설정만 이어서 돈다.
      //  - 발송 시각 이후에 저장한 설정(오늘 새로 켰거나 고친 것)은 내일부터 — 켜자마자 나가면 안 된다.
      //  - 밤늦게는 이어 보내지 않는다.
      const sendAt = Date.parse(`${today}T${String(sendHour).padStart(2, "0")}:00:00+09:00`);
      const savedBeforeSend = !s.updated_at || Date.parse(s.updated_at) < sendAt;
      const missed = hour > sendHour && hour <= CATCHUP_LAST_HOUR && s.last_scan_ymd !== today && savedBeforeSend;
      if (!missed) continue;
      catchUp = true;
    }
    // 문구가 비어 있으면 빈 문자가 나가므로 건너뛴다(즉시형 fireAutoMessage 와 같은 규칙)
    if (!(s.message_body ?? "").trim()) continue;

    const methods = Array.isArray(s.methods) ? (s.methods as string[]) : [];
    // 실제로 보낼 수 있는 채널이 하나도 없으면 적재도 하지 않는다
    // (알림톡 전용은 연동 전이라 대기열에 남기지 않음 — 예전 동작 유지)
    if (!methods.some((m) => m === "sms" || m === "push" || m === "smart")) continue;

    const setting: TriggerSetting = {
      trigger_key: s.trigger_key,
      send_basis: s.send_basis,
      send_days: s.send_days,
      send_count: s.send_count,
      send_days_dir: cfg.send_days_dir,
      expiry_basis: cfg.expiry_basis,
      attendance_rules: cfg.attendance_rules,
      exclude_zero_attendance: cfg.exclude_zero_attendance,
    };

    if (Date.now() > deadline) {
      timedOut = true;
      break;
    }
    let matches;
    try {
      matches = await computeMatches(s.center_id, setting);
    } catch (e) {
      // 대상 계산 실패 — last_scan_ymd 를 적지 않으므로 다음 시간에 다시 시도된다
      errors.push(`match ${s.trigger_key}@${s.center_id}: ${e instanceof Error ? e.message : "error"}`);
      continue;
    }
    jobs.push({ s, setting, methods, matches, scheduled: !eventLike, catchUp });
  }

  // 쿠폰이 붙는 발송(놓치면 회원이 혜택을 못 받는다) → 대상이 적은 발송 순.
  // 수백 건짜리 안내가 맨 뒤로 가므로, 그것 때문에 다른 발송이 밀리지 않는다.
  const hasCoupon = (j: Job) => (j.s.coupon_id || j.matches.some((m) => m.couponId) ? 0 : 1);
  jobs.sort((a, b) => hasCoupon(a) - hasCoupon(b) || a.matches.length - b.matches.length || a.s.id - b.s.id);

  const markScanned = async (id: number) => {
    await supabase
      .from("crm_auto_message_settings")
      .update({ last_scan_ymd: today } as never)
      .eq("id", id);
  };

  for (const job of jobs) {
    const { s, setting, methods, matches } = job;
    if (processed >= MAX_SENDS) break;
    if (Date.now() > deadline) {
      timedOut = true;
      break;
    }

    // ── 1) 대기열 적재 — (center_id, dedupe_key) 가 이미 있으면 처리된 건 → 건너뜀. 한꺼번에 넣는다
    const queued: QueuedRow[] = [];
    // 대상을 다 싣지 못했으면(적재 오류·상한) '오늘 끝냄'으로 적지 않는다 → 다음 시간에 이어서
    let incomplete = false;
    if (matches.length > 0) {
      let meta = centerCache.get(s.center_id);
      if (!meta) {
        meta = {
          name: await loadCenterName(s.center_id),
          appLink: await loadJoinLink(s.center_id),
          phone: await loadCenterPhone(s.center_id),
          address: await loadCenterAddress(s.center_id),
          hours: await loadCenterHours(s.center_id),
        };
        centerCache.set(s.center_id, meta);
      }

      // 중복 방지 키 — 트리거가 정한 키(예: 이용권 1건당 1회)가 있으면 그걸 쓴다
      const byKey = new Map<string, { member_id: number; message: string; coupon_id: number | null }>();
      for (const m of matches) {
        if (processed + byKey.size >= MAX_SENDS) {
          incomplete = true;
          break;
        }
        const dedupeKey = m.dedupeKey ?? `${s.trigger_key}:${m.member_id}:${today}`;
        if (byKey.has(dedupeKey)) continue;
        const rendered = renderMessage(s.message_body, {
          center: meta.name,
          name: m.name,
          product: m.product,
          expiry: m.expiry,
          payment: paymentText(m.product, m.price),
          appLink: meta.appLink,
          basis: basisText(s.trigger_key, setting, today, m.holdEnd ?? m.expiry),
          attendDays: m.attendDays,
          startDate: m.startDate,
          remaining: m.remaining,
          trainerName: m.trainerName,
          memberNo: m.memberNo,
          mileage: m.mileage,
          centerPhone: meta.phone,
          centerAddress: meta.address,
          centerHours: meta.hours,
          outstanding: m.outstanding,
          totalAttend: m.totalAttend,
          nextLesson: m.nextLesson,
          joinDate: m.joinDate,
          holdStart: m.holdStart,
          holdEnd: m.holdEnd,
          couponVars: m.couponVars,
          lastVisit: m.lastVisit,
        });
        // 규칙별로 쿠폰이 다른 트리거(출석일수 쿠폰)는 이 건에 붙일 쿠폰을 행에 적어 둔다
        byKey.set(dedupeKey, { member_id: m.member_id, message: rendered, coupon_id: m.couponId ?? null });
      }

      const keys = Array.from(byKey.keys());
      for (let i = 0; i < keys.length; i += QUEUE_INSERT_CHUNK) {
        const chunk = keys.slice(i, i + QUEUE_INSERT_CHUNK);
        const { data: rows, error: insErr } = await supabase
          .from("crm_auto_message_queue")
          .upsert(
            chunk.map((k) => {
              const v = byKey.get(k)!;
              return {
                center_id: s.center_id,
                trigger_key: s.trigger_key,
                member_id: v.member_id,
                message: v.message,
                methods: methods as never,
                status: "pending",
                dedupe_key: k,
                scheduled_for: today,
                coupon_id: v.coupon_id,
              };
            }) as never,
            { onConflict: "center_id,dedupe_key", ignoreDuplicates: true }
          )
          .select("id, dedupe_key");
        if (insErr) {
          incomplete = true;
          errors.push(`queue ${s.trigger_key}@${s.center_id}: ${insErr.message}`);
          break;
        }
        // 돌아온 행 = 이번에 새로 들어간 건만(이미 있던 키는 돌아오지 않는다)
        for (const r of (rows ?? []) as { id: number; dedupe_key: string }[]) {
          const v = byKey.get(r.dedupe_key);
          if (!v) continue;
          processed += 1;
          queued.push({
            id: r.id,
            member_id: v.member_id,
            message: v.message,
            methods,
            trigger_key: s.trigger_key,
            coupon_id: v.coupon_id,
          });
        }
      }
      skippedDup += keys.length - queued.length;
    }

    // ── 1-2) 이어 보내기 — 앞선 실행이 시간에 걸려 보내지 못하고 남긴 오늘 대기 건을 함께 보낸다
    if (job.catchUp) {
      const have = new Set(queued.map((q) => q.id));
      const { data: left } = await supabase
        .from("crm_auto_message_queue")
        .select("id, member_id, message, methods, coupon_id")
        .eq("center_id", s.center_id)
        .eq("trigger_key", s.trigger_key)
        .eq("status", "pending")
        .eq("scheduled_for", today)
        .order("id", { ascending: true })
        .limit(MAX_SENDS);
      for (const r of (left ?? []) as {
        id: number;
        member_id: number;
        message: string;
        methods: unknown;
        coupon_id: number | null;
      }[]) {
        if (have.has(r.id)) continue;
        resumed += 1;
        queued.push({
          id: r.id,
          member_id: r.member_id,
          message: r.message,
          methods: Array.isArray(r.methods) ? (r.methods as string[]) : methods,
          trigger_key: s.trigger_key,
          coupon_id: r.coupon_id,
        });
      }
    }

    if (queued.length === 0) {
      if (job.scheduled && !incomplete) await markScanned(s.id);
      continue;
    }

    // ── 2) 실제 발송 — 문자/푸시/스마트 분기, 쿠폰 첨부, 전송 로그까지 공용 헬퍼가 처리
    let skippedIds: number[] = [];
    let dispatchFailed = false;
    try {
      const r = await dispatchQueued({
        centerId: s.center_id,
        uid: "cron",
        centerName: centerCache.get(s.center_id)?.name ?? (await loadCenterName(s.center_id)),
        rows: queued,
        smsAllowed: smsAllowedForCenter(s.center_id),
        deadline,
      });
      sentPush += r.push.sent;
      sentSms += r.sms.sent;
      skippedIds = r.skippedIds;
      if (r.sms.message) errors.push(`sms ${s.trigger_key}@${s.center_id}: ${r.sms.message}`);
    } catch (e) {
      dispatchFailed = true;
      errors.push(`send ${s.trigger_key}@${s.center_id}: ${e instanceof Error ? e.message : "error"}`);
    }

    // ── 3) 못 보낸 건은 failed 로 닫는다(다음 시간대에 같은 안내가 되풀이되지 않게).
    //      단, 시간에 걸려 시도조차 못 한 건은 pending 으로 남겨 다음 시간에 이어 보낸다.
    const skip = new Set(skippedIds);
    const ids = queued.map((q) => q.id).filter((id) => !skip.has(id));
    for (let i = 0; i < ids.length; i += 500) {
      await supabase
        .from("crm_auto_message_queue")
        .update({ status: "failed" } as never)
        .in("id", ids.slice(i, i + 500))
        .eq("status", "pending");
    }

    if (skippedIds.length > 0) {
      timedOut = true;
      errors.push(`timeout ${s.trigger_key}@${s.center_id}: ${skippedIds.length}건은 다음 시간에 이어서 보냄`);
      break;
    }
    if (job.scheduled && !dispatchFailed && !incomplete) await markScanned(s.id);
  }

  if (timedOut) console.error("[cron auto-messages] time budget exceeded — 남은 발송은 다음 시간에 이어서", errors);

  return NextResponse.json({
    ok: true,
    hour,
    today,
    processed,
    sentPush,
    sentSms,
    skippedDup,
    resumed,
    timedOut,
    elapsedMs: Date.now() - startedAt,
    errors: errors.slice(0, 20),
  });
}
