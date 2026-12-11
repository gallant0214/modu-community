import { getApps } from "firebase-admin/app";
import { getMessaging } from "firebase-admin/messaging";
import { supabase } from "./supabase";
import { sendApnsPush } from "./apns";
import { buildCheckinSummary } from "./crm-checkin";
import { ctxHasPermission } from "./crm-permissions";
import type { CrmContext } from "./crm-auth";

function getAdmin() {
  const apps = getApps();
  if (apps.length === 0) {
    const { initializeApp, cert } = require("firebase-admin/app");
    const serviceAccount = process.env.FIREBASE_SERVICE_ACCOUNT;
    if (serviceAccount) {
      initializeApp({ credential: cert(JSON.parse(serviceAccount)) });
    } else {
      initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID || "moducm-f2edf" });
    }
  }
  return getApps()[0];
}

// 🚨 안드로이드는 한 앱이 알림창에 띄워 둔 알림이 50개(AOSP 기본)에 차면 새 알림을 소리 없이 버린다.
//    출석·퇴실 알림이 하루 40~80개라 알림창을 안 비우면 하루 만에 차서 '어느 순간부터 푸시가 안 오는'
//    사고가 났다(2026-11-08 18:45 이후 미도달 — 서버 발송·토큰은 정상, 알림 탭엔 계속 쌓임).
//    → 알림마다 android tag 를 TRAY_SLOTS 개 안에서 돌려 쓴다. 새 알림이 가장 오래된 알림 자리를
//      대체하므로 이 앱의 알림창 알림은 TRAY_SLOTS 개를 넘지 않는다. 전체 기록은 앱 알림 탭에 있다.
//    (collapseKey 는 쓰지 말 것 — 폰이 꺼져 있을 때 같은 키 메시지를 마지막 1개만 남기고 버린다)
const TRAY_SLOTS = 20;

async function trayTag(firebaseUid: string, createdAt: string | undefined): Promise<string | undefined> {
  if (!createdAt) return undefined;
  try {
    // 같은 폰(=같은 계정)에 간 알림의 '그날(KST)' 순번. 다중 센터 소속이면 센터별 알림을 합쳐 센다.
    // 하루 단위로 세는 건 조회를 (center_member_id, created_at) 인덱스 범위로 짧게 유지하려고.
    const { data: ms } = await supabase.from("crm_center_members").select("id").eq("firebase_uid", firebaseUid);
    const ids = (ms ?? []).map((m) => m.id as number);
    if (ids.length === 0) return undefined;
    const kstDay = new Date(new Date(createdAt).getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);
    const { count } = await supabase
      .from("crm_staff_notifications")
      .select("id", { count: "exact", head: true })
      .in("center_member_id", ids)
      .gte("created_at", new Date(`${kstDay}T00:00:00+09:00`).toISOString())
      .lte("created_at", createdAt);
    if (!count) return undefined;
    return `staff-${count % TRAY_SLOTS}`;
  } catch {
    return undefined;
  }
}

/**
 * 강사(직원)에게 알림 발송 — 알림함(crm_staff_notifications) 저장 + 강사앱 푸시.
 * 회원 앱 알림(notifyMembersByIds 등)과 동일한 구조의 강사용 버전.
 *
 * - center_member_id: crm_center_members.id (해당 센터에서의 강사 신원)
 * - 푸시는 그 강사의 firebase_uid 로 등록된 crm_staff_device_tokens 전체로 멀티캐스트.
 */
export async function notifyStaffMember(params: {
  centerId: number;
  centerMemberId: number;
  type: string;
  title: string;
  body: string;
  data?: Record<string, string>;
}) {
  const { centerId, centerMemberId, type, title, body, data } = params;
  try {
    // 0) 강사 알림 설정 확인 — 해당 유형 알림을 껐으면 저장·발송 모두 스킵
    const PREF_COLUMN: Record<string, string> = {
      reservation_request: "notify_reservation_request",
      reservation_cancelled: "notify_reservation_cancelled",
      member_attendance: "notify_attendance",
      member_signup: "notify_signup_purchase",
      member_purchase: "notify_signup_purchase",
      member_refund: "notify_signup_purchase",
      onnuri_request: "notify_signup_purchase",
      class_reminder: "class_reminder_enabled",
      class_end: "class_end_enabled",
    };
    const prefCol = PREF_COLUMN[type];
    if (prefCol) {
      const { data: pref } = await supabase
        .from("crm_staff_notification_prefs")
        .select(prefCol)
        .eq("center_member_id", centerMemberId)
        .maybeSingle();
      if (pref && (pref as unknown as Record<string, unknown>)[prefCol] === false) return false;
    }

    // 1) 알림함 저장 (앱의 알림 탭에서 조회)
    const { data: saved } = await supabase
      .from("crm_staff_notifications")
      .insert({
        center_id: centerId,
        center_member_id: centerMemberId,
        type,
        title,
        body: body ?? null,
        data_json: (data ?? null) as never,
      })
      .select("created_at")
      .maybeSingle();

    // 2) 강사 firebase_uid 조회
    const { data: staff } = await supabase
      .from("crm_center_members")
      .select("firebase_uid")
      .eq("id", centerMemberId)
      .eq("center_id", centerId)
      .maybeSingle();
    if (!staff?.firebase_uid) return true;

    // 3) 강사앱 디바이스 토큰으로 푸시 (토큰 미등록이면 알림함만 저장하고 종료)
    const { data: tokens } = await supabase
      .from("crm_staff_device_tokens")
      .select("token, platform")
      .eq("firebase_uid", staff.firebase_uid);
    const rows = (tokens ?? []) as { token: string; platform: string | null }[];
    if (rows.length === 0) return true;

    // 토큰 '형식' 기준으로 분기(platform 값이 아니라):
    //  - 원시 APNs 토큰(64 hex) = 구 iOS 빌드(getDevicePushTokenAsync) → APNs 직접 발송.
    //  - 그 외(FCM 등록 토큰) = 신 iOS(@react-native-firebase/messaging) + 안드로이드 → FCM.
    // 신빌드는 iOS 도 FCM 토큰을 platform='ios' 로 저장하므로, platform 기준으로 나누면
    // FCM 토큰을 APNs 로 보내 실패·삭제된다. 형식 기준이면 구·신 빌드 모두 정상 도달.
    const isApnsRawToken = (r: { token: string }) => /^[0-9a-fA-F]{64}$/.test(r.token);
    const iosTokens = rows.filter(isApnsRawToken).map((r) => r.token); // APNs 대상
    const fcmTokens = rows.filter((r) => !isApnsRawToken(r)).map((r) => r.token); // FCM 대상

    // Android/FCM (+ 신 iOS 빌드의 FCM 토큰)
    if (fcmTokens.length > 0) {
      const messaging = getMessaging(getAdmin());
      const tag = await trayTag(staff.firebase_uid, (saved as { created_at?: string } | null)?.created_at);
      const deadFcm: string[] = [];
      for (let i = 0; i < fcmTokens.length; i += 500) {
        const batch = fcmTokens.slice(i, i + 500);
        try {
          const resp = await messaging.sendEachForMulticast({
            notification: { title, body },
            data: { type, ...(data ?? {}) },
            // 🚨 high priority 가 없으면 Doze/절전 상태 안드로이드에서 지연·누락됨(간헐 미도달 주원인).
            android: {
              priority: "high",
              // 🚨 channelId 는 'default' 고정 — 'alerts' 로 바꾸지 말 것.
              //    없는 채널로 보내면 FCM 이 앱 매니페스트 기본 채널로, 그것도 없으면 기타(Miscellaneous)로 떨군다.
              //    - 1.0.13 이하: 'default' 채널을 가짐 → 그대로 사용.
              //    - 1.0.14 이상: 'default' 를 지우고 매니페스트 기본 채널 = 'alerts'(firebase.json) → 고중요도로 뜸.
              //    'alerts' 로 바꾸면 구버전 설치본이 기타 채널로 떨어져 간헐 미도달 재발(2026-10-28 사고).
              //    (메모리: moducm-push-channel-token)
              // tag = 알림창 자리(위 TRAY_SLOTS 설명). 없으면(조회 실패) 예전처럼 새 자리로.
              notification: { sound: "default", channelId: "default", ...(tag ? { tag } : {}) },
            },
            apns: {
              headers: { "apns-priority": "10", "apns-push-type": "alert" },
              payload: { aps: { sound: "default", badge: 1 } },
            },
            tokens: batch,
          });
          // 더 이상 유효하지 않은 토큰은 수집 → 삭제(헛발송·누적 방지).
          resp.responses.forEach((r, idx) => {
            if (r.success) return;
            const code = r.error?.code || "";
            if (
              code === "messaging/registration-token-not-registered" ||
              code === "messaging/invalid-registration-token" ||
              code === "messaging/invalid-argument"
            ) {
              deadFcm.push(batch[idx]);
            }
          });
        } catch (e) {
          console.error("[crm-staff-notify] FCM 발송 오류", e);
        }
      }
      if (deadFcm.length > 0) {
        await supabase.from("crm_staff_device_tokens").delete().in("token", deadFcm);
      }
    }

    // iOS/APNs (환경변수 미설정 시 sendApnsPush 가 조용히 no-op)
    if (iosTokens.length > 0) {
      try {
        const res = await sendApnsPush(iosTokens, { title, body, data: { type, ...(data ?? {}) } });
        // 더 이상 유효하지 않은 토큰은 정리(다음부터 헛발송 방지)
        if (res.invalidTokens.length > 0) {
          await supabase
            .from("crm_staff_device_tokens")
            .delete()
            .in("token", res.invalidTokens);
        }
      } catch (e) {
        console.error("[crm-staff-notify] APNs 발송 오류", e);
      }
    }
    return true;
  } catch (e) {
    console.error("[crm-staff-notify] error", e);
    return true;
  }
}

/**
 * 회원 출석/퇴실 시 해당 센터의 대표자·관리자(출석알림 ON)에게 알림.
 * - 대상: 그 센터의 owner/admin 중 crm_staff_notification_prefs.notify_attendance=true
 * - kind: 'in'(출석) | 'out'(퇴실)
 */
export async function notifyCenterStaffAttendance(params: {
  centerId: number;
  memberId?: number;
  memberName: string;
  kind: "in" | "out";
}) {
  const { centerId, memberId, memberName, kind } = params;
  try {
    const { data: staff } = await supabase
      .from("crm_center_members")
      .select("id")
      .eq("center_id", centerId)
      .eq("status", "active")
      .in("role", ["owner", "admin"]);
    const ids = (staff ?? []).map((s) => s.id);
    if (ids.length === 0) return;

    const { data: prefs } = await supabase
      .from("crm_staff_notification_prefs")
      .select("center_member_id, notify_attendance")
      .in("center_member_id", ids);
    const onIds = new Set(
      (prefs ?? []).filter((p) => p.notify_attendance === true).map((p) => p.center_member_id)
    );
    if (onIds.size === 0) return;

    // 센터명 + 금일 방문 인원 + 회원 이용권/수강권 요약
    const todayYmd = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
    const dayStartUtc = new Date(`${todayYmd}T00:00:00+09:00`).toISOString();
    const [{ data: center }, todayAtt, summary] = await Promise.all([
      supabase.from("crm_centers").select("name").eq("id", centerId).maybeSingle(),
      supabase.from("crm_attendances").select("member_id").eq("center_id", centerId).gte("checked_in_at", dayStartUtc),
      memberId ? buildCheckinSummary(centerId, memberId).catch(() => null) : Promise.resolve(null),
    ]);
    const centerName = center?.name ?? "";
    const visitCount = new Set((todayAtt.data ?? []).map((a) => a.member_id)).size;

    // 만료일 → "N일 남음" / "무기한"(sentinel 2999·9999) / "오늘까지"
    const dLabel = (exp: string | null | undefined) => {
      if (!exp) return "";
      const e = String(exp).slice(0, 10);
      if (e >= "2999-01-01") return "무기한";
      const days = Math.round(
        (Date.parse(`${e}T00:00:00Z`) - Date.parse(`${todayYmd}T00:00:00Z`)) / 86400000
      );
      if (days <= 0) return "오늘까지";
      return `${days}일 남음`;
    };

    const lines: string[] = [];
    for (const m of summary?.memberships ?? []) {
      lines.push(`${m.plan_name}${m.is_paused ? " (정지중)" : ""} ${dLabel(m.expires_at)}`.trim());
    }
    // 수강권 이름 끝에 중복으로 붙는 총횟수 표기 "(10회)" 제거 → "10회 이벤트(10회)" → "10회 이벤트"
    const cleanKind = (s: string) => (s || "").replace(/\s*\(\d+\s*회\)\s*$/, "").trim();
    for (const p of summary?.passes ?? []) {
      const total = p.total_sessions ?? 0;
      // 🚨 횟수를 다 쓴 수강권(0/30회)은 빼고 지금 쓸 수 있는 것만 보여 준다(2026-12-11 사용자 요청).
      //    무기한(9999-12-31) 수강권은 소진돼도 status 'valid' 로 남아 있어 예전엔 "0/30회 남음"이 줄줄이 붙었다.
      if (total > 0 && (p.remaining_sessions ?? 0) <= 0) continue;
      const name = cleanKind(p.lesson_kind);
      if (total > 0) {
        // (수강권 이름) 8/10회 남음
        lines.push(`${name} ${p.remaining_sessions}/${total}회 남음`);
      } else {
        lines.push(`${name} ${dLabel(p.expires_at)}`.trim());
      }
    }

    const title = `[${centerName}] ${memberName}님 ${kind === "in" ? "출석!" : "퇴실!"}`;
    // 유효한 회원권·수강권이 하나도 없는(미등록/만료) 회원은 안내 문구 표시.
    // (summary 조회가 실패/미조회면 null → 오탐 방지 위해 문구 생략)
    const visitLine = `금일 방문 ${visitCount}명`;
    let bodyLines: string[];
    if (lines.length > 0) {
      bodyLines = [visitLine, ...lines.slice(0, 5)];
    } else if (summary != null) {
      bodyLines = [`🚫 미등록 회원이 ${kind === "in" ? "출석" : "퇴실"}하였습니다`, visitLine];
    } else {
      bodyLines = [visitLine];
    }
    const body = bodyLines.join("\n");

    for (const cmId of onIds) {
      await notifyStaffMember({
        centerId,
        centerMemberId: cmId,
        type: "member_attendance",
        title,
        body,
        data: { kind: "member_attendance", direction: kind, member_id: String(memberId) },
      }).catch(() => {});
    }
  } catch (e) {
    console.error("[crm-staff-notify] attendance error", e);
  }
}

/**
 * 회원 신규가입 / 상품 구매 / 환불 시 알림.
 * 대상: 그 센터에서 '가입 및 등록 알림' 권한(app_notify.signup_purchase)이 있고
 *       토글(notify_signup_purchase)을 켠 직원. (권한은 owner/admin/solo 항상 통과, 그 외는 직급권한)
 */
export async function notifyCenterStaffSignupPurchase(params: {
  centerId: number;
  /** onnuri_request = 회원이 결제 화면에서 '온누리로 결제하기'를 눌렀다(아직 돈은 안 냄) */
  kind: "signup" | "purchase" | "refund" | "onnuri_request";
  memberId?: number;
  memberName?: string;
  productName?: string;
  amountWon?: number;
}) {
  const { centerId, kind, memberId } = params;
  try {
    // 1) 이 센터에서 '가입 및 등록 알림' 토글 ON 인 직원
    const { data: prefs } = await supabase
      .from("crm_staff_notification_prefs")
      .select("center_member_id")
      .eq("center_id", centerId)
      .eq("notify_signup_purchase", true);
    const ids = (prefs ?? []).map((p) => p.center_member_id);
    if (ids.length === 0) return true;

    const { data: staff } = await supabase
      .from("crm_center_members")
      .select("id, role, grade_id, is_solo_owner")
      .eq("center_id", centerId)
      .eq("status", "active")
      .in("id", ids);
    if (!staff || staff.length === 0) return true;

    // 회원 이름 (미제공 시 조회)
    let memberName = params.memberName;
    if (!memberName && memberId) {
      const { data: m } = await supabase.from("crm_members").select("name").eq("id", memberId).maybeSingle();
      memberName = m?.name ?? "회원";
    }
    memberName = memberName ?? "회원";

    const { data: center } = await supabase.from("crm_centers").select("name").eq("id", centerId).maybeSingle();
    const centerName = center?.name ?? "센터";

    const won = (n?: number) => (n && n > 0 ? n.toLocaleString("ko-KR") : "0");
    const product = params.productName ?? "상품";
    let type: string, title: string, body: string;
    if (kind === "signup") {
      type = "member_signup";
      title = `[${centerName}] 신규가입`;
      body = `${memberName}님이 신규가입 하였습니다`;
    } else if (kind === "refund") {
      type = "member_refund";
      title = `[${centerName}] 상품 환불`;
      body = `${memberName}님이 ${product} 상품을 환불하였습니다${params.amountWon ? ` (${won(params.amountWon)}원)` : ""}`;
    } else if (kind === "onnuri_request") {
      type = "onnuri_request";
      title = `[${centerName}] 온누리 결제 신청`;
      body = `${memberName}님이 ${product} 상품 ${won(params.amountWon)}원을 온누리로 결제 신청하였습니다`;
    } else {
      type = "member_purchase";
      title = `[${centerName}] 상품 구매`;
      body = `${memberName}님이 ${product} 상품을 ${won(params.amountWon)}원 구매하였습니다`;
    }
    const data: Record<string, string> = { kind: type };
    if (memberId) data.member_id = String(memberId);

    for (const s of staff) {
      const ok = await ctxHasPermission(
        { centerId, role: s.role, gradeId: s.grade_id ?? null, isSoloOwner: s.is_solo_owner ?? false } as CrmContext,
        "app_notify.signup_purchase"
      );
      if (!ok) continue;
      await notifyStaffMember({ centerId, centerMemberId: s.id, type, title, body, data }).catch(() => {});
    }
    return true;
  } catch (e) {
    console.error("[crm-staff-notify] signup/purchase error", e);
    return true;
  }
}
