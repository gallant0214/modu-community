"use client";

import { Children, isValidElement, useCallback, useEffect, useRef, useState } from "react";
import { smsTypeFor } from "@/app/lib/sms-length";
import { applySmsOptout, willAppendSmsOptout } from "@/app/lib/sms-optout";
import { SmsCostEstimate, useSmsPricing } from "../../messages/_sms-send";
import Link from "next/link";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { useAuth } from "@/app/components/auth-provider";
import { actionLabel, summarizeAuditLog } from "@/app/lib/crm-audit-format";
import {
  MEMBER_TYPE_LABEL,
  GENDER_LABEL,
  ISSUE_TYPE_LABEL,
  PAYMENT_METHOD_LABEL,
  PASS_STATUS_LABEL,
  formatWon,
  parseWon,
  formatPhone,
} from "../../_components/crm-labels";
import { CouponPicker, type AppliedCoupon } from "../../_components/coupon-picker";
import { CrmModal, CrmField, crmInputClass } from "../../_components/crm-modal";
import { useCrmCenterAlert } from "../../_components/crm-center-alert";
import BirthDateInput from "@/app/crm/_components/birth-date-input";
import { RefundDialog } from "@/app/crm/_components/refund-dialog";
import { CrmDeniedNotice } from "@/app/crm/_components/crm-denied-notice";
import { PaymentEditDialog, type PaymentEditValue } from "@/app/crm/_components/payment-edit-dialog";
import { LockerPickerModal } from "../../_components/locker-picker-modal";
import { CrmLineChart } from "../../_components/crm-line-chart";
import { unitToDays, formatDuration, computeExpiryYmd } from "@/app/lib/duration-convert";
import { findBundleDupWarnings } from "@/app/lib/crm-bundle-dup";
import { computeFaceDescriptor } from "../../_lib/faceapi";

interface Member {
  id: number;
  member_type: string;
  name: string;
  phone: string;
  email: string | null;
  birth: string | null;
  gender: string | null;
  linked_firebase_uid: string | null;
  memo: string | null;
  status: string;
  address: string | null;
  visit_route: string | null;
  workout_goal: string | null;
  counselor: string | null;
  mileage: number;
  marketing_consent: boolean;
  registered_at: string | null;
  registration_type: string | null;
  first_use_at: string | null;
  total_paid_won: number;
  final_expire_at: string | null;
  last_purchase_at: string | null;
  last_attended_at: string | null;
  attendance_no: string | null;
  current_membership: string | null;
  current_pass: string | null;
  current_rental: string | null;
  current_locker: string | null;
  face_image_data: string | null;
  created_at: string;
}
interface Pass {
  id: number;
  issue_type: string;
  lesson_kind: string;
  total_sessions: number;
  remaining_sessions: number;
  service_sessions?: number;
  session_minutes: number;
  price_won: number;
  /** 이 구매에 쓴/적립된 마일리지 — 환불 창의 실결제액 계산에 쓴다 */
  mileage_used?: number;
  mileage_earned?: number;
  vat_included: boolean;
  payment_method: string;
  payment_method_custom: string | null;
  issued_at: string;
  start_date?: string | null;
  expires_at: string;
  status: string;
  trainer_member_id: number;
  seller_member_id?: number;
  co_trainer_ids?: number[];
  memo?: string | null;
  is_paused?: boolean;
  attendance_mileage_earn?: number;
}

// 수강권 만료 판정 — 소진(횟수제 잔여<=0) / 상태 만료 / 만료일 지남
function isPassExpired(p: Pass): boolean {
  if (p.total_sessions > 0 && p.remaining_sessions <= 0) return true;
  if (p.status && p.status !== "valid" && p.status !== "paused") return true;
  const today = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  if (p.expires_at && p.expires_at !== "9999-12-31" && p.expires_at < today) return true;
  return false;
}

export default function CrmMemberDetailPage() {
  const router = useRouter();
  const params = useParams();
  const searchParams = useSearchParams();
  const memberId = Number(params.id);
  const { getIdToken } = useAuth();

  const [member, setMember] = useState<Member | null>(null);
  const [passes, setPasses] = useState<Pass[]>([]);
  // 다른 센터 담당 회원 = 조회 전용(편집·발급·삭제 차단)
  const [readOnly, setReadOnly] = useState(false);
  const [staffList, setStaffList] = useState<
    { id: number; display_name: string; role: string; status: string }[]
  >([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [passOpen, setPassOpen] = useState(false);
  const [showExpiredPasses, setShowExpiredPasses] = useState(false); // 만료 수강권 펼치기
  const [usageOpen, setUsageOpen] = useState(false);
  const [usageReload, setUsageReload] = useState(0);
  // 수강권 카드에 '환불' 상세를 붙이기 위한 상품별 환불 요약
  const passRefundMap = useRefundMap(memberId, usageReload);
  const [paymentDetail, setPaymentDetail] = useState<PaymentDetail | null>(null);
  const [lockerOpen, setLockerOpen] = useState(false);
  const [holdTarget, setHoldTarget] = useState<{ kind: "membership" | "rental"; id: number } | null>(null);
  const [detailPassId, setDetailPassId] = useState<number | null>(null);
  const [passStartEdit, setPassStartEdit] = useState(false); // 결제내역 '수정' 진입 시 편집 모드로 열기
  // 현재 보유(상단 요약) 편집용 실제 레코드
  const [holdMs, setHoldMs] = useState<MembershipRow[]>([]);
  const [holdRs, setHoldRs] = useState<RentalRow[]>([]);
  // 배정된 락커(실제 레코드) — current_locker 스냅샷이 없어도 현재 보유에 표시
  const [holdLockers, setHoldLockers] = useState<
    { id: number; zone_name: string; number: number; start_date: string | null; expires_at: string | null; password?: string | null }[]
  >([]);
  // 홀딩(일시정지) 기록 — 현재보유 카드에 [홀딩](기간 내)·[예정](시작 전) 칩 표시용
  const [pauses, setPauses] = useState<
    { id: number; pass_id: number | null; membership_id: number | null; rental_id: number | null; start_date: string; end_date: string; status: string }[]
  >([]);
  const [bodyOpen, setBodyOpen] = useState(false);
  const [bodyReload, setBodyReload] = useState(0);
  // 탭: 정보 / 예약내역 / 출석내역 / 결제내역 / 강사기록 / 회원공유기록 / 로그
  const [tab, setTab] = useState<
    "info" | "reservations" | "attendance" | "payments" | "workout" | "shared" | "mileage" | "logs"
  >("info");
  // 현재 유저 권한 (members.edit_basic / members.edit_usage / members.delete)
  const [perms, setPerms] = useState<Record<string, boolean>>({});
  // 로그인 직원 본인 center_member_id — 발급 시 판매자 기본값
  const [myMemberId, setMyMemberId] = useState<number | null>(null);

  // 결제 후 흐름 (계약서 작성 선택)
  const [pendingPassId, setPendingPassId] = useState<number | null>(null);
  const [choiceOpen, setChoiceOpen] = useState(false);
  const [templatePickerOpen, setTemplatePickerOpen] = useState(false);
  const [purchaseDone, setPurchaseDone] = useState(false);

  // 계약서 페이지에서 ?purchase=done 으로 돌아온 경우 배너 노출
  useEffect(() => {
    if (searchParams.get("purchase") === "done") {
      setPurchaseDone(true);
      // URL 파라미터 클리어 (history 그대로 두고 query만 제거)
      router.replace(`/crm/members/${memberId}`);
    }
  }, [searchParams, router, memberId]);

  // 수강권/회원권 관리 페이지의 '발급' 버튼 → 회원 선택 후 ?issue=pass|membership 로 진입 시 자동으로 발급 창 열기
  useEffect(() => {
    const issue = searchParams.get("issue");
    if (issue === "pass") setPassOpen(true);
    else if (issue === "membership") setUsageOpen(true);
    if (issue) router.replace(`/crm/members/${memberId}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams, memberId]);

  // 개인 CRM에서 다른 센터 담당 회원을 조회 전용으로 열람할 때 ?center=<id>
  const foreignCenter = searchParams.get("center");

  const load = useCallback(async () => {
    setError("");
    try {
      const token = await getIdToken();
      if (!token) throw new Error("로그인 정보를 확인할 수 없습니다");
      const res = await fetch(
        `/api/crm/members/${memberId}${foreignCenter ? `?center=${foreignCenter}` : ""}`,
        {
          headers: { authorization: `Bearer ${token}` },
          cache: "no-store",
        }
      );
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "조회 실패");
      setMember(data.member);
      setPasses(data.passes ?? []);
      setReadOnly(!!data.read_only);
    } catch (e) {
      setError(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setLoading(false);
    }
  }, [getIdToken, memberId, foreignCenter]);

  useEffect(() => {
    if (memberId) load();
  }, [memberId, load]);

  // 현재 보유(회원권·대여권) 실제 레코드 로드 — 상단 요약 칩을 편집 가능한 상세로 열기 위함
  useEffect(() => {
    (async () => {
      const token = await getIdToken();
      if (!token) return;
      const h = { authorization: `Bearer ${token}` };
      const [mR, rR, lR, pR] = await Promise.all([
        fetch(`/api/crm/memberships?member_id=${memberId}`, { headers: h, cache: "no-store" }),
        fetch(`/api/crm/rentals?member_id=${memberId}`, { headers: h, cache: "no-store" }),
        fetch(`/api/crm/lockers/of-member?member_id=${memberId}`, { headers: h, cache: "no-store" }),
        fetch(`/api/crm/pauses?member_id=${memberId}`, { headers: h, cache: "no-store" }),
      ]);
      if (mR.ok) setHoldMs((await mR.json()).memberships ?? []);
      if (rR.ok) setHoldRs((await rR.json()).rentals ?? []);
      if (lR.ok) setHoldLockers((await lR.json()).lockers ?? []);
      if (pR.ok) setPauses((await pR.json()).pauses ?? []);
    })();
  }, [memberId, usageReload, getIdToken]);

  // 현재 유저의 회원 관련 권한 로드
  useEffect(() => {
    (async () => {
      try {
        const token = await getIdToken();
        if (!token) return;
        const res = await fetch("/api/crm/bootstrap", {
          headers: { authorization: `Bearer ${token}` },
          cache: "no-store",
        });
        if (res.ok) {
          const data = await res.json();
          setPerms(data.permissions ?? {});
          setMyMemberId(data.centerMemberId ?? null);
        }
      } catch {
        /* ignore */
      }
    })();
  }, [getIdToken]);

  // 조회 전용(다른 센터 회원)이면 모든 편집·삭제 차단
  const canEditBasic = !readOnly && !!perms["members.edit_basic"];
  const canEditUsage = !readOnly && !!perms["members.edit_usage"];
  const canDelete = !readOnly && !!perms["members.delete"];
  const canEditSales = !readOnly && !!perms["sales.edit"];
  const canRefundSales = !readOnly && (!!perms["sales.refund"] || !!perms["sales.edit"]);
  const canDeleteSales = !readOnly && !!perms["sales.delete"];

  // 직원 목록 1회 로드 (수강권 발급 모달 + 상세 모달 공용)
  useEffect(() => {
    (async () => {
      const token = await getIdToken();
      if (!token) return;
      const res = await fetch("/api/crm/staff?scope=names", {
        headers: { authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        const data = await res.json();
        setStaffList(
          (data.staff ?? []).filter((s: { status: string }) => s.status === "active")
        );
      }
    })();
  }, [getIdToken]);

  const remove = async () => {
    if (!confirm("이 회원을 삭제할까요? 수강권은 그대로 남아있어요.")) return;
    const token = await getIdToken();
    const res = await fetch(`/api/crm/members/${memberId}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    });
    const data = await res.json();
    if (!res.ok) {
      alert(data?.error || "삭제 실패");
      return;
    }
    router.push("/crm/members");
  };

  if (loading) {
    return (
      <div className="px-5 md:px-8 py-6 text-[13px] text-[#8C8270]">불러오는 중…</div>
    );
  }
  if (!member) {
    return (
      <div className="px-5 md:px-8 py-6">
        <BackLink />
        <div className="mt-4 text-[14px] text-[#6B5D47]">{error || "회원을 찾을 수 없습니다."}</div>
      </div>
    );
  }

  const onSnapSelect = (tag: string, name: string, period: string | null) => {
    setPaymentDetail({
      tag,
      name,
      period,
      source: "snapshot",
      priceWon: member.total_paid_won,
      paidAt: member.last_purchase_at,
    });
  };

  // 현재 보유(상단 요약) — 실제 유효 레코드가 있으면 그걸로 (편집 가능), 없으면 POS 스냅샷 fallback
  const staffName = (id: number | null) =>
    id ? staffList.find((s) => s.id === id)?.display_name ?? null : null;
  // 오늘(KST) 기준. UTC 로 하면 한국 자정~오전9시 사이 만료 판정이 하루 어긋난다.
  const holdToday = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  // 카드 칩([홀딩]·[홀딩예정]·[예정]·[임박]) — 아래 '회원권 · 대여권 · 락커' 목록과 같은 판정 함수
  const chipStateFor = (
    kind: "membership" | "pass" | "rental",
    id: number | null | undefined,
    startDate: string | null | undefined,
    expiresAt?: string | null
  ) => holdingChipState(pauses, kind, id, startDate, expiresAt);
  const validHoldMs = holdMs.filter((m) => m.status === "valid" && m.expires_at >= holdToday);
  const validHoldRs = holdRs.filter((r) => r.status === "valid" && r.expires_at >= holdToday);
  // 배정된 락커 중 유효기간이 남은 것 (만료 락커는 현재 보유에 제외 — 회원권·대여권과 동일 기준)
  const validHoldLockers = holdLockers.filter((l) => !l.expires_at || l.expires_at >= holdToday);
  const validHoldPasses = passes.filter(
    (p) =>
      p.status === "valid" &&
      p.expires_at >= holdToday &&
      // 횟수제(총 회차 > 0)는 잔여가 남아 있어야 '현재 보유'.
      // 모두 예약·출석 완료(잔여 0)면 소진된 수강권이라 현재 보유에서 제외.
      // 기간제(총 0)는 회차 개념이 없어 만료일까지 계속 보유로 표시.
      (!p.total_sessions || p.total_sessions <= 0 || (p.remaining_sessions ?? 0) > 0)
  );
  // 락커(배정) + 락커 대여권 병합 → 현재 보유에서 중복 제거
  const { cards: holdLockerCards, usedRentalIds: holdUsedRentalIds } = mergeLockerItems(
    validHoldLockers,
    validHoldRs
  );
  const holdOtherRs = validHoldRs.filter((r) => !holdUsedRentalIds.has(r.id));
  // 홀딩 모달 '함께 홀딩' 후보 — 현재 보유 중인 유효 상품 전체(회원권·수강권·대여권/락커)
  const holdCandidates: HoldCandidate[] = [
    ...validHoldMs.map((m) => ({
      kind: "membership" as const,
      id: m.id,
      name: m.plan_name,
      expiresAt: m.expires_at,
      createdAt: m.created_at ?? null,
      isPaused: !!m.is_paused,
    })),
    ...validHoldPasses.map((p) => ({
      kind: "pass" as const,
      id: p.id,
      name: p.lesson_kind,
      expiresAt: p.expires_at,
      createdAt: (p as { created_at?: string }).created_at ?? null,
      isPaused: !!p.is_paused,
    })),
    ...validHoldRs.map((r) => ({
      kind: "rental" as const,
      id: r.id,
      name: r.item_name,
      expiresAt: r.expires_at,
      createdAt: r.created_at ?? null,
      isPaused: !!r.is_paused,
      tag: /^(락커|상가)/.test(r.item_name.trim()) ? "락커" : "대여권",
    })),
  ];

  const hasHoldings =
    validHoldMs.length > 0 ||
    validHoldRs.length > 0 ||
    validHoldPasses.length > 0 ||
    validHoldLockers.length > 0 ||
    !!member.current_membership ||
    !!member.current_pass ||
    !!member.current_rental ||
    !!member.current_locker;

  // '보유 상품' 개수 = 현재 보유에 실제 표시되는 항목 수.
  // 회원권/수강권/대여권은 라이브 유효 레코드 우선(없으면 POS 스냅샷), 락커는 병합 카드 수.
  const snapCount = (s: string | null | undefined) => (s ? splitTopLevel(s).length : 0);
  const currentHoldings =
    (validHoldMs.length > 0 ? validHoldMs.length : snapCount(member.current_membership)) +
    (validHoldPasses.length > 0 ? validHoldPasses.length : snapCount(member.current_pass)) +
    (holdOtherRs.length > 0 ? holdOtherRs.length : snapCount(member.current_rental)) +
    holdLockerCards.length;

  return (
    <div className="px-5 md:px-8 pt-2 pb-6 md:pt-3 md:pb-8 max-w-5xl mx-auto">
      <BackLink />

      {readOnly && (
        <div className="mt-3 mb-1 px-3.5 py-2.5 rounded-xl bg-[#EEF1E3] dark:bg-[#3a4127]/60 border border-[#D8DEC3] dark:border-[#4a5334] text-[12.5px] text-[#5c6b30] dark:text-[#A8B87A] leading-relaxed">
          🏢 <strong>다른 센터에서 담당하는 회원</strong>입니다. 조회만 가능하며, 수강권 발급·정보 수정·삭제는 해당 센터로 전환하거나 앱에서 진행하세요.
        </div>
      )}

      <header className="mt-3 mb-5 rounded-2xl border border-[#E8E0D0] dark:border-zinc-800 bg-white/75 dark:bg-zinc-900 px-4 py-4 md:px-5 md:py-5 shadow-sm">
        <div className="flex flex-col lg:flex-row lg:items-stretch gap-4">
          {/* 사진 + 이름 + 연락처 */}
          <div className="min-w-0 flex items-start gap-3 lg:shrink-0">
            <FacePhotoUpload
              memberId={member.id}
              current={member.face_image_data}
              canEdit={canEditBasic}
              onSaved={load}
            />
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h1 className="text-[22px] md:text-[26px] leading-tight font-bold text-[#2A251D] dark:text-zinc-100">
                  {member.name}
                </h1>
                {member.linked_firebase_uid ? (
                  <span
                    className="px-2.5 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 text-[11.5px] font-semibold dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-900/60"
                    title="회원앱에 로그인해 CRM 레코드와 계정이 연결된 상태예요."
                  >
                    앱 연동
                  </span>
                ) : (
                  <span
                    className="px-2.5 py-0.5 rounded-full bg-zinc-50 text-zinc-500 border border-zinc-200 text-[11.5px] font-semibold dark:bg-zinc-800 dark:text-zinc-400 dark:border-zinc-700"
                    title="회원앱 계정과 아직 연결되지 않았어요. 회원이 앱에서 셀프 가입하면 자동 연동됩니다."
                  >
                    앱 미연동
                  </span>
                )}
                <span className={`px-2.5 py-0.5 rounded-full border text-[11.5px] font-semibold ${
                  isMemberActive(member)
                    ? "bg-[#6B7B3A]/10 text-[#5a6932] border-[#6B7B3A]/25 dark:bg-[#6B7B3A]/25 dark:text-[#A8B87A] dark:border-[#6B7B3A]/40"
                    : "bg-[#F5F0E5] text-[#8C8270] border-[#E8E0D0] dark:bg-zinc-800 dark:text-zinc-400 dark:border-zinc-700"
                }`}>
                  {isMemberActive(member) ? "이용중" : "확인 필요"}
                </span>
              </div>
              <div className="mt-3.5 space-y-1.5">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <HeaderInlineEdit
                    memberId={member.id}
                    field="phone"
                    value={member.phone}
                    placeholder="연락처 없음"
                    inputMode="tel"
                    formatDisplay={(v) => (v ? formatPhone(String(v)) : "연락처 없음")}
                    canEdit={canEditBasic}
                    onSaved={load}
                    className="text-[15px] font-semibold text-[#2A251D] dark:text-zinc-100"
                  />
                </div>
                <div className="text-[15px] font-semibold text-[#2A251D] dark:text-zinc-100">
                  <span className="text-[13.5px] text-[#8C8270] dark:text-zinc-500 mr-1">출석번호</span>
                  <HeaderInlineEdit
                    memberId={member.id}
                    field="attendance_no"
                    value={member.attendance_no}
                    placeholder="미지정"
                    inputMode="numeric"
                    numeric
                    canEdit={canEditUsage}
                    onSaved={load}
                    className="tabular-nums"
                  />
                </div>
                {/* 액션 버튼 — 2열 격자. 칸 크기가 같아 위·아래 줄의 좌우 끝이 맞는다. */}
                <div className="mt-3 grid grid-cols-2 gap-2 w-full max-w-[340px]">
                  <CheckInButton
                    memberId={member.id}
                    centerId={foreignCenter ? Number(foreignCenter) : undefined}
                    onDone={load}
                  />
                  {member.linked_firebase_uid && (
                    <UnlinkAppButton memberId={member.id} canEdit={canEditBasic} onDone={load} />
                  )}
                  <MemberMessageButton
                    memberId={member.id}
                    memberName={member.name}
                    memberPhone={member.phone}
                    linked={!!member.linked_firebase_uid}
                  />
                  <MemberCouponsButton memberId={member.id} memberName={member.name} />
                </div>
              </div>
            </div>
          </div>

          {/* 요약 통계 — 사진/이름 옆 남는 공간 채움 */}
          <div className="flex-1 min-w-0 flex flex-col gap-2">
            {canDelete && (
              <div className="flex justify-end">
                <button
                  onClick={remove}
                  className="px-3 py-1 rounded-lg border border-red-200 dark:border-red-900 text-[12px] text-red-700 dark:text-red-300 hover:bg-red-50"
                >
                  회원 삭제
                </button>
              </div>
            )}
            <div className="grid grid-cols-2 xl:grid-cols-3 gap-2 h-full">
              <SummaryMetric label="최종 만료" value={fmtExp(member.final_expire_at)} hint={expireHint(member.final_expire_at)} tone={expireTone(member.final_expire_at)} />
              <SummaryMetric label="누적 결제" value={`${formatWon(member.total_paid_won)}원`} hint={member.last_purchase_at ? `최근 ${member.last_purchase_at}` : "결제 기록 없음"} tone="money" />
              <SummaryMetric label="마지막 출석" value={member.last_attended_at ?? "—"} hint={attendanceHint(member.last_attended_at)} />
              <SummaryMetric label="보유 상품" value={`${currentHoldings}종`} hint={currentHoldings > 0 ? "보유 내역 있음" : "보유 내역 없음"} />
              <SummaryMetric label="마일리지" value={`${(member.mileage ?? 0).toLocaleString()}P`} hint={(member.mileage ?? 0) > 0 ? "사용 가능" : "적립 내역 없음"} tone="money" />
              <SummaryMetric label="생년월일" value={member.birth ? String(member.birth).slice(0, 10) : "—"} hint={birthHint(member.birth)} />
            </div>
          </div>
        </div>
      </header>

      {/* 탭: 정보 / 예약내역 / 출석내역 / 결제내역 / 강사기록 / 회원공유기록 / 로그 */}
      <div className="mb-4 flex gap-1.5 border-b border-[#E8E0D0] dark:border-zinc-800 overflow-x-auto">
        {(["info", "reservations", "attendance", "payments", "workout", "shared", "mileage", "logs"] as const).map((t) => (
          <button
            key={t}
            type="button"
            onClick={() => setTab(t)}
            className={`px-4 py-2 -mb-px text-[13px] font-medium border-b-2 transition-colors whitespace-nowrap
              ${tab === t
                ? "border-[#6B7B3A] text-[#6B7B3A] dark:text-[#A8B87A] dark:border-[#A8B87A]"
                : "border-transparent text-[#8C8270] hover:text-[#3A342A]"
              }`}
          >
            {t === "info"
              ? "정보"
              : t === "reservations"
                ? "예약내역"
                : t === "attendance"
                  ? "출석내역"
                  : t === "payments"
                    ? "결제내역"
                    : t === "workout"
                      ? "강사기록"
                      : t === "shared"
                        ? "회원공유기록"
                        : t === "mileage"
                          ? "마일리지"
                          : "로그"}
          </button>
        ))}
      </div>

      {tab === "logs" ? (
        <MemberLogsSection memberId={member.id} staffList={staffList} />
      ) : tab === "payments" ? (
        <MemberPaymentsSection
          memberId={member.id}
          memberMileage={member.mileage ?? 0}
          staffList={staffList}
          canEdit={canEditSales}
          canRefund={canRefundSales}
          canDelete={canDeleteSales}
          onChanged={() => {
            load();
            setUsageReload((n) => n + 1);
          }}
          onEditPass={(passId) => {
            setPassStartEdit(true);
            setDetailPassId(passId);
          }}
          onEditMembership={async (membershipId) => {
            // 미리 불러둔 목록(holdMs)에만 의존하면 목록이 아직 안 왔거나 빠진 건은
            // '수정' 을 눌러도 아무 일도 일어나지 않는다 → 없으면 그 자리에서 다시 조회.
            let m = holdMs.find((x) => x.id === membershipId);
            if (!m) {
              try {
                const token = await getIdToken();
                if (token) {
                  const res = await fetch(`/api/crm/memberships?member_id=${memberId}`, {
                    headers: { authorization: `Bearer ${token}` },
                    cache: "no-store",
                  });
                  if (res.ok) {
                    const list = ((await res.json()).memberships ?? []) as MembershipRow[];
                    setHoldMs(list);
                    m = list.find((x) => x.id === membershipId);
                  }
                }
              } catch {
                /* 아래 안내로 처리 */
              }
            }
            if (m) setPaymentDetail({ ...membershipToDetail(m, staffName), startInEdit: true });
            else alert("회원권 정보를 불러오지 못했어요. 새로고침 후 다시 시도해 주세요.");
          }}
          onEditRental={async (rentalId) => {
            // 운동복·락커·기타 대여권도 회원권·수강권과 같은 방식으로 상품 편집 창을 연다.
            let r = holdRs.find((x) => x.id === rentalId);
            if (!r) {
              try {
                const token = await getIdToken();
                if (token) {
                  const res = await fetch(`/api/crm/rentals?member_id=${memberId}`, {
                    headers: { authorization: `Bearer ${token}` },
                    cache: "no-store",
                  });
                  if (res.ok) {
                    const list = ((await res.json()).rentals ?? []) as RentalRow[];
                    setHoldRs(list);
                    r = list.find((x) => x.id === rentalId);
                  }
                }
              } catch {
                /* 아래 안내로 처리 */
              }
            }
            if (r) setPaymentDetail({ ...rentalToDetail(r, staffName), startInEdit: true });
            else alert("대여권 정보를 불러오지 못했어요. 새로고침 후 다시 시도해 주세요.");
          }}
        />
      ) : tab === "reservations" ? (
        <MemberReservationsSection memberId={member.id} />
      ) : tab === "attendance" ? (
        <MemberAttendanceSection memberId={member.id} />
      ) : tab === "workout" ? (
        <MemberWorkoutLogsSection memberId={member.id} canEdit={canEditUsage} kind="trainer" />
      ) : tab === "shared" ? (
        <MemberWorkoutLogsSection memberId={member.id} canEdit={canEditUsage} kind="shared" />
      ) : tab === "mileage" ? (
        <MemberMileageSection memberId={member.id} reloadKey={usageReload} />
      ) : (
      <>
      {(hasHoldings || !readOnly) && (
        <section className="mb-4">
          <div className="mb-2 flex items-center justify-between gap-2">
            <div className="text-[12px] font-semibold text-[#6B5D47] dark:text-zinc-400">현재 보유</div>
            {!readOnly && (
              <div className="flex items-center gap-1.5">
                <button
                  onClick={() => setUsageOpen(true)}
                  className="px-3 py-1.5 rounded-lg border border-[#6B7B3A] text-[#6B7B3A] dark:text-[#A8B87A] text-[12.5px] font-semibold hover:bg-[#6B7B3A]/5"
                >
                  + 회원권 발급
                </button>
                <button
                  onClick={() => setPassOpen(true)}
                  className="px-3 py-1.5 rounded-lg bg-[#6B7B3A] text-white text-[12.5px] font-semibold hover:bg-[#5a6932]"
                >
                  + 수강권 발급
                </button>
              </div>
            )}
          </div>
          {hasHoldings ? (
          <ScheduledLast className="flex flex-wrap gap-1.5 px-3.5 py-3 rounded-xl border border-[#E8E0D0]/70 dark:border-zinc-800 bg-[#FBF7EB] dark:bg-zinc-900/60">
          {/* 회원권: 실제 레코드 우선(편집 가능), 없으면 스냅샷 */}
          {validHoldMs.length > 0
            ? validHoldMs.map((m) => (
                <SnapHoldingCard
                  key={`hm${m.id}`}
                  tag="회원권"
                  name={m.plan_name}
                  period={fmtPeriod(m.start_date, m.expires_at)}
                  holdState={chipStateFor("membership", m.id, m.start_date, m.expires_at)}
                  onClick={() => setPaymentDetail(membershipToDetail(m, staffName))}
                />
              ))
            : holdingCards("회원권", member.current_membership, onSnapSelect)}
          {/* 수강권: 실제 레코드 우선(수강권 수정) */}
          {validHoldPasses.length > 0
            ? validHoldPasses.map((p) => (
                <SnapHoldingCard
                  key={`hp${p.id}`}
                  tag="수강권"
                  name={stripPassCountSuffix(p.lesson_kind)}
                  period={`잔여 ${p.remaining_sessions}/${p.total_sessions}회 · ${p.expires_at === "9999-12-31" ? "무기한" : `~${p.expires_at}`}`}
                  holdState={chipStateFor("pass", p.id, (p as { start_date?: string | null }).start_date ?? null, p.expires_at)}
                  onClick={() => { setPassStartEdit(false); setDetailPassId(p.id); }}
                />
              ))
            : holdingCards("수강권", member.current_pass, onSnapSelect)}
          {/* 대여권: 실제 레코드 우선(편집 가능). 락커 대여권은 아래 락커 항목으로 합쳐 표시 */}
          {holdOtherRs.length > 0
            ? holdOtherRs.map((r) => (
                <SnapHoldingCard
                  key={`hr${r.id}`}
                  tag="대여권"
                  name={r.item_name}
                  period={fmtPeriod(r.start_date, r.expires_at)}
                  holdState={chipStateFor("rental", r.id, r.start_date, r.expires_at)}
                  onClick={() => setPaymentDetail(rentalToDetail(r, staffName))}
                />
              ))
            : validHoldLockers.length === 0 && holdLockerCards.length === 0
              ? holdingCards("대여권", member.current_rental, onSnapSelect)
              : null}
          {/* 락커: 배정(자리) + 락커 대여권 을 하나로 합쳐 표시. 미배정이면 빨간 칩 */}
          {holdLockerCards.length > 0
            ? holdLockerCards.map((c) => (
                <SnapHoldingCard
                  key={c.key}
                  tag="락커"
                  name={c.assign ? `${c.assign.zone_name} ${c.assign.number}번` : c.name}
                  period={fmtPeriod(c.start, c.exp)}
                  lockerUnassigned={!c.assign}
                  holdState={chipStateFor("rental", c.rental?.id, c.start, c.exp)}
                  onClick={
                    c.rental
                      ? () =>
                          setPaymentDetail({
                            ...rentalToDetail(c.rental!, staffName),
                            lockerAssignId: c.assign?.id ?? null,
                            lockerAssignLabel: c.assign
                              ? `${c.assign.zone_name} ${c.assign.number}번`
                              : null,
                            lockerAssignPassword: c.assign?.password ?? null,
                          })
                      : c.assign
                        ? () => setPaymentDetail(lockerAssignToDetail(c.assign!))
                        : () => setLockerOpen(true)
                  }
                />
              ))
            : member.current_locker &&
              splitTopLevel(member.current_locker).map((chunk, i) => {
                const { name, period } = splitNamePeriod(chunk);
                return (
                  <SnapHoldingCard
                    key={`locker-${i}`}
                    tag="락커"
                    name={name}
                    period={period}
                    onClick={() => setLockerOpen(true)}
                  />
                );
              })}
          </ScheduledLast>
          ) : (
            <div className="px-3.5 py-3 rounded-xl border border-dashed border-[#E8E0D0]/70 dark:border-zinc-800 text-[12.5px] text-[#8C8270] dark:text-zinc-500">
              보유 중인 상품이 없어요. 오른쪽 발급 버튼으로 추가해 주세요.
            </div>
          )}
        </section>
      )}

      <MemoSection memberId={member.id} memo={member.memo} onSaved={load} />

      <div className="mb-6 grid grid-cols-1 lg:grid-cols-2 gap-3">
        <DetailSection title="기본 정보">
          <EditableInfoCard canEdit={canEditBasic} memberId={member.id} field="name" label="이름" value={member.name} type="text" onSaved={load} />
          <EditableInfoCard canEdit={canEditBasic} memberId={member.id} field="phone" label="연락처" value={member.phone} type="text" formatDisplay={(v) => (v ? formatPhone(String(v)) : "—")} onSaved={load} />
          <EditableInfoCard canEdit={canEditBasic} memberId={member.id} field="gender" label="성별" value={member.gender} type="select" options={[{ v: "M", l: "남" }, { v: "F", l: "여" }]} formatDisplay={(v) => (v ? GENDER_LABEL[v as "M" | "F" | "N"] ?? String(v) : "—")} onSaved={load} />
          <EditableInfoCard canEdit={canEditBasic} memberId={member.id} field="birth" label="생년월일" value={member.birth} type="birth" onSaved={load} />
          <EditableInfoCard canEdit={canEditBasic} memberId={member.id} field="email" label="이메일" value={member.email} type="text" onSaved={load} />
          <EditableInfoCard canEdit={canEditUsage} memberId={member.id} field="address" label="주소" value={member.address} type="text" onSaved={load} />
        </DetailSection>

      <DetailSection title="등록 정보">
        <EditableInfoCard canEdit={canEditBasic} memberId={member.id} field="member_type" label="회원 유형" value={member.member_type} type="select" options={[{ v: "provisional", l: "가회원" }, { v: "full", l: "정회원" }, { v: "matched", l: "연동 회원" }]} formatDisplay={(v) => (v ? MEMBER_TYPE_LABEL[String(v)] ?? String(v) : "—")} onSaved={load} />
        <EditableInfoCard canEdit={canEditUsage} memberId={member.id} field="registration_type" label="신규/재등록" value={member.registration_type} type="select" options={[{ v: "신규", l: "신규" }, { v: "재등록", l: "재등록" }]} onSaved={load} />
        <EditableInfoCard canEdit={canEditUsage} memberId={member.id} field="registered_at" label="최근 등록일" value={member.registered_at} type="date" onSaved={load} />
        <EditableInfoCard canEdit={canEditUsage} memberId={member.id} field="first_use_at" label="이용 시작일" value={member.first_use_at} type="date" onSaved={load} />
        <EditableInfoCard canEdit={canEditUsage} memberId={member.id} field="final_expire_at" label="최종 만료일" value={member.final_expire_at} type="date" formatDisplay={(v) => fmtExp(v as string | null)} onSaved={load} />
        <EditableInfoCard canEdit={canEditUsage} memberId={member.id} field="last_purchase_at" label="마지막 구매일" value={member.last_purchase_at} type="date" onSaved={load} />
      </DetailSection>

      <DetailSection title="이용 정보">
        <EditableInfoCard canEdit={canEditUsage} memberId={member.id} field="last_attended_at" label="마지막 출석일" value={member.last_attended_at} type="date" onSaved={load} />
        <EditableInfoCard canEdit={canEditUsage} memberId={member.id} field="total_paid_won" label="누적 결제" value={member.total_paid_won} type="number" suffix="원" onSaved={load} />
        <EditableInfoCard canEdit={canEditUsage} memberId={member.id} field="attendance_no" label="출석번호" value={member.attendance_no} type="text" onSaved={load} />
        <EditableInfoCard canEdit={canEditUsage} memberId={member.id} field="workout_goal" label="운동 목적" value={member.workout_goal} type="text" onSaved={load} />
        <MileageAdjustCard canEdit={canEditUsage} memberId={member.id} value={member.mileage} onSaved={load} />
      </DetailSection>

      <DetailSection title="관리 정보">
        <EditableInfoCard canEdit={canEditUsage} memberId={member.id} field="visit_route" label="방문 경로" value={member.visit_route} type="text" onSaved={load} />
        <EditableInfoCard
          canEdit={canEditUsage}
          memberId={member.id}
          field="counselor"
          label="상담 담당자"
          value={member.counselor}
          type="select"
          options={[
            { v: "", l: "지정 안 함" },
            ...staffList
              .filter((s) => s.status === "active")
              .map((s) => ({ v: s.display_name, l: s.display_name })),
          ]}
          onSaved={load}
        />
        <EditableInfoCard canEdit={canEditUsage} memberId={member.id} field="marketing_consent" label="광고성 수신" value={member.marketing_consent} type="bool" onSaved={load} />
      </DetailSection>
      </div>

      {error && (
        <div className="mb-4 px-3 py-2 rounded-lg bg-red-50 dark:bg-red-950/40 text-[13px] text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      <section>
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-[14.5px] font-semibold text-[#2A251D] dark:text-zinc-100">
            수강권 ({passes.filter((p) => !isPassExpired(p)).length})
          </h2>
        </div>
        {passes.length === 0 ? (
          member.current_pass ? (
            <ul className="space-y-2">
              {splitTopLevel(member.current_pass).map((chunk, i) => {
                const { name, period } = splitNamePeriod(chunk);
                return (
                  <li key={`snap-pass-${i}`}>
                    <button
                      onClick={() => onSnapSelect("수강권", name, period)}
                      className="w-full text-left px-4 py-3 rounded-xl border border-[#E8E0D0] dark:border-zinc-800 bg-[#FBF7EB] dark:bg-zinc-900/60 hover:border-[#6B7B3A]/50 transition-colors"
                    >
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="text-[14px] font-semibold text-[#2A251D] dark:text-zinc-100">
                          {name}
                        </span>
                        <span className="px-2 py-0.5 rounded text-[11px] font-semibold bg-[#F5F0E5] text-[#A89B80] dark:bg-zinc-800 dark:text-zinc-500">
                          이전 기록
                        </span>
                      </div>
                      {period && (
                        <div className="mt-1 text-[12.5px] text-[#6B5D47] dark:text-zinc-400">{period}</div>
                      )}
                      <div className="mt-0.5 text-[11.5px] text-[#A89B80]">
                        이전 POS 이관 · 정식 발급하면 잔여 횟수·강사 지정 및 수정이 가능합니다
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <div className="px-4 py-8 text-center text-[13px] text-[#8C8270] border border-dashed border-[#E8E0D0] dark:border-zinc-700 rounded-xl">
              발급된 수강권이 없습니다.
            </div>
          )
        ) : (
          (() => {
            const renderPass = (p: Pass) => {
              const rf = passRefundMap[`p${p.id}`] ?? null;
              return (
              <li key={p.id}>
                <button
                  onClick={() => { setPassStartEdit(false); setDetailPassId(p.id); }}
                  className="w-full text-left px-4 py-3 rounded-xl border border-[#E8E0D0] dark:border-zinc-800 bg-[#FEFCF7] dark:bg-zinc-900 hover:border-[#6B7B3A]/50 transition-colors"
                >
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="text-[14px] font-semibold text-[#2A251D] dark:text-zinc-100">
                      {p.lesson_kind}
                    </span>
                    <PassStatusChip
                      status={p.status}
                      totalSessions={p.total_sessions}
                      remainingSessions={p.remaining_sessions}
                    />
                  </div>
                  <div className="mt-1 text-[12.5px] text-[#6B5D47] dark:text-zinc-400">
                    {ISSUE_TYPE_LABEL[p.issue_type] ?? p.issue_type} ·{" "}
                    잔여 {p.remaining_sessions}/{p.total_sessions}회 ·{" "}
                    {p.session_minutes}분 · {formatWon(p.price_won)}원 ·{" "}
                    {p.payment_method === "etc" && p.payment_method_custom
                      ? p.payment_method_custom
                      : PAYMENT_METHOD_LABEL[p.payment_method] ?? p.payment_method}
                  </div>
                  <div className="mt-0.5 text-[11.5px] text-[#A89B80]">
                    발급 {p.issued_at} · 만료{" "}
                    {p.expires_at === "9999-12-31" ? "무기한" : p.expires_at}
                  </div>
                  {rf && <RefundNote info={rf} />}
                </button>
              </li>
              );
            };
            const validPasses = passes.filter((p) => !isPassExpired(p));
            const expiredPasses = passes.filter((p) => isPassExpired(p));
            return (
              <>
                {validPasses.length > 0 ? (
                  <ul className="space-y-2">{validPasses.map(renderPass)}</ul>
                ) : (
                  <div className="px-4 py-4 text-center text-[12.5px] text-[#8C8270] border border-dashed border-[#E8E0D0] dark:border-zinc-700 rounded-xl">
                    유효한 수강권이 없어요.
                  </div>
                )}
                {expiredPasses.length > 0 && (
                  <div className="mt-2.5">
                    <button
                      type="button"
                      onClick={() => setShowExpiredPasses((v) => !v)}
                      className="w-full px-3 py-2 rounded-lg border border-[#E8E0D0] dark:border-zinc-800 bg-[#F5F0E5]/50 dark:bg-zinc-900/50 text-[12.5px] font-semibold text-[#8C8270] dark:text-zinc-400 hover:bg-[#F5F0E5] dark:hover:bg-zinc-800/60"
                    >
                      {showExpiredPasses
                        ? `만료된 수강권 접기 ▴`
                        : `만료된 수강권 ${expiredPasses.length}건 펼치기 ▾`}
                    </button>
                    {showExpiredPasses && (
                      <ul className="space-y-2 mt-2">{expiredPasses.map(renderPass)}</ul>
                    )}
                  </div>
                )}
              </>
            );
          })()
        )}
      </section>

      <UsageSection
        memberId={member.id}
        reloadKey={usageReload}
        staffList={staffList}
        onOpenDetail={setPaymentDetail}
        onOpenLocker={() => setLockerOpen(true)}
      />

      <SignedContractsSection memberId={member.id} />

      <BodyMeasurementSection memberId={member.id} onOpen={() => setBodyOpen(true)} reloadKey={bodyReload} />
      </>
      )}

      {/* 🚨 상세/홀딩 모달은 탭 조건 밖에 둔다 — '정보' 탭 JSX 안에 있으면
          결제내역 탭에서 '수정' 을 눌러도 모달이 마운트돼 있지 않아 아무 일도 일어나지 않는다. */}
      <HoldingDetailModal
        detail={paymentDetail}
        memberId={member.id}
        memberName={member.name}
        memberAttendanceNo={member.attendance_no}
        onClose={() => setPaymentDetail(null)}
        staffList={staffList}
        onSaved={() => setUsageReload((n) => n + 1)}
        onHold={(t) => {
          setPaymentDetail(null);
          setHoldTarget(t);
        }}
      />

      <LockerDetailModal
        open={lockerOpen}
        memberId={member.id}
        onClose={() => setLockerOpen(false)}
        onSaved={() => {
          setLockerOpen(false);
          load();
        }}
      />

      <HoldModal
        open={holdTarget !== null}
        passId={null}
        membershipId={holdTarget?.kind === "membership" ? holdTarget.id : null}
        rentalId={holdTarget?.kind === "rental" ? holdTarget.id : null}
        companions={holdCandidates}
        onClose={() => setHoldTarget(null)}
        onDone={() => {
          setHoldTarget(null);
          setUsageReload((n) => n + 1);
        }}
      />

      <BodyMeasurementModal
        memberId={member.id}
        open={bodyOpen}
        onClose={() => setBodyOpen(false)}
        onDone={() => {
          setBodyOpen(false);
          setBodyReload((n) => n + 1);
        }}
      />

      <PassIssueModal
        open={passOpen}
        onClose={() => setPassOpen(false)}
        memberId={member.id}
        memberMileage={member.mileage}
        staffList={staffList}
        myMemberId={myMemberId}
        onSuccess={(passId) => {
          setPassOpen(false);
          setPendingPassId(passId);
          setChoiceOpen(true);
          load();
        }}
      />
      <UsageIssueModal
        open={usageOpen}
        onClose={() => setUsageOpen(false)}
        memberId={member.id}
        memberMileage={member.mileage}
        staffList={staffList}
        myMemberId={myMemberId}
        onSuccess={() => {
          setUsageOpen(false);
          setUsageReload((n) => n + 1);
          load();
        }}
      />

      <PostIssueChoiceModal
        open={choiceOpen}
        onClose={() => {
          setChoiceOpen(false);
          setPendingPassId(null);
        }}
        onSign={() => {
          setChoiceOpen(false);
          setTemplatePickerOpen(true);
        }}
        onSkip={() => {
          setChoiceOpen(false);
          setPendingPassId(null);
          setPurchaseDone(true);
        }}
      />

      <TemplatePickerModal
        open={templatePickerOpen}
        onClose={() => {
          setTemplatePickerOpen(false);
          setPendingPassId(null);
        }}
        memberId={member.id}
        passId={pendingPassId}
      />

      <PurchaseDoneBanner
        open={purchaseDone}
        onClose={() => setPurchaseDone(false)}
      />

      <PassDetailModal
        passId={detailPassId}
        staffList={staffList}
        startInEdit={passStartEdit}
        onClose={() => {
          setDetailPassId(null);
          setPassStartEdit(false);
        }}
        onRefunded={() => {
          setDetailPassId(null);
          setPassStartEdit(false);
          load();
          // 현재보유 칩(홀딩/예정)·요약·상세목록은 usageReload 키에 의존 → 함께 갱신
          setUsageReload((n) => n + 1);
        }}
      />
    </div>
  );
}

function MemoSection({
  memberId,
  memo,
  onSaved,
}: {
  memberId: number;
  memo: string | null;
  onSaved: () => void;
}) {
  const { getIdToken } = useAuth();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(memo ?? "");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setText(memo ?? "");
    setEditing(false);
  }, [memo]);

  const save = async (value: string) => {
    setSaving(true);
    try {
      const token = await getIdToken();
      const res = await fetch(`/api/crm/members/${memberId}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ memo: value }),
      });
      if (res.ok) {
        setEditing(false);
        onSaved();
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mb-5">
      <div className="flex items-center justify-between mb-1">
        <span className="text-[11.5px] font-semibold text-[#8C8270] dark:text-zinc-500">메모</span>
        {!editing && (
          <div className="flex items-center gap-2">
            <button
              onClick={() => {
                setText(memo ?? "");
                setEditing(true);
              }}
              className="text-[11.5px] text-[#6B7B3A] dark:text-[#A8B87A] hover:underline"
            >
              {memo ? "수정" : "+ 메모 추가"}
            </button>
            {memo && (
              <button
                onClick={() => {
                  if (confirm("메모를 삭제할까요?")) save("");
                }}
                className="px-2 py-0.5 rounded-md border border-red-200 dark:border-red-900/60 text-[11.5px] font-semibold text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30"
              >
                삭제
              </button>
            )}
          </div>
        )}
      </div>
      {editing ? (
        <div>
          <textarea
            className={`${crmInputClass} min-h-[64px]`}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="메모를 입력하세요"
            autoFocus
          />
          <div className="mt-1.5 flex items-center gap-1.5">
            <button
              onClick={() => save(text.trim())}
              disabled={saving}
              className="px-3 py-1.5 rounded-lg bg-[#6B7B3A] text-white text-[12px] font-semibold hover:bg-[#5a6932] disabled:opacity-60"
            >
              {saving ? "저장 중…" : "저장"}
            </button>
            <button
              onClick={() => {
                setEditing(false);
                setText(memo ?? "");
              }}
              className="px-3 py-1.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 text-[12px] text-[#6B5D47] dark:text-zinc-400 hover:bg-[#F5F0E5]"
            >
              취소
            </button>
          </div>
        </div>
      ) : memo ? (
        <div className="px-3.5 py-2.5 rounded-lg bg-[#FBF7EB] dark:bg-zinc-900/60 border border-[#E8E0D0]/70 dark:border-zinc-800 text-[12.5px] text-[#6B5D47] dark:text-zinc-400 whitespace-pre-wrap leading-relaxed">
          {memo}
        </div>
      ) : (
        <div className="px-3.5 py-2 rounded-lg border border-dashed border-[#E8E0D0] dark:border-zinc-700 text-[12px] text-[#A89B80]">
          메모가 없습니다.
        </div>
      )}
    </div>
  );
}

/* 회원 상세 헤더 — 수동 출석 처리 버튼 */
function CheckInButton({
  memberId,
  centerId,
  onDone,
}: {
  memberId: number;
  centerId?: number;
  onDone: () => void;
}) {
  const { getIdToken } = useAuth();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; tone: "ok" | "warn" } | null>(null);
  // 오늘 출석 여부 — 출석했으면 [출석취소], 안 했으면 [출석 처리]로 토글.
  const [todayAttId, setTodayAttId] = useState<number | null>(null);
  const [checking, setChecking] = useState(true);

  const loadToday = useCallback(async () => {
    try {
      const token = await getIdToken();
      const t = todayDate();
      const res = await fetch(
        `/api/crm/members/${memberId}/attendances?from=${t}&to=${t}`,
        { headers: { authorization: `Bearer ${token}` }, cache: "no-store" }
      );
      if (res.ok) {
        const d = await res.json();
        const rows = (d.attendances ?? []) as { id: number }[];
        setTodayAttId(rows.length ? rows[0].id : null);
      }
    } catch {
      /* 조회 실패 시 기본(출석 처리) 유지 */
    } finally {
      setChecking(false);
    }
  }, [getIdToken, memberId]);

  useEffect(() => {
    loadToday();
  }, [loadToday]);

  const run = async () => {
    if (busy) return;
    setBusy(true);
    setMsg(null);
    try {
      const token = await getIdToken();
      const res = await fetch("/api/crm/attendances/check-in", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ member_id: memberId, source: "manual", ...(centerId ? { center_id: centerId } : {}) }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "출석 처리 실패");
      if (data.duplicate) {
        setMsg({ text: data.message || "이미 최근에 출석 처리됐어요.", tone: "warn" });
        loadToday(); // 이미 출석 상태 반영 → 버튼을 출석취소로
      } else {
        const awarded = Number(data.mileage_awarded) || 0;
        setMsg({
          text: awarded > 0 ? `출석 처리했어요. (+${awarded.toLocaleString()}P 적립)` : "출석 처리했어요.",
          tone: "ok",
        });
        setTodayAttId(data.attendance?.id ?? null);
        if (!data.attendance?.id) loadToday();
        onDone();
      }
    } catch (e) {
      setMsg({ text: e instanceof Error ? e.message : "네트워크 오류", tone: "warn" });
    } finally {
      setBusy(false);
      setTimeout(() => setMsg(null), 4000);
    }
  };

  const cancel = async () => {
    if (busy || todayAttId == null) return;
    if (!window.confirm("오늘 출석을 취소할까요?")) return;
    setBusy(true);
    setMsg(null);
    try {
      const token = await getIdToken();
      const res = await fetch(`/api/crm/attendances/${todayAttId}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${token}` },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "출석 취소 실패");
      const reversed = Number(data.mileage_reversed) || 0;
      setMsg({
        text: reversed > 0 ? `출석을 취소했어요. (−${reversed.toLocaleString()}P 회수)` : "출석을 취소했어요.",
        tone: "ok",
      });
      setTodayAttId(null);
      // 오늘 출석이 더 있으면(재입장 등) 다시 취소 상태로 반영
      loadToday();
      onDone();
    } catch (e) {
      setMsg({ text: e instanceof Error ? e.message : "네트워크 오류", tone: "warn" });
    } finally {
      setBusy(false);
      setTimeout(() => setMsg(null), 4000);
    }
  };

  const attended = todayAttId != null;

  return (
    <div className="relative w-full">
      <button
        type="button"
        onClick={attended ? cancel : run}
        disabled={busy || checking}
        className={`inline-flex h-9 w-full items-center justify-center gap-1.5 px-3 rounded-lg text-white text-[12.5px] font-semibold shadow-sm transition-colors disabled:opacity-60 ${
          attended
            ? "bg-[#C0392B] hover:bg-[#a93226]"
            : "bg-[#6B7B3A] hover:bg-[#5a6932]"
        }`}
      >
        <svg className="w-3.5 h-3.5 shrink-0" fill="none" stroke="currentColor" strokeWidth={2.2} viewBox="0 0 24 24">
          {attended ? (
            <path strokeLinecap="round" strokeLinejoin="round" d="M6 6l12 12M18 6L6 18" />
          ) : (
            <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
          )}
        </svg>
        {busy ? "처리 중…" : checking ? "확인 중…" : attended ? "출석취소" : "출석 처리"}
      </button>
      {msg && (
        <span
          className={`absolute left-0 top-full mt-1 whitespace-nowrap text-[12px] font-medium ${
            msg.tone === "ok" ? "text-[#6B7B3A] dark:text-[#A8B87A]" : "text-[#B47B2A]"
          }`}
        >
          {msg.text}
        </span>
      )}
    </div>
  );
}

/* 회원 상세 헤더 — 보유 쿠폰 (사용 가능 개수 표시 + 목록 창) */
interface MemberCouponRow {
  issueId: number;
  code: string;
  status: "issued" | "used" | "revoked" | "expired";
  issuedAt: string;
  expiresAt: string | null;
  usedAt: string | null;
  discountWon: number | null;
  name: string;
  benefit: string;
  condition: string;
}

function MemberCouponsButton({ memberId, memberName }: { memberId: number; memberName: string }) {
  const { getIdToken } = useAuth();
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<MemberCouponRow[]>([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    try {
      const token = await getIdToken();
      if (!token) return;
      const res = await fetch(`/api/crm/coupons/member/${memberId}`, {
        headers: { authorization: `Bearer ${token}` },
      });
      if (!res.ok) return;
      const data = await res.json();
      setRows((data.coupons ?? []) as MemberCouponRow[]);
    } catch {
      /* 쿠폰 조회 실패가 회원 상세를 막지 않는다 */
    } finally {
      setLoading(false);
    }
  }, [getIdToken, memberId]);

  useEffect(() => {
    load();
  }, [load]);

  /** 버튼에는 지금 쓸 수 있는 장수만 센다 — 사용·만료된 건 세면 오해를 만든다 */
  const usable = rows.filter((r) => r.status === "issued").length;

  const STATUS_META: Record<string, { label: string; cls: string }> = {
    issued: { label: "사용 가능", cls: "bg-[#6B7B3A]/12 text-[#4F5C2A] dark:bg-[#6B7B3A]/30 dark:text-[#A8B87A]" },
    used: { label: "사용 완료", cls: "bg-[#E8E0D0] text-[#6B5D47] dark:bg-zinc-800 dark:text-zinc-400" },
    expired: { label: "기간 만료", cls: "bg-[#E8E0D0] text-[#A89B80] dark:bg-zinc-800 dark:text-zinc-500" },
    revoked: { label: "회수됨", cls: "bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-300" },
  };

  return (
    <div>
      <button
        type="button"
        onClick={() => {
          setOpen(true);
          load();
        }}
        className="inline-flex h-9 w-full items-center justify-center gap-1.5 px-3 rounded-lg border border-[#B47B2A]/60 text-[#B47B2A] dark:border-amber-500/50 dark:text-amber-300 text-[12.5px] font-semibold bg-white dark:bg-zinc-900 hover:bg-[#B47B2A]/8 transition-colors"
      >
        <svg className="w-3.5 h-3.5 shrink-0" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" d="M4 8V6a2 2 0 012-2h12a2 2 0 012 2v2a2 2 0 000 4v2a2 2 0 01-2 2H6a2 2 0 01-2-2v-2a2 2 0 000-4z" />
          <path strokeLinecap="round" strokeLinejoin="round" d="M13 5v14" strokeDasharray="2 2" />
        </svg>
        보유 쿠폰{loading ? "" : ` (${usable})`}
      </button>

      <CrmModal open={open} onClose={() => setOpen(false)} title={`보유 쿠폰 · ${memberName}`} size="md">
        {loading ? (
          <div className="py-8 text-center text-[13px] text-[#8C8270]">불러오는 중…</div>
        ) : rows.length === 0 ? (
          <div className="py-10 text-center">
            <p className="text-[13px] text-[#8C8270] dark:text-zinc-500">보유한 쿠폰이 없어요.</p>
            <a
              href="/crm/coupons"
              className="mt-2 inline-block text-[12.5px] text-[#6B7B3A] dark:text-[#A8B87A] underline"
            >
              쿠폰 발급하러 가기
            </a>
          </div>
        ) : (
          <ul className="space-y-2">
            {rows.map((r) => {
              const meta = STATUS_META[r.status] ?? STATUS_META.issued;
              const dim = r.status !== "issued";
              return (
                <li
                  key={r.issueId}
                  className={`rounded-xl border px-3.5 py-3 ${
                    dim
                      ? "border-[#E8E0D0] dark:border-zinc-800 opacity-70"
                      : "border-[#B47B2A]/35 dark:border-amber-500/30 bg-[#B47B2A]/[0.04] dark:bg-amber-950/10"
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="text-[13.5px] font-bold text-[#2A251D] dark:text-zinc-100">
                          {r.name}
                        </span>
                        <span className={`px-1.5 py-0.5 rounded text-[11px] font-bold ${meta.cls}`}>
                          {meta.label}
                        </span>
                      </div>
                      <p className="mt-0.5 text-[12.5px] text-[#6B5D47] dark:text-zinc-300">
                        {r.benefit}
                      </p>
                      {!!r.condition && (
                        <p className="mt-0.5 text-[11.5px] text-[#A89B80]">{r.condition}</p>
                      )}
                    </div>
                    <span className="shrink-0 text-[11px] text-[#A89B80] tabular-nums">{r.code}</span>
                  </div>

                  <div className="mt-2 flex flex-wrap gap-x-3 gap-y-0.5 text-[11.5px] text-[#A89B80]">
                    <span>발급 {String(r.issuedAt).slice(0, 10).replace(/-/g, ".")}</span>
                    {r.expiresAt && (
                      <span>
                        {r.status === "expired" ? "만료" : "사용 기한"}{" "}
                        {r.expiresAt.replace(/-/g, ".")}까지
                      </span>
                    )}
                    {r.status === "used" && r.usedAt && (
                      <span>
                        사용 {String(r.usedAt).slice(0, 10).replace(/-/g, ".")}
                        {r.discountWon ? ` · ${formatWon(r.discountWon)} 할인` : ""}
                      </span>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </CrmModal>
    </div>
  );
}

/* 회원 상세 헤더 — 메세지 전송 (앱 푸시 / SMS 선택 + 자주 쓰는 문구) */
function smsByteLen(s: string): number {
  // 한글 등 비ASCII 2byte, 그 외 1byte (SMS 90byte 기준 근사)
  let n = 0;
  for (const ch of s) n += ch.charCodeAt(0) > 0x7f ? 2 : 1;
  return n;
}
function MemberMessageButton({
  memberId,
  memberName,
  memberPhone,
  linked,
}: {
  memberId: number;
  memberName: string;
  memberPhone: string | null;
  linked: boolean;
}) {
  const { getIdToken } = useAuth();
  const [open, setOpen] = useState(false);
  const [channel, setChannel] = useState<"push" | "sms">(linked ? "push" : "sms");
  const [text, setText] = useState("");
  const [phrases, setPhrases] = useState<{ id: number; text: string }[]>([]);
  const [centerId, setCenterId] = useState<number | null>(null);
  const [sending, setSending] = useState(false);
  const [savingPhrase, setSavingPhrase] = useState(false);
  const [result, setResult] = useState<{ text: string; tone: "ok" | "warn" } | null>(null);
  // 결제 링크 삽입 (웹 결제 페이지 /shop/[slug])
  const [shopSlug, setShopSlug] = useState<string | null>(null);
  const [linkProducts, setLinkProducts] = useState<{ id: number; name: string }[]>([]);
  const [linkOpen, setLinkOpen] = useState(false);

  const smsLocked = centerId !== null && centerId !== 1;
  const smsAvailable = !smsLocked && !!memberPhone;
  // 예상 문자 요금 — 문자를 고르면 1건 단가를 한 번 불러온다
  const smsOn = open && channel === "sms" && smsAvailable;
  const { prepaid: smsPrepaid, unitFor: smsUnitFor, optoutNumber } = useSmsPricing(smsOn);
  // 광고 문자((광고) 표기)면 무료수신거부 번호가 자동으로 붙는다 — 붙은 내용 기준으로 요금을 센다
  const smsFinalText = applySmsOptout(text.trim(), optoutNumber);
  const optoutAuto = smsOn && willAppendSmsOptout(text.trim(), optoutNumber);

  const loadPhrases = useCallback(async () => {
    try {
      const token = await getIdToken();
      if (!token) return;
      const res = await fetch("/api/crm/message-phrases", {
        headers: { authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      if (res.ok) setPhrases((await res.json()).phrases ?? []);
    } catch {
      /* ignore */
    }
  }, [getIdToken]);

  useEffect(() => {
    if (!open) return;
    setResult(null);
    loadPhrases();
    (async () => {
      try {
        const token = await getIdToken();
        if (!token) return;
        const res = await fetch("/api/crm/bootstrap", {
          headers: { authorization: `Bearer ${token}` },
          cache: "no-store",
        });
        if (res.ok) {
          const d = await res.json();
          setCenterId(typeof d?.centerId === "number" ? d.centerId : null);
        }
      } catch {
        /* ignore */
      }
    })();
    // 결제 링크용 — 센터 판매 페이지 slug + 온라인 판매 상품
    (async () => {
      try {
        const token = await getIdToken();
        if (!token) return;
        const [linkRes, prodRes] = await Promise.all([
          fetch("/api/crm/shop-link", { headers: { authorization: `Bearer ${token}` }, cache: "no-store" }),
          fetch("/api/crm/products?sellable=1", { headers: { authorization: `Bearer ${token}` }, cache: "no-store" }),
        ]);
        if (linkRes.ok) setShopSlug((await linkRes.json())?.slug ?? null);
        if (prodRes.ok) {
          const list = ((await prodRes.json())?.products ?? []) as any[];
          setLinkProducts(
            list
              .filter((p) => p.online_sale_enabled && p.status === "active" && !p.trainer_member_id)
              .map((p) => ({ id: p.id, name: p.name }))
          );
        }
      } catch {
        /* ignore */
      }
    })();
  }, [open, getIdToken, loadPhrases]);

  const insertPayLink = (productId?: number) => {
    if (!shopSlug) return;
    const url = `https://moducm.com/shop/${shopSlug}${productId ? `?product=${productId}` : ""}`;
    setText((t) => (t.trim() ? `${t.trimEnd()}\n\n▶ 결제하기: ${url}` : `▶ 결제하기: ${url}`));
    setLinkOpen(false);
  };

  const savePhrase = async () => {
    const t = text.trim();
    if (!t || savingPhrase) return;
    setSavingPhrase(true);
    try {
      const token = await getIdToken();
      const res = await fetch("/api/crm/message-phrases", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ text: t }),
      });
      if (res.ok) await loadPhrases();
    } catch {
      /* ignore */
    } finally {
      setSavingPhrase(false);
    }
  };

  const deletePhrase = async (id: number) => {
    try {
      const token = await getIdToken();
      const res = await fetch(`/api/crm/message-phrases/${id}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${token}` },
      });
      if (res.ok) setPhrases((prev) => prev.filter((p) => p.id !== id));
    } catch {
      /* ignore */
    }
  };

  const send = async () => {
    const t = text.trim();
    if (!t || sending) return;
    setSending(true);
    setResult(null);
    try {
      const token = await getIdToken();
      if (channel === "push") {
        const res = await fetch(`/api/crm/members/${memberId}/notify`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ text: t }),
        });
        const d = await res.json();
        if (!res.ok) throw new Error(d?.error || "전송 실패");
        setResult({ text: d.message || "앱으로 전송했어요.", tone: d.linked ? "ok" : "warn" });
      } else {
        const res = await fetch("/api/crm/sms/send", {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ receivers: [memberPhone], msg: t, testmode: false }),
        });
        const d = await res.json();
        if (!res.ok) throw new Error(d?.error || "전송 실패");
        setResult({ text: `문자를 발송했어요. (${d.msg_type ?? "SMS"})`, tone: "ok" });
      }
      setText("");
    } catch (e) {
      setResult({ text: e instanceof Error ? e.message : "네트워크 오류", tone: "warn" });
    } finally {
      setSending(false);
    }
  };

  const bytes = smsByteLen(text);

  return (
    <div>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="inline-flex h-9 w-full items-center justify-center gap-1.5 px-3 rounded-lg border border-[#6B7B3A]/60 text-[#6B7B3A] dark:border-[#A8B87A]/60 dark:text-[#A8B87A] text-[12.5px] font-semibold bg-white dark:bg-zinc-900 hover:bg-[#6B7B3A]/8 transition-colors"
      >
        <svg className="w-3.5 h-3.5 shrink-0" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
          <rect x="3" y="5" width="18" height="14" rx="2" strokeLinecap="round" strokeLinejoin="round" />
          <path strokeLinecap="round" strokeLinejoin="round" d="M3.5 7l8.5 6 8.5-6" />
        </svg>
        메세지 전송
      </button>

      <CrmModal open={open} onClose={() => setOpen(false)} title={`메세지 전송 · ${memberName}`} size="lg">
        <div className="space-y-4">
          {/* 전송 방법 선택 */}
          <div>
            <div className="text-[12.5px] font-semibold text-[#3A342A] dark:text-zinc-300 mb-1.5">전송 방법</div>
            <div className="inline-flex rounded-lg border border-[#E8E0D0] dark:border-zinc-700 overflow-hidden">
              <button
                type="button"
                onClick={() => linked && setChannel("push")}
                disabled={!linked}
                className={`px-4 py-2 text-[13px] font-medium ${
                  channel === "push"
                    ? "bg-[#6B7B3A] text-white"
                    : "bg-[#FEFCF7] dark:bg-zinc-900 text-[#3A342A] dark:text-zinc-300"
                } disabled:opacity-40`}
                title={linked ? undefined : "앱 미연동 회원"}
              >
                앱 푸시알림
              </button>
              <button
                type="button"
                onClick={() => smsAvailable && setChannel("sms")}
                disabled={!smsAvailable}
                className={`px-4 py-2 text-[13px] font-medium border-l border-[#E8E0D0] dark:border-zinc-700 ${
                  channel === "sms"
                    ? "bg-[#6B7B3A] text-white"
                    : "bg-[#FEFCF7] dark:bg-zinc-900 text-[#3A342A] dark:text-zinc-300"
                } disabled:opacity-40`}
                title={smsLocked ? "문자 발송은 현재 스페셜바디(범어점) 전용" : !memberPhone ? "연락처 없음" : undefined}
              >
                문자(SMS)
              </button>
            </div>
            <div className="mt-1 text-[11.5px] text-[#8C8270] dark:text-zinc-500">
              {channel === "push"
                ? linked
                  ? "회원 앱으로 푸시알림 + 앱 알림함에 저장됩니다."
                  : "이 회원은 앱 미연동이라 푸시가 전송되지 않아요."
                : smsLocked
                ? "문자 발송은 현재 스페셜바디(범어점) 전용입니다."
                : !memberPhone
                ? "등록된 연락처가 없어 문자 발송이 불가해요."
                : `수신: ${formatPhone(memberPhone)}`}
            </div>
          </div>

          {/* 자주 쓰는 문구 */}
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <div className="text-[12.5px] font-semibold text-[#3A342A] dark:text-zinc-300">자주 쓰는 문구</div>
              <button
                type="button"
                onClick={savePhrase}
                disabled={!text.trim() || savingPhrase}
                className="text-[11.5px] px-2 py-1 rounded border border-[#E8E0D0] dark:border-zinc-700 text-[#6B5D47] dark:text-zinc-300 hover:bg-[#F5F0E5] dark:hover:bg-zinc-800 disabled:opacity-40"
              >
                {savingPhrase ? "저장 중…" : "+ 현재 문구 저장"}
              </button>
            </div>
            {phrases.length === 0 ? (
              <div className="text-[11.5px] text-[#A89B80]">저장된 문구가 없어요. 아래에 문구를 입력하고 &lsquo;현재 문구 저장&rsquo;을 눌러보세요.</div>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {phrases.map((p) => (
                  <span
                    key={p.id}
                    className="inline-flex items-center gap-1 pl-2.5 pr-1 py-1 rounded-full bg-[#F5F0E5] dark:bg-zinc-800 text-[12px] text-[#3A342A] dark:text-zinc-200"
                  >
                    <button
                      type="button"
                      onClick={() => setText(p.text)}
                      className="max-w-[220px] truncate hover:text-[#6B7B3A]"
                      title={p.text}
                    >
                      {p.text}
                    </button>
                    <button
                      type="button"
                      onClick={() => deletePhrase(p.id)}
                      className="w-4 h-4 rounded-full text-[#A89B80] hover:text-red-600 hover:bg-white/60 dark:hover:bg-zinc-700 flex items-center justify-center"
                      title="삭제"
                      aria-label="문구 삭제"
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>

          {/* 결제 링크 삽입 (웹 결제 페이지) */}
          {shopSlug && (
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <div className="text-[12.5px] font-semibold text-[#3A342A] dark:text-zinc-300">결제 링크</div>
                <button
                  type="button"
                  onClick={() => setLinkOpen((v) => !v)}
                  className="text-[11.5px] px-2 py-1 rounded border border-[#6B7B3A]/50 text-[#6B7B3A] dark:text-[#A8B87A] hover:bg-[#6B7B3A]/8"
                >
                  {linkOpen ? "닫기" : "+ 결제 링크 삽입"}
                </button>
              </div>
              {linkOpen && (
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() => insertPayLink()}
                    className="text-[12px] px-2.5 py-1 rounded-full bg-[#6B7B3A]/12 text-[#4F5B2A] dark:text-[#A8B87A] font-semibold hover:bg-[#6B7B3A]/20"
                  >
                    범용(상품 목록)
                  </button>
                  {linkProducts.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => insertPayLink(p.id)}
                      className="text-[12px] px-2.5 py-1 rounded-full bg-[#F5F0E5] dark:bg-zinc-800 text-[#3A342A] dark:text-zinc-200 hover:bg-[#EDE6D6] max-w-[220px] truncate"
                      title={p.name}
                    >
                      {p.name}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* 메세지 입력 */}
          <div>
            <textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              rows={5}
              placeholder="보낼 메세지를 입력하세요"
              className="w-full px-3 py-2.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 bg-[#FEFCF7] dark:bg-zinc-900 text-[14px] text-[#2A251D] dark:text-zinc-100 focus:outline-none focus:border-[#6B7B3A] resize-none"
            />
            {channel === "sms" && (
              <div className="mt-1 text-[11.5px] text-[#8C8270] dark:text-zinc-500 text-right">
                {bytes} byte · {bytes <= 90 ? "SMS" : "LMS(장문)"}
              </div>
            )}
          </div>

          {result && (
            <div
              className={`px-3 py-2 rounded-lg text-[13px] ${
                result.tone === "ok"
                  ? "bg-[#6B7B3A]/10 text-[#4d5a29] dark:text-[#A8B87A]"
                  : "bg-amber-50 dark:bg-amber-950/30 text-[#B47B2A] dark:text-amber-300"
              }`}
            >
              {result.text}
            </div>
          )}

          {optoutAuto && (
            <p className="text-[11.5px] font-semibold text-[#6B7B3A] dark:text-[#A8B87A]">
              (광고) 문자라 &lsquo;무료수신거부 {optoutNumber}&rsquo; 가 문자 맨 아래에 자동으로 붙어요.
            </p>
          )}
          {smsOn && text.trim() && (
            <SmsCostEstimate
              count={1}
              msgType={smsTypeFor(smsFinalText)}
              unitPrice={smsUnitFor(smsTypeFor(smsFinalText))}
              prepaid={smsPrepaid}
            />
          )}

          <div className="flex gap-2 pt-1">
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="flex-1 px-4 py-2.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 text-[13px] font-semibold text-[#3A342A] dark:text-zinc-300 hover:bg-[#F5F0E5] dark:hover:bg-zinc-800"
            >
              닫기
            </button>
            <button
              type="button"
              onClick={send}
              disabled={
                sending ||
                !text.trim() ||
                (channel === "push" && !linked) ||
                (channel === "sms" && !smsAvailable)
              }
              className="flex-1 px-4 py-2.5 rounded-lg bg-[#6B7B3A] text-white text-[13px] font-semibold hover:bg-[#5a6932] disabled:opacity-50"
            >
              {sending ? "전송 중…" : channel === "push" ? "앱으로 전송" : "문자 전송"}
            </button>
          </div>
        </div>
      </CrmModal>
    </div>
  );
}

/* 회원 상세 헤더 — 앱 연동 해지 버튼 (연동된 회원에게만 노출) */
function UnlinkAppButton({
  memberId,
  canEdit,
  onDone,
}: {
  memberId: number;
  canEdit: boolean;
  onDone: () => void;
}) {
  const { getIdToken } = useAuth();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; tone: "ok" | "warn" } | null>(null);

  const run = async () => {
    if (busy) return;
    if (
      !window.confirm(
        "이 회원의 앱 연동을 해제할까요?\n회원 데이터·이력은 그대로 유지되고, 앱 계정 연결과 앱 푸시만 끊깁니다."
      )
    )
      return;
    setBusy(true);
    setMsg(null);
    try {
      const token = await getIdToken();
      const res = await fetch(`/api/crm/members/${memberId}/unlink`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "연동 해제 실패");
      setMsg({ text: "앱 연동을 해제했어요.", tone: "ok" });
      onDone();
    } catch (e) {
      setMsg({ text: e instanceof Error ? e.message : "네트워크 오류", tone: "warn" });
    } finally {
      setBusy(false);
      setTimeout(() => setMsg(null), 4000);
    }
  };

  if (!canEdit) return null;

  return (
    <div className="relative w-full">
      <button
        type="button"
        onClick={run}
        disabled={busy}
        className="inline-flex h-9 w-full items-center justify-center gap-1.5 px-3 rounded-lg border border-red-200 dark:border-red-900 text-red-700 dark:text-red-300 text-[12.5px] font-semibold bg-white dark:bg-zinc-900 hover:bg-red-50 dark:hover:bg-red-950/30 transition-colors disabled:opacity-60"
      >
        <svg className="w-3.5 h-3.5 shrink-0" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" d="M13.5 10.5L21 3m-5 0h5v5M10.5 13.5L3 21m5 0H3v-5" />
        </svg>
        {busy ? "해제 중…" : "앱 연동 해지"}
      </button>
      {msg && (
        <span
          className={`absolute left-0 top-full mt-1 whitespace-nowrap text-[12px] font-medium ${
            msg.tone === "ok" ? "text-[#6B7B3A] dark:text-[#A8B87A]" : "text-[#B47B2A]"
          }`}
        >
          {msg.text}
        </span>
      )}
    </div>
  );
}

function SummaryMetric({
  label,
  value,
  hint,
  tone = "default",
}: {
  label: string;
  value: string;
  hint: string;
  tone?: "default" | "good" | "warn" | "money";
}) {
  const toneClass =
    tone === "good"
      ? "text-emerald-700 dark:text-emerald-300"
      : tone === "warn"
      ? "text-red-700 dark:text-red-300"
      : tone === "money"
      ? "text-[#6B7B3A] dark:text-[#A8B87A]"
      : "text-[#2A251D] dark:text-zinc-100";

  return (
    <div className="rounded-xl border border-[#E8E0D0]/70 dark:border-zinc-800 bg-[#FEFCF7] dark:bg-zinc-950/40 px-3 py-2.5 min-w-0">
      <div className="text-[11px] font-semibold text-[#8C8270] dark:text-zinc-500">{label}</div>
      <div className={`mt-1 text-[15px] md:text-[16px] font-bold truncate ${toneClass}`}>
        {value}
      </div>
      <div className="mt-0.5 text-[11px] text-[#A89B80] dark:text-zinc-500 truncate">{hint}</div>
    </div>
  );
}

function DetailSection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="rounded-xl border border-[#E8E0D0]/70 dark:border-zinc-800 bg-[#FEFCF7] dark:bg-zinc-900 px-3.5 py-3">
      <h2 className="mb-2.5 text-[13px] font-bold text-[#3A342A] dark:text-zinc-200">{title}</h2>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">{children}</div>
    </section>
  );
}

function isMemberActive(member: Member): boolean {
  if (member.status === "inactive") return false;
  if (!member.final_expire_at) return Boolean(member.current_membership || member.current_pass);
  return member.final_expire_at >= todayDate();
}

function expireTone(date: string | null): "default" | "good" | "warn" {
  if (!date) return "default";
  const days = daysFromToday(date);
  if (days === null) return "default";
  if (days < 0 || days <= 7) return "warn";
  return "good";
}

function expireHint(date: string | null): string {
  if (!date) return "만료일 없음";
  if (date.slice(0, 10) === "9999-12-31") return "무기한";
  const days = daysFromToday(date);
  if (days === null) return "날짜 확인 필요";
  if (days < 0) return `${Math.abs(days)}일 지남`;
  if (days === 0) return "오늘 만료";
  return `${days}일 남음`;
}

// 무기한(9999-12-31) 만료일은 "무기한" 으로 표시
function fmtExp(date: string | null | undefined): string {
  if (!date) return "—";
  return date.slice(0, 10) === "9999-12-31" ? "무기한" : date;
}

// ISO 시각 → "2026.08.07 16:36" (KST). 서버는 UTC 이므로 +9h.
function fmtPaidAt(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);
  const kst = new Date(d.getTime() + 9 * 3600 * 1000);
  const y = kst.getUTCFullYear();
  const mo = String(kst.getUTCMonth() + 1).padStart(2, "0");
  const da = String(kst.getUTCDate()).padStart(2, "0");
  const hh = String(kst.getUTCHours()).padStart(2, "0");
  const mi = String(kst.getUTCMinutes()).padStart(2, "0");
  return `${y}.${mo}.${da} ${hh}:${mi}`;
}

// 락커 비밀번호 자동 생성 — 4자리 숫자(앞자리 0 허용).
function genLockerPassword(): string {
  return String(Math.floor(Math.random() * 10000)).padStart(4, "0");
}

// 수강권명 끝의 중복 횟수 표기 "(N회)" 제거 (잔여 X/Y회 로 이미 표시돼 불필요).
// 예: "점장 10회(10회)" → "점장 10회"
function stripPassCountSuffix(name: string | null | undefined): string {
  return (name ?? "").replace(/\s*\(\d+\s*회\)\s*$/, "").trim();
}

// 결제 상태 한글 라벨. paid/completed 는 정상 완료라 별도 표시하지 않음.
const PAYMENT_STATUS_KO: Record<string, string> = {
  partial: "부분 결제",
  unpaid: "미결제",
  pending: "대기",
  cancelled: "취소",
  canceled: "취소",
  refunded: "환불",
};

// "시작일 ~ 만료일" 표기. 만료일이 무기한이면 "시작일 ~ 무기한"
function fmtPeriod(start: string | null | undefined, end: string | null | undefined): string {
  const s = start ?? "—";
  return `${s} ~ ${fmtExp(end)}`;
}

function attendanceHint(date: string | null): string {
  if (!date) return "출석 기록 없음";
  const days = daysFromToday(date);
  if (days === null) return "날짜 확인 필요";
  if (days === 0) return "오늘 출석";
  if (days < 0) return `${Math.abs(days)}일 전`;
  return "미래 날짜";
}

/** 생년월일 힌트 — 만 나이 + 올해 생일까지 남은 일수 */
function birthHint(birth: string | null): string {
  if (!birth) return "생년월일 미등록";
  const b = String(birth).slice(0, 10);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(b);
  if (!m) return "날짜 확인 필요";
  const [, y, mo, d] = m;
  const today = todayDate();
  const [ty, tm, td] = today.split("-").map(Number);
  let age = ty - Number(y);
  if (tm < Number(mo) || (tm === Number(mo) && td < Number(d))) age -= 1;
  // 올해(지났으면 내년) 생일까지 남은 일수
  const thisYear = `${ty}-${mo}-${d}`;
  const target = thisYear >= today ? thisYear : `${ty + 1}-${mo}-${d}`;
  const left = daysFromToday(target);
  const bday = left === 0 ? "오늘 생일 🎂" : left !== null && left <= 30 ? `생일 D-${left}` : "";
  return [`만 ${age}세`, bday].filter(Boolean).join(" · ");
}

function daysFromToday(date: string): number | null {
  const target = Date.parse(`${date.slice(0, 10)}T00:00:00+09:00`);
  const today = Date.parse(`${todayDate()}T00:00:00+09:00`);
  if (!Number.isFinite(target) || !Number.isFinite(today)) return null;
  return Math.round((target - today) / 86400000);
}

function todayDate(): string {
  const now = new Date();
  const kst = new Date(now.getTime() + 9 * 3600 * 1000);
  return `${kst.getUTCFullYear()}-${String(kst.getUTCMonth() + 1).padStart(2, "0")}-${String(kst.getUTCDate()).padStart(2, "0")}`;
}

/* ─── 얼굴 사진 업로드 ────────────────────────────── */

/**
 * 회원 얼굴 사진.
 * • 파일 선택 → 클라이언트 압축 (300x300, JPEG q=0.75) → base64 data URL 로 PATCH
 * • 회원 상세 헤더의 아바타로 표시
 */
function FacePhotoUpload({
  memberId,
  current,
  canEdit,
  onSaved,
}: {
  memberId: number;
  current: string | null;
  canEdit: boolean;
  onSaved: () => void;
}) {
  const { getIdToken } = useAuth();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [zoomOpen, setZoomOpen] = useState(false);
  const [camOpen, setCamOpen] = useState(false);
  const [camStream, setCamStream] = useState<MediaStream | null>(null);
  const [camErr, setCamErr] = useState<{ kind: CamErrKind; msg: string } | null>(null);

  // 카메라 요청은 반드시 버튼 클릭(사용자 제스처) 안에서 즉시 호출해야
  // 크롬이 권한 팝업을 띄운다. 모달을 먼저 열고 요청하면 팝업이 안 뜬다.
  const openCamera = async () => {
    setError("");
    const r = await requestFaceCamera();
    if (r.stream) {
      setCamStream(r.stream);
      setCamErr(null);
    } else {
      setCamStream(null);
      setCamErr({ kind: r.errKind || "other", msg: r.errMsg || "카메라를 열 수 없어요" });
    }
    setCamOpen(true);
  };
  const closeCamera = () => {
    setCamOpen(false);
    setCamStream(null);
    setCamErr(null);
  };

  const onFile = async (file: File) => {
    setError("");
    if (!file.type.startsWith("image/")) {
      setError("이미지 파일만 업로드할 수 있어요");
      return;
    }
    setBusy(true);
    try {
      // 표시용 사진은 예전과 동일한 정도(420x420, q=0.85 ≈ 40KB) + 목록 썸네일(144x144).
      const [compressed, thumb] = await Promise.all([
        compressToDataUrl(file, 800, 0.82),  // C등급: 800x800 q82 (~150KB) — 얼굴 인식률 우선
        compressToDataUrl(file, 120, 0.6),
      ]);
      // 얼굴 인식용 디스크립터는 "원본 고해상도"에서 계산 → 정확도↑ (표시 화질과 분리).
      // 실패(모델 로드/얼굴 미검출)해도 사진은 저장하고, 매칭은 얼굴출석에서 사진으로 폴백 처리됨.
      let descriptor: number[] | null = null;
      try {
        const objUrl = URL.createObjectURL(file);
        try {
          descriptor = await computeFaceDescriptor(objUrl);
        } finally {
          URL.revokeObjectURL(objUrl);
        }
      } catch {
        descriptor = null;
      }
      const token = await getIdToken();
      const res = await fetch(`/api/crm/members/${memberId}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          face_image_data: compressed,
          face_image_thumb: thumb,
          face_descriptor: descriptor,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "업로드 실패");
      if (!descriptor) {
        setError("사진은 저장했지만 얼굴을 자동 인식하지 못했어요. 정면·밝은 곳에서 다시 촬영하면 인식률이 올라가요.");
      }
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!window.confirm("얼굴 사진을 삭제할까요?")) return;
    setBusy(true);
    setError("");
    try {
      const token = await getIdToken();
      const res = await fetch(`/api/crm/members/${memberId}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ face_image_data: null, face_image_thumb: null, face_descriptor: null }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "삭제 실패");
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col items-center gap-1.5 shrink-0 min-w-[7rem]">
      {current ? (
        <button
          type="button"
          onClick={() => setZoomOpen(true)}
          aria-label="사진 확대 보기"
          className="relative w-full aspect-square rounded-lg overflow-hidden border-2 border-[#E8E0D0] dark:border-zinc-700 bg-[#F5F0E5] dark:bg-zinc-800 flex items-center justify-center cursor-zoom-in hover:border-[#6B7B3A]/60 transition-colors"
        >
          {/* absolute → 이미지 실제 크기가 박스 폭 계산에 영향 못 주게. 박스는 w-full(버튼행 폭)로만 결정 */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={current} alt="얼굴" className="absolute inset-0 w-full h-full object-cover" />
          {busy && (
            <div className="absolute inset-0 flex items-center justify-center bg-black/40 text-white text-[10px]">
              처리중…
            </div>
          )}
        </button>
      ) : (
        <div className="relative w-full aspect-square rounded-lg overflow-hidden border-2 border-[#E8E0D0] dark:border-zinc-700 bg-[#F5F0E5] dark:bg-zinc-800 flex items-center justify-center">
          <span className="text-[10px] text-[#A89B80]">사진 없음</span>
          {busy && (
            <div className="absolute inset-0 flex items-center justify-center bg-black/40 text-white text-[10px]">
              처리중…
            </div>
          )}
        </div>
      )}
      {zoomOpen && current && (
        <FaceZoomModal src={current} onClose={() => setZoomOpen(false)} />
      )}
      {canEdit && (
        <div className="flex flex-col items-center gap-1 w-full">
          <input
            ref={inputRef}
            type="file"
            accept="image/*"
            capture="user"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) onFile(f);
              e.target.value = "";
            }}
          />
          {/* 기본 버튼들이 사진 박스 폭을 결정 → 사진 유무와 무관하게 동일 크기 유지.
              변경·촬영·삭제를 같은 높이 한 줄로 묶어 정돈된 느낌을 유지한다. */}
          <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => inputRef.current?.click()}
            disabled={busy}
            className={`inline-flex h-[26px] items-center gap-1 px-2.5 rounded-full text-[11px] font-semibold shadow-sm border transition-colors disabled:opacity-50 ${
              current
                ? "border-[#E8E0D0] dark:border-zinc-700 text-[#6B5D47] dark:text-zinc-300 bg-white dark:bg-zinc-900 hover:bg-[#F5F0E5] dark:hover:bg-zinc-800"
                : "border-[#6B7B3A] bg-[#6B7B3A] text-white hover:bg-[#5a6932]"
            }`}
          >
            <svg
              className="w-3 h-3"
              fill="none"
              stroke="currentColor"
              strokeWidth={2}
              viewBox="0 0 24 24"
            >
              <path strokeLinecap="round" strokeLinejoin="round" d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-3l-2-2H10L8 7H5a2 2 0 00-2 2z" />
              <circle cx="12" cy="13" r="3" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            {current ? "사진 변경" : "얼굴 등록"}
          </button>
          <button
            type="button"
            onClick={openCamera}
            disabled={busy}
            title="카메라로 촬영"
            className="inline-flex h-[26px] items-center gap-1 px-2.5 rounded-full text-[11px] font-semibold shadow-sm border border-[#E8E0D0] dark:border-zinc-700 text-[#6B5D47] dark:text-zinc-300 bg-white dark:bg-zinc-900 hover:bg-[#F5F0E5] dark:hover:bg-zinc-800 transition-colors disabled:opacity-50"
          >
            <svg
              className="w-3 h-3"
              fill="none"
              stroke="currentColor"
              strokeWidth={2}
              viewBox="0 0 24 24"
            >
              <rect x="3" y="7" width="18" height="13" rx="2" strokeLinecap="round" strokeLinejoin="round" />
              <path strokeLinecap="round" strokeLinejoin="round" d="M8 7l1.2-2h5.6L16 7" />
              <circle cx="12" cy="13.5" r="3.2" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            촬영
          </button>
          {current && (
            <button
              type="button"
              onClick={remove}
              disabled={busy}
              title="사진 삭제"
              aria-label="사진 삭제"
              className="inline-flex items-center justify-center w-[26px] h-[26px] rounded-full border border-red-200 dark:border-red-900 text-red-600 dark:text-red-300 bg-white dark:bg-zinc-900 hover:bg-red-50 dark:hover:bg-red-950/30 transition-colors disabled:opacity-50 shrink-0"
            >
              <svg className="w-3 h-3" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" d="M4 7h16M9 7V5h6v2m-8 0l1 12h8l1-12" />
              </svg>
            </button>
          )}
          </div>
        </div>
      )}
      {camOpen && (
        <FaceCameraModal
          initialStream={camStream}
          initialErr={camErr}
          onClose={closeCamera}
          onCapture={(file) => { closeCamera(); onFile(file); }}
        />
      )}
      {error && (
        <div className="text-[10px] text-red-600 max-w-[90px] text-center">{error}</div>
      )}
    </div>
  );
}

type CamErrKind = "blocked" | "insecure" | "notfound" | "busy" | "other";

/**
 * 카메라 스트림 요청. 반드시 사용자 클릭(제스처) 안에서 호출해야 권한 팝업이 뜬다.
 * 성공 시 { stream }, 실패 시 { errKind, errMsg } 반환.
 */
async function requestFaceCamera(): Promise<{ stream?: MediaStream; errKind?: CamErrKind; errMsg?: string }> {
  if (typeof window !== "undefined" && window.isSecureContext === false) {
    return { errKind: "insecure", errMsg: "보안 연결(HTTPS/localhost)에서만 카메라를 쓸 수 있어요" };
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    return { errKind: "insecure", errMsg: "이 주소에서는 카메라를 쓸 수 없어요 (HTTPS 필요)" };
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 1280 } },
      audio: false,
    });
    return { stream };
  } catch (e) {
    const name = e instanceof DOMException ? e.name : "";
    if (name === "NotAllowedError" || name === "SecurityError") {
      return { errKind: "blocked", errMsg: "카메라 권한이 차단되어 있어요" };
    }
    if (name === "NotFoundError" || name === "OverconstrainedError") {
      return { errKind: "notfound", errMsg: "연결된 카메라를 찾을 수 없어요" };
    }
    if (name === "NotReadableError" || name === "TrackStartError" || name === "AbortError") {
      return { errKind: "busy", errMsg: "다른 앱/탭이 카메라를 사용 중이에요" };
    }
    return { errKind: "other", errMsg: "카메라를 열 수 없어요" };
  }
}

/**
 * 웹캠으로 회원 얼굴을 실시간 촬영하는 모달.
 * • 초기 스트림(initialStream)은 부모의 버튼 클릭 시점에 이미 요청됨(권한 팝업 목적)
 * • 스트림을 미리보기 (셀피처럼 좌우반전 표시)
 * • "촬영" → 캔버스로 캡처 → 좌우반전 없는 자연스러운 JPEG File 로 반환
 * • 반환된 File 은 얼굴 등록과 동일한 압축/저장 경로(onFile)를 탄다.
 */
function FaceCameraModal({
  initialStream,
  initialErr,
  onClose,
  onCapture,
}: {
  initialStream: MediaStream | null;
  initialErr: { kind: CamErrKind; msg: string } | null;
  onClose: () => void;
  onCapture: (file: File) => void;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const aliveRef = useRef(true);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState(initialErr?.msg ?? "");
  const [errKind, setErrKind] = useState<"" | CamErrKind>(initialErr?.kind ?? "");

  const stopStream = useCallback(() => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  }, []);

  const attachToVideo = useCallback((stream: MediaStream) => {
    streamRef.current = stream;
    const v = videoRef.current;
    if (!v) return;
    v.srcObject = stream;
    // autoPlay 로도 붙지만, 명시적 play + 성공/실패 모두 ready 처리로 확실히 미리보기 표시
    v.play().then(() => setReady(true)).catch(() => setReady(true));
  }, []);

  // 재획득 (재시도 버튼 클릭 등 사용자 제스처 or 권한 이미 허용된 상태에서 호출)
  const acquire = useCallback(async () => {
    setError("");
    setErrKind("");
    setReady(false);
    stopStream();
    const r = await requestFaceCamera();
    if (!aliveRef.current) {
      r.stream?.getTracks().forEach((t) => t.stop());
      return;
    }
    if (r.stream) {
      attachToVideo(r.stream);
    } else {
      setErrKind(r.errKind || "other");
      setError(r.errMsg || "카메라를 열 수 없어요");
    }
  }, [stopStream, attachToVideo]);

  useEffect(() => {
    aliveRef.current = true;
    // 초기 스트림이 살아있으면 그대로 사용. StrictMode 재마운트 등으로 죽었거나 없고
    // 에러도 아니면(=권한은 이미 허용됨) 조용히 재획득한다.
    const live = !!initialStream && initialStream.getVideoTracks().some((t) => t.readyState === "live");
    if (live && initialStream) {
      attachToVideo(initialStream);
    } else if (!initialErr) {
      acquire();
    }
    const onKey = (ev: KeyboardEvent) => { if (ev.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      aliveRef.current = false;
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prevOverflow;
      stopStream();
    };
    // 마운트 시 1회 — initialStream/initialErr 는 이 모달 인스턴스 동안 고정
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const capture = () => {
    const video = videoRef.current;
    if (!video || !video.videoWidth) return;
    // 중앙 정사각형 crop → 얼굴이 중앙에 크게 담기도록
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    const side = Math.min(vw, vh);
    const sx = (vw - side) / 2;
    const sy = (vh - side) / 2;
    const canvas = document.createElement("canvas");
    canvas.width = side;
    canvas.height = side;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.drawImage(video, sx, sy, side, side, 0, 0, side, side);
    canvas.toBlob(
      (blob) => {
        if (!blob) return;
        const file = new File([blob], `face-${Date.now()}.jpg`, { type: "image/jpeg" });
        onCapture(file);
      },
      "image/jpeg",
      0.92,
    );
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/80" onClick={onClose} />
      <div className="relative w-full max-w-sm rounded-2xl bg-[#FEFCF7] dark:bg-zinc-900 border border-[#E8E0D0] dark:border-zinc-700 shadow-2xl overflow-hidden">
        <div className="px-4 py-3 border-b border-[#E8E0D0] dark:border-zinc-800 text-[14px] font-semibold text-[#2A251D] dark:text-zinc-100">
          얼굴 촬영
        </div>
        <div className="p-4">
          <div className="relative aspect-square w-full rounded-xl overflow-hidden bg-black flex items-center justify-center">
            {/* 셀피처럼 좌우반전 미리보기 */}
            <video
              ref={videoRef}
              autoPlay
              playsInline
              muted
              onLoadedMetadata={() => setReady(true)}
              className="w-full h-full object-cover"
              style={{ transform: "scaleX(-1)" }}
            />
            {!ready && !error && (
              <div className="absolute inset-0 flex items-center justify-center text-white text-[12px]">
                카메라 준비중…
              </div>
            )}
            {/* 얼굴 가이드 원 */}
            {ready && (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                <div className="w-[62%] h-[78%] rounded-full border-2 border-white/60" />
              </div>
            )}
          </div>
          {error && (
            <div className="mt-3 space-y-1.5">
              <div className="text-[12.5px] font-semibold text-red-600 text-center">{error}</div>
              {errKind === "blocked" && (
                <p className="text-[11.5px] text-[#6B5D47] dark:text-zinc-400 leading-relaxed text-center">
                  주소창 왼쪽의 <span className="font-semibold">🔒 / 카메라 아이콘</span> → <span className="font-semibold">카메라 허용</span> → 페이지 새로고침 후 다시 시도해 주세요.
                </p>
              )}
              {errKind === "insecure" && (
                <p className="text-[11.5px] text-[#6B5D47] dark:text-zinc-400 leading-relaxed text-center">
                  브라우저 보안 정책상 카메라는 <span className="font-semibold">https 주소</span>에서만 열려요. 아래 <span className="font-semibold">사진으로 등록</span>을 이용하시면 휴대폰에서는 카메라가 바로 열립니다.
                </p>
              )}
              {errKind === "notfound" && (
                <p className="text-[11.5px] text-[#6B5D47] dark:text-zinc-400 leading-relaxed text-center">
                  다른 앱이 카메라를 쓰고 있지 않은지 확인하고 다시 시도해 주세요.
                </p>
              )}
              {errKind === "busy" && (
                <p className="text-[11.5px] text-[#6B5D47] dark:text-zinc-400 leading-relaxed text-center">
                  줌·팀즈·다른 브라우저 탭 등 카메라를 쓰는 앱/탭을 모두 닫고 다시 시도해 주세요.
                </p>
              )}
            </div>
          )}
        </div>

        {/* 카메라가 막혀도 항상 쓸 수 있는 파일/기기카메라 대체 경로 */}
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          capture="user"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (f) onCapture(f);
          }}
        />

        <div className="px-4 pb-4 flex items-center gap-2">
          <button
            type="button"
            onClick={onClose}
            className="flex-1 px-3 py-2 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 text-[13px] font-semibold text-[#6B5D47] dark:text-zinc-300 hover:bg-[#F5F0E5] dark:hover:bg-zinc-800"
          >
            취소
          </button>
          {error ? (
            <>
              <button
                type="button"
                onClick={() => fileRef.current?.click()}
                className="flex-1 px-3 py-2 rounded-lg border border-[#6B7B3A] text-[#6B7B3A] dark:text-[#A8B87A] text-[13px] font-semibold hover:bg-[#6B7B3A]/5"
              >
                사진으로 등록
              </button>
              <button
                type="button"
                onClick={acquire}
                className="flex-1 px-3 py-2 rounded-lg bg-[#6B7B3A] text-white text-[13px] font-semibold hover:bg-[#5a6932]"
              >
                다시 시도
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={capture}
              disabled={!ready}
              className="flex-1 px-3 py-2 rounded-lg bg-[#6B7B3A] text-white text-[13px] font-semibold hover:bg-[#5a6932] disabled:opacity-40"
            >
              촬영
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * 얼굴 사진 확대 보기 모달. 백드롭 or ESC or 사진 클릭 → 닫힘.
 */
function FaceZoomModal({ src, onClose }: { src: string; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
    };
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div className="absolute inset-0 bg-black/80" />
      <div className="relative max-w-[92vw] max-h-[92vh] flex flex-col items-center gap-3">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={src}
          alt="얼굴 사진 확대"
          className="max-w-full max-h-[85vh] rounded-lg shadow-2xl object-contain bg-black/20"
          onClick={(e) => e.stopPropagation()}
        />
        <button
          type="button"
          onClick={onClose}
          className="px-4 py-2 rounded-lg bg-white/90 text-[#2A251D] text-[13px] font-semibold hover:bg-white shadow-lg"
        >
          닫기
        </button>
      </div>
    </div>
  );
}

/**
 * 이미지 파일 → 정사각형 캔버스에 축소 → JPEG base64 반환.
 * C등급 800x800 q82 → 약 150KB. face-api.js 인식 우수.
 * center-crop 으로 얼굴이 중앙에 크게 담기도록.
 */
async function compressToDataUrl(file: File, size: number, quality: number): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = reject;
      el.src = url;
    });
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas 컨텍스트 생성 실패");
    // 부드러운 다운스케일링 → 픽셀 지글거림 최소화
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    // center-crop: 원본에서 정사각형 영역을 잘라 캔버스에 채움
    const srcSide = Math.min(img.width, img.height);
    const sx = (img.width - srcSide) / 2;
    const sy = (img.height - srcSide) / 2;
    ctx.drawImage(img, sx, sy, srcSide, srcSide, 0, 0, size, size);
    return canvas.toDataURL("image/jpeg", quality);
  } finally {
    URL.revokeObjectURL(url);
  }
}

/* ─── 회원 예약내역 (달력 + 리스트 + 통계) ────────────────────────────── */

interface ReservationRow {
  id: number;
  pass_id: number | null;
  trainer_member_id: number;
  trainer_name: string | null;
  starts_at: string;
  ends_at: string;
  status: string;
  consumed: boolean;
  attended_at: string | null;
  cancelled_at: string | null;
  cancelled_reason: string | null;
  pass: { lesson_kind: string; session_minutes: number; issued_at?: string | null } | null;
}

const STATUS_LABEL_R: Record<string, string> = {
  booked: "예약",
  attended: "정상 출석",
  cancelled: "예약 취소",
  noshow: "노쇼",
};
/** 요일 라벨 (0=일) */
const DOW_KO = ["일", "월", "화", "수", "목", "금", "토"];

const STATUS_STYLE_R: Record<string, string> = {
  booked: "bg-[#FEE500] text-[#3C1E1E] dark:bg-[#FEE500] dark:text-[#3C1E1E]",
  attended: "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300",
  cancelled: "bg-[#F5F0E5] text-[#8C8270] dark:bg-zinc-800 dark:text-zinc-400",
  noshow: "bg-red-100 text-red-700 dark:bg-red-950/40 dark:text-red-300",
};

function MemberReservationsSection({ memberId }: { memberId: number }) {
  const { getIdToken } = useAuth();
  const [rows, setRows] = useState<ReservationRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [monthYm, setMonthYm] = useState(() => {
    const d = new Date();
    const k = new Date(d.getTime() + 9 * 3600 * 1000);
    return `${k.getUTCFullYear()}-${String(k.getUTCMonth() + 1).padStart(2, "0")}`;
  });
  const [selectedPassId, setSelectedPassId] = useState<number | null>(null);
  // 예약중(booked) 건 선택 → 일괄 취소
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [cancelling, setCancelling] = useState(false);

  const load = useCallback(async () => {
    try {
      const token = await getIdToken();
      if (!token) throw new Error("로그인 정보를 확인할 수 없습니다");
      const res = await fetch(`/api/crm/members/${memberId}/reservations`, {
        headers: { authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "조회 실패");
      setRows(data.reservations ?? []);
    } catch (e) {
      setError(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setLoading(false);
    }
  }, [memberId, getIdToken]);

  useEffect(() => {
    load();
  }, [load]);

  const toggleSel = (id: number) =>
    setSelected((prev) => {
      const n = new Set(prev);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const cancelSelected = async () => {
    if (selected.size === 0 || cancelling) return;
    if (!window.confirm(`선택한 예약 ${selected.size}건을 취소할까요?`)) return;
    setCancelling(true);
    setError("");
    try {
      const token = await getIdToken();
      for (const id of Array.from(selected)) {
        const res = await fetch(`/api/crm/reservations/${id}`, {
          method: "PATCH",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ status: "cancelled", reason: "회원 상세에서 취소" }),
        });
        if (!res.ok) {
          const d = await res.json().catch(() => ({}));
          throw new Error(d?.error || "취소 실패");
        }
      }
      setSelected(new Set());
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "취소 중 오류");
    } finally {
      setCancelling(false);
    }
  };

  // KST 기준 상태별 집계 + 월별 예약 카운트
  const kstDate = (iso: string) => {
    const d = new Date(iso);
    const k = new Date(d.getTime() + 9 * 3600 * 1000);
    return `${k.getUTCFullYear()}-${String(k.getUTCMonth() + 1).padStart(2, "0")}-${String(k.getUTCDate()).padStart(2, "0")}`;
  };

  // 수강권 필터용 unique pass 목록 (발급일 최신순)
  const passOptions = (() => {
    const map = new Map<number, { id: number; lesson_kind: string; issued_at: string | null }>();
    for (const r of rows) {
      if (!r.pass_id || !r.pass) continue;
      if (!map.has(r.pass_id)) {
        map.set(r.pass_id, {
          id: r.pass_id,
          lesson_kind: r.pass.lesson_kind,
          issued_at: r.pass.issued_at ?? null,
        });
      }
    }
    return Array.from(map.values()).sort((a, b) => (b.issued_at ?? "").localeCompare(a.issued_at ?? ""));
  })();

  // 필터 적용된 rows (선택된 pass 없으면 전체)
  const filteredRows = selectedPassId == null ? rows : rows.filter((r) => r.pass_id === selectedPassId);
  const attended = filteredRows.filter((r) => r.status === "attended").length;
  const cancelled = filteredRows.filter((r) => r.status === "cancelled").length;
  const noshow = filteredRows.filter((r) => r.status === "noshow").length;
  const booked = filteredRows.filter((r) => r.status === "booked").length;
  const monthCount = filteredRows.filter((r) => kstDate(r.starts_at).slice(0, 7) === monthYm).length;

  const shiftMonth = (delta: number) => {
    const [y, m] = monthYm.split("-").map(Number);
    const d = new Date(Date.UTC(y, m - 1 + delta, 1));
    setMonthYm(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`);
  };

  // 이번달 기준 전 달 ymStr 계산
  const prevYm = (() => {
    const [y, m] = monthYm.split("-").map(Number);
    const d = new Date(Date.UTC(y, m - 2, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
  })();

  if (loading) return <div className="py-8 text-center text-[13px] text-[#8C8270]">불러오는 중…</div>;
  if (error)
    return (
      <div className="px-3 py-2 rounded-lg bg-red-50 dark:bg-red-950/40 text-[13px] text-red-700 dark:text-red-300">
        {error}
      </div>
    );

  const today = (() => {
    const now = new Date();
    const k = new Date(now.getTime() + 9 * 3600 * 1000);
    return `${k.getUTCFullYear()}-${String(k.getUTCMonth() + 1).padStart(2, "0")}-${String(k.getUTCDate()).padStart(2, "0")}`;
  })();

  return (
    <div className="space-y-4">
      {/* 통계 카드 */}
      <div className="grid grid-cols-2 md:grid-cols-5 gap-2">
        <StatMini label="총 예약" value={filteredRows.length} tone="olive" />
        <StatMini label="정상 출석" value={attended} tone="emerald" />
        <StatMini label="예약 취소" value={cancelled} tone="gray" />
        <StatMini label="노쇼" value={noshow} tone="red" />
        <StatMini label={`${monthYm.slice(5)}월 예약`} value={monthCount} tone="amber" />
      </div>

      {/* 예약 대기 표시 (booked) */}
      {booked > 0 && (
        <div className="text-[12px] text-[#6B5D47] dark:text-zinc-400">
          예약 대기(booked) {booked}건은 아직 진행 전
        </div>
      )}

      {/* 달력: 전 달 + 이번달 좌우 */}
      <div className="flex items-center justify-between">
        <button
          type="button"
          onClick={() => shiftMonth(-1)}
          className="px-2 py-1 text-[12.5px] text-[#6B5D47] dark:text-zinc-400 hover:text-[#3A342A]"
        >
          ‹ 이전
        </button>
        <div className="text-[11.5px] text-[#8C8270]">
          <LegendDot color="bg-[#6B7B3A]" label="예약" />
          <span className="mx-2" />
          <LegendDot color="bg-emerald-500" label="정상 출석" />
          <span className="mx-2" />
          <LegendDot color="bg-red-500" label="노쇼" />
          <span className="mx-2" />
          <LegendDot color="bg-[#A89B80]" label="예약 취소" />
        </div>
        <button
          type="button"
          onClick={() => shiftMonth(1)}
          className="px-2 py-1 text-[12.5px] text-[#6B5D47] dark:text-zinc-400 hover:text-[#3A342A]"
        >
          다음 ›
        </button>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <MiniMonthCalendar ymStr={prevYm} rows={filteredRows} kstDate={kstDate} today={today} muted />
        <MiniMonthCalendar ymStr={monthYm} rows={filteredRows} kstDate={kstDate} today={today} />
      </div>

      {/* 리스트 (전체 최근 500건) */}
      <div>
        <div className="mb-2 flex items-center gap-2 flex-wrap">
          {passOptions.length > 0 && (
            <select
              value={selectedPassId ?? ""}
              onChange={(e) => setSelectedPassId(e.target.value ? Number(e.target.value) : null)}
              className="px-2 py-1 text-[12px] rounded border border-[#E8E0D0] dark:border-zinc-700 bg-white dark:bg-zinc-900 text-[#2A251D] dark:text-zinc-100"
            >
              <option value="">전체</option>
              {passOptions.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.lesson_kind}
                  {p.issued_at ? ` (${p.issued_at})` : ""}
                </option>
              ))}
            </select>
          )}
          <div className="text-[12.5px] font-semibold text-[#2A251D] dark:text-zinc-100">
            예약 이력 ({filteredRows.length}건, 최신순)
          </div>
          {selected.size > 0 && (
            <button
              type="button"
              onClick={cancelSelected}
              disabled={cancelling}
              className="ml-auto px-3 py-1.5 rounded-lg bg-red-600 text-white text-[12px] font-semibold hover:bg-red-700 disabled:opacity-50"
            >
              {cancelling ? "취소 중…" : `선택 예약 취소 (${selected.size})`}
            </button>
          )}
        </div>
        {filteredRows.length === 0 ? (
          <div className="px-4 py-8 text-center text-[13px] text-[#8C8270] border border-dashed border-[#E8E0D0] dark:border-zinc-700 rounded-xl">
            예약 내역이 없습니다.
          </div>
        ) : (
          <ul className="rounded-xl border border-[#E8E0D0] dark:border-zinc-800 bg-[#FEFCF7] dark:bg-zinc-900 overflow-hidden divide-y divide-[#E8E0D0]/70 dark:divide-zinc-800 max-h-[520px] overflow-y-auto">
            {filteredRows.map((r, i) => {
              const d = new Date(r.starts_at);
              const k = new Date(d.getTime() + 9 * 3600 * 1000);
              // KST 로 보정한 뒤 getUTC* 로 뽑아야 요일이 하루 어긋나지 않는다
              const dateStr = `${k.getUTCFullYear()}-${String(k.getUTCMonth() + 1).padStart(2, "0")}-${String(k.getUTCDate()).padStart(2, "0")} (${DOW_KO[k.getUTCDay()]})`;
              const hm = `${String(k.getUTCHours()).padStart(2, "0")}:${String(k.getUTCMinutes()).padStart(2, "0")}`;
              const eD = new Date(r.ends_at);
              const eK = new Date(eD.getTime() + 9 * 3600 * 1000);
              const hmE = `${String(eK.getUTCHours()).padStart(2, "0")}:${String(eK.getUTCMinutes()).padStart(2, "0")}`;
              return (
                <li key={r.id} className="px-4 py-2.5">
                  <div className="flex items-baseline justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-2 min-w-0">
                      {r.status === "booked" ? (
                        <input
                          type="checkbox"
                          checked={selected.has(r.id)}
                          onChange={() => toggleSel(r.id)}
                          className="w-4 h-4 shrink-0 accent-[#6B7B3A] cursor-pointer self-center"
                          title="예약 취소 선택"
                        />
                      ) : (
                        <span className="w-4 h-4 shrink-0" aria-hidden />
                      )}
                      <span className="shrink-0 font-bold text-[#6B7B3A] dark:text-[#A8B87A] text-[12.5px] tabular-nums">
                        [{i + 1}]
                      </span>
                      <span className="text-[13.5px] font-semibold text-[#2A251D] dark:text-zinc-100">
                        {dateStr}
                      </span>
                      <span className="text-[12px] text-[#8C8270]">
                        {hm} ~ {hmE}
                      </span>
                      <span
                        className={`px-1.5 py-0.5 rounded text-[10.5px] font-semibold ${STATUS_STYLE_R[r.status] ?? ""}`}
                      >
                        {STATUS_LABEL_R[r.status] ?? r.status}
                      </span>
                    </div>
                    <span className="text-[11.5px] text-[#A89B80]">
                      {r.trainer_name ?? "—"}
                    </span>
                  </div>
                  {r.pass && (
                    <div className="mt-0.5 text-[11.5px] text-[#6B5D47] dark:text-zinc-400">
                      {r.pass.lesson_kind} · {r.pass.session_minutes}분
                    </div>
                  )}
                  {r.cancelled_reason && (
                    <div className="mt-0.5 text-[11px] text-red-600">
                      취소 사유: {r.cancelled_reason}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}

function StatMini({
  label,
  value,
  tone,
}: {
  label: string;
  value: number;
  tone: "olive" | "emerald" | "red" | "gray" | "amber";
}) {
  const cls =
    tone === "olive"
      ? "text-[#6B7B3A] dark:text-[#A8B87A]"
      : tone === "emerald"
      ? "text-emerald-600 dark:text-emerald-300"
      : tone === "red"
      ? "text-red-600 dark:text-red-300"
      : tone === "amber"
      ? "text-[#B47B2A] dark:text-amber-300"
      : "text-[#8C8270] dark:text-zinc-400";
  return (
    <div className="px-3 py-2 rounded-lg border border-[#E8E0D0] dark:border-zinc-800 bg-[#FEFCF7] dark:bg-zinc-900">
      <div className="text-[11px] text-[#A89B80] dark:text-zinc-500">{label}</div>
      <div className={`mt-0.5 text-[18px] font-bold ${cls}`}>
        {value.toLocaleString()}
        <span className="text-[11px] ml-0.5 font-medium text-[#8C8270]">건</span>
      </div>
    </div>
  );
}

function LegendDot({ color, label }: { color: string; label: string }) {
  return (
    <span className="inline-flex items-center gap-1">
      <span className={`w-2 h-2 rounded-full ${color}`} />
      <span>{label}</span>
    </span>
  );
}

/**
 * 예약내역 탭에서 쓰는 미니 월 달력.
 * ymStr='YYYY-MM' 기준 해당 월 셀 렌더. muted=true 이면 전 달용 옅은 톤.
 */
function MiniMonthCalendar({
  ymStr,
  rows,
  kstDate,
  today,
  muted,
}: {
  ymStr: string;
  rows: ReservationRow[];
  kstDate: (iso: string) => string;
  today: string;
  muted?: boolean;
}) {
  const [yy, mm] = ymStr.split("-").map(Number);
  const daysInMonthMap = new Map<string, ReservationRow[]>();
  for (const r of rows) {
    const d = kstDate(r.starts_at);
    if (d.slice(0, 7) !== ymStr) continue;
    const list = daysInMonthMap.get(d) ?? [];
    list.push(r);
    daysInMonthMap.set(d, list);
  }
  const firstDay = new Date(Date.UTC(yy, mm - 1, 1));
  const startWeekday = firstDay.getUTCDay();
  const lastDate = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
  const cells: Array<{ date: string | null; day: number | null }> = [];
  for (let i = 0; i < startWeekday; i += 1) cells.push({ date: null, day: null });
  for (let d = 1; d <= lastDate; d += 1) {
    const ymd = `${yy}-${String(mm).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    cells.push({ date: ymd, day: d });
  }
  while (cells.length % 7 !== 0) cells.push({ date: null, day: null });

  return (
    <div
      className={`rounded-xl border border-[#E8E0D0] dark:border-zinc-800 overflow-hidden ${
        muted ? "bg-[#FBF7EB]/50 dark:bg-zinc-900/40" : "bg-[#FEFCF7] dark:bg-zinc-900"
      }`}
    >
      <div className="px-3 py-2 border-b border-[#E8E0D0] dark:border-zinc-800 bg-[#FBF7EB] dark:bg-zinc-900/60 text-center text-[13.5px] font-semibold text-[#2A251D] dark:text-zinc-100">
        {yy}년 {mm}월
      </div>
      <div className="grid grid-cols-7 text-[11px] text-[#8C8270] border-b border-[#E8E0D0]/60 dark:border-zinc-800">
        {["일", "월", "화", "수", "목", "금", "토"].map((d, i) => (
          <div
            key={i}
            className={`px-1 py-1.5 text-center ${i === 0 ? "text-red-500" : i === 6 ? "text-blue-500" : ""}`}
          >
            {d}
          </div>
        ))}
      </div>
      <div className="grid grid-cols-7">
        {cells.map((c, i) => {
          const list = c.date ? daysInMonthMap.get(c.date) ?? [] : [];
          const hasAttended = list.some((r) => r.status === "attended");
          const hasNoShow = list.some((r) => r.status === "noshow");
          const hasCancel = list.some((r) => r.status === "cancelled");
          const hasBooked = list.some((r) => r.status === "booked");
          const isToday = c.date === today;
          const wd = i % 7;
          return (
            <div
              key={i}
              className={`min-h-[48px] p-1 border-t border-l border-[#E8E0D0]/40 dark:border-zinc-800/60 ${
                isToday ? "bg-[#6B7B3A]/10" : ""
              } ${muted && !list.length ? "opacity-70" : ""}`}
              title={list.length ? `${c.date} · 예약 ${list.length}건` : undefined}
            >
              {c.day && (
                <>
                  <div
                    className={`text-[10.5px] font-medium ${
                      wd === 0 ? "text-red-500" : wd === 6 ? "text-blue-500" : "text-[#3A342A] dark:text-zinc-300"
                    }`}
                  >
                    {c.day}
                  </div>
                  {list.length > 0 && (
                    <div className="mt-1 flex flex-wrap gap-0.5">
                      {hasAttended && <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" title="정상 출석" />}
                      {hasNoShow && <span className="w-1.5 h-1.5 rounded-full bg-red-500" title="노쇼" />}
                      {hasCancel && <span className="w-1.5 h-1.5 rounded-full bg-[#A89B80]" title="예약 취소" />}
                      {hasBooked && <span className="w-1.5 h-1.5 rounded-full bg-[#6B7B3A]" title="예약" />}
                    </div>
                  )}
                </>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/* ─── 회원 출석내역 (달력 + 리스트 + 통계) ────────────────────────────── */

interface AttendanceRow {
  id: number;
  checked_in_at: string;
  source: string | null;
  note: string | null;
}

const SOURCE_LABEL_A: Record<string, string> = {
  touch: "터치출석",
  touch_number: "터치·번호", // 터치출석 화면에서 출석번호 입력 (출석 현황 화면과 같은 표기)
  touch_face: "터치·얼굴", // 터치출석 화면에서 얼굴 인식
  kiosk: "키오스크",
  face: "얼굴인식",
  manual: "수동",
  app: "앱",
  ble: "블루투스",
  qr: "QR",
};
const SOURCE_STYLE_A: Record<string, string> = {
  touch: "bg-[#6B7B3A]/10 text-[#6B7B3A] dark:bg-[#6B7B3A]/25 dark:text-[#A8B87A]",
  touch_number: "bg-[#6B7B3A]/10 text-[#6B7B3A] dark:bg-[#6B7B3A]/25 dark:text-[#A8B87A]",
  touch_face: "bg-violet-100 text-violet-700 dark:bg-violet-950/40 dark:text-violet-300",
  kiosk: "bg-sky-100 text-sky-700 dark:bg-sky-950/40 dark:text-sky-300",
  face: "bg-violet-100 text-violet-700 dark:bg-violet-950/40 dark:text-violet-300",
  manual: "bg-[#F5F0E5] text-[#8C8270] dark:bg-zinc-800 dark:text-zinc-400",
  app: "bg-amber-100 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300",
  ble: "bg-amber-100 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300",
  qr: "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300",
};

function MemberAttendanceSection({ memberId }: { memberId: number }) {
  const { getIdToken } = useAuth();
  const [rows, setRows] = useState<AttendanceRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [monthYm, setMonthYm] = useState(() => {
    const d = new Date();
    const k = new Date(d.getTime() + 9 * 3600 * 1000);
    return `${k.getUTCFullYear()}-${String(k.getUTCMonth() + 1).padStart(2, "0")}`;
  });

  useEffect(() => {
    (async () => {
      try {
        const token = await getIdToken();
        if (!token) throw new Error("로그인 정보를 확인할 수 없습니다");
        const res = await fetch(`/api/crm/members/${memberId}/attendances`, {
          headers: { authorization: `Bearer ${token}` },
          cache: "no-store",
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data?.error || "조회 실패");
        setRows(data.attendances ?? []);
      } catch (e) {
        setError(e instanceof Error ? e.message : "네트워크 오류");
      } finally {
        setLoading(false);
      }
    })();
  }, [memberId, getIdToken]);

  const kstDate = (iso: string) => {
    const d = new Date(iso);
    const k = new Date(d.getTime() + 9 * 3600 * 1000);
    return `${k.getUTCFullYear()}-${String(k.getUTCMonth() + 1).padStart(2, "0")}-${String(k.getUTCDate()).padStart(2, "0")}`;
  };

  // 하루 1건만 카운트하는 유니크 출석일 수
  const uniqueDays = new Set(rows.map((r) => kstDate(r.checked_in_at)));
  const monthCount = rows.filter((r) => kstDate(r.checked_in_at).slice(0, 7) === monthYm).length;
  const monthDays = new Set(
    rows.filter((r) => kstDate(r.checked_in_at).slice(0, 7) === monthYm).map((r) => kstDate(r.checked_in_at))
  ).size;

  const shiftMonth = (delta: number) => {
    const [y, m] = monthYm.split("-").map(Number);
    const d = new Date(Date.UTC(y, m - 1 + delta, 1));
    setMonthYm(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`);
  };

  const prevYm = (() => {
    const [y, m] = monthYm.split("-").map(Number);
    const d = new Date(Date.UTC(y, m - 2, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
  })();

  if (loading) return <div className="py-8 text-center text-[13px] text-[#8C8270]">불러오는 중…</div>;
  if (error)
    return (
      <div className="px-3 py-2 rounded-lg bg-red-50 dark:bg-red-950/40 text-[13px] text-red-700 dark:text-red-300">
        {error}
      </div>
    );

  const today = (() => {
    const now = new Date();
    const k = new Date(now.getTime() + 9 * 3600 * 1000);
    return `${k.getUTCFullYear()}-${String(k.getUTCMonth() + 1).padStart(2, "0")}-${String(k.getUTCDate()).padStart(2, "0")}`;
  })();

  return (
    <div className="space-y-4">
      {/* 통계 카드 */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
        <StatMini label="총 출석" value={rows.length} tone="olive" />
        <StatMini label="출석일 수" value={uniqueDays.size} tone="emerald" />
        <StatMini label={`${monthYm.slice(5)}월 출석`} value={monthCount} tone="amber" />
        <StatMini label={`${monthYm.slice(5)}월 출석일`} value={monthDays} tone="gray" />
      </div>

      {/* 달력: 전 달 + 이번달 좌우 */}
      <div className="flex items-center justify-between">
        <button
          type="button"
          onClick={() => shiftMonth(-1)}
          className="px-2 py-1 text-[12.5px] text-[#6B5D47] dark:text-zinc-400 hover:text-[#3A342A]"
        >
          ‹ 이전
        </button>
        <div className="text-[11.5px] text-[#8C8270]">
          <LegendDot color="bg-emerald-500" label="출석" />
        </div>
        <button
          type="button"
          onClick={() => shiftMonth(1)}
          className="px-2 py-1 text-[12.5px] text-[#6B5D47] dark:text-zinc-400 hover:text-[#3A342A]"
        >
          다음 ›
        </button>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <MiniAttendanceCalendar ymStr={prevYm} rows={rows} kstDate={kstDate} today={today} muted />
        <MiniAttendanceCalendar ymStr={monthYm} rows={rows} kstDate={kstDate} today={today} />
      </div>

      {/* 리스트 (전체 최근 500건) */}
      <div>
        <div className="mb-2 flex items-center justify-between gap-2 flex-wrap">
          <div className="text-[12.5px] font-semibold text-[#2A251D] dark:text-zinc-100">
            출석 이력 ({rows.length}건, 최신순)
          </div>
        </div>
        {rows.length === 0 ? (
          <div className="px-4 py-8 text-center text-[13px] text-[#8C8270] border border-dashed border-[#E8E0D0] dark:border-zinc-700 rounded-xl">
            출석 내역이 없습니다.
          </div>
        ) : (
          <ul className="rounded-xl border border-[#E8E0D0] dark:border-zinc-800 bg-[#FEFCF7] dark:bg-zinc-900 overflow-hidden divide-y divide-[#E8E0D0]/70 dark:divide-zinc-800 max-h-[520px] overflow-y-auto">
            {rows.map((r, i) => {
              const d = new Date(r.checked_in_at);
              const k = new Date(d.getTime() + 9 * 3600 * 1000);
              // KST 로 보정한 뒤 getUTC* 로 뽑아야 요일이 하루 어긋나지 않는다
              const dateStr = `${k.getUTCFullYear()}-${String(k.getUTCMonth() + 1).padStart(2, "0")}-${String(k.getUTCDate()).padStart(2, "0")} (${DOW_KO[k.getUTCDay()]})`;
              const hm = `${String(k.getUTCHours()).padStart(2, "0")}:${String(k.getUTCMinutes()).padStart(2, "0")}`;
              return (
                <li key={r.id} className="px-4 py-2.5">
                  <div className="flex items-baseline justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="shrink-0 font-bold text-[#6B7B3A] dark:text-[#A8B87A] text-[12.5px] tabular-nums">
                        [{i + 1}]
                      </span>
                      <span className="text-[13.5px] font-semibold text-[#2A251D] dark:text-zinc-100">
                        {dateStr}
                      </span>
                      <span className="text-[12px] text-[#8C8270]">{hm}</span>
                      {r.source && (
                        <span
                          className={`px-1.5 py-0.5 rounded text-[10.5px] font-semibold ${SOURCE_STYLE_A[r.source] ?? "bg-[#F5F0E5] text-[#8C8270] dark:bg-zinc-800 dark:text-zinc-400"}`}
                        >
                          {SOURCE_LABEL_A[r.source] ?? "기타"}
                        </span>
                      )}
                    </div>
                  </div>
                  {r.note && (
                    <div className="mt-0.5 text-[11.5px] text-[#6B5D47] dark:text-zinc-400">
                      {r.note}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}

/**
 * 출석내역 탭에서 쓰는 미니 월 달력. (예약내역 달력과 동일 레이아웃)
 * ymStr='YYYY-MM' 기준 해당 월 셀 렌더. muted=true 이면 전 달용 옅은 톤.
 */
function MiniAttendanceCalendar({
  ymStr,
  rows,
  kstDate,
  today,
  muted,
}: {
  ymStr: string;
  rows: AttendanceRow[];
  kstDate: (iso: string) => string;
  today: string;
  muted?: boolean;
}) {
  const [yy, mm] = ymStr.split("-").map(Number);
  const daysInMonthMap = new Map<string, AttendanceRow[]>();
  for (const r of rows) {
    const d = kstDate(r.checked_in_at);
    if (d.slice(0, 7) !== ymStr) continue;
    const list = daysInMonthMap.get(d) ?? [];
    list.push(r);
    daysInMonthMap.set(d, list);
  }
  const firstDay = new Date(Date.UTC(yy, mm - 1, 1));
  const startWeekday = firstDay.getUTCDay();
  const lastDate = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
  const cells: Array<{ date: string | null; day: number | null }> = [];
  for (let i = 0; i < startWeekday; i += 1) cells.push({ date: null, day: null });
  for (let d = 1; d <= lastDate; d += 1) {
    const ymd = `${yy}-${String(mm).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    cells.push({ date: ymd, day: d });
  }
  while (cells.length % 7 !== 0) cells.push({ date: null, day: null });

  return (
    <div
      className={`rounded-xl border border-[#E8E0D0] dark:border-zinc-800 overflow-hidden ${
        muted ? "bg-[#FBF7EB]/50 dark:bg-zinc-900/40" : "bg-[#FEFCF7] dark:bg-zinc-900"
      }`}
    >
      <div className="px-3 py-2 border-b border-[#E8E0D0] dark:border-zinc-800 bg-[#FBF7EB] dark:bg-zinc-900/60 text-center text-[13.5px] font-semibold text-[#2A251D] dark:text-zinc-100">
        {yy}년 {mm}월
      </div>
      <div className="grid grid-cols-7 text-[11px] text-[#8C8270] border-b border-[#E8E0D0]/60 dark:border-zinc-800">
        {["일", "월", "화", "수", "목", "금", "토"].map((d, i) => (
          <div
            key={i}
            className={`px-1 py-1.5 text-center ${i === 0 ? "text-red-500" : i === 6 ? "text-blue-500" : ""}`}
          >
            {d}
          </div>
        ))}
      </div>
      <div className="grid grid-cols-7">
        {cells.map((c, i) => {
          const list = c.date ? daysInMonthMap.get(c.date) ?? [] : [];
          const isToday = c.date === today;
          const wd = i % 7;
          return (
            <div
              key={i}
              className={`min-h-[48px] p-1 border-t border-l border-[#E8E0D0]/40 dark:border-zinc-800/60 ${
                isToday ? "bg-[#6B7B3A]/10" : ""
              } ${muted && !list.length ? "opacity-70" : ""}`}
              title={list.length ? `${c.date} · 출석 ${list.length}건` : undefined}
            >
              {c.day && (
                <>
                  <div
                    className={`text-[10.5px] font-medium ${
                      wd === 0 ? "text-red-500" : wd === 6 ? "text-blue-500" : "text-[#3A342A] dark:text-zinc-300"
                    }`}
                  >
                    {c.day}
                  </div>
                  {list.length > 0 && (
                    <div className="mt-1 flex flex-wrap gap-0.5 items-center">
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" title="출석" />
                      {list.length > 1 && (
                        <span className="text-[9px] text-emerald-600 dark:text-emerald-400 font-semibold">
                          {list.length}
                        </span>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/* ─── 회원 결제내역 ────────────────────────────── */

interface PaymentRow {
  id: number;
  member_id: number;
  pass_id: number | null;
  membership_id: number | null;
  rental_id: number | null; // 운동복·락커·기타 대여권
  amount_won: number;
  method: string;
  method_custom: string | null;
  paid_at: string;
  note: string | null;
  status: string;
  created_at: string;
  product_name?: string | null;
  handler_name?: string | null;
  /** 상품 관리의 묶음 상품(부모/구성)으로 결제된 건 — 서버 판정 */
  bundle?: boolean;
  /** 이 결제에 발생한 환불 이벤트들 (시간 오름차순) */
  refunds?: {
    id: number;
    amount_won: number;
    refunded_at: string;
    /** pg = PG 에서 취소(대금 반환) / center = 센터 장부 처리 */
    source: string;
    provider: string | null;
    is_partial: boolean;
    reason: string | null;
    actor_name: string | null;
  }[];
  /** 이 결제에 쓴/적립된 마일리지 */
  mileage_used?: number;
  mileage_earned?: number;
  /** 연결 상품의 금액·할인 (결제 수정 창 기본값) */
  product_price_won?: number;
  product_discount_won?: number;
  /** 연결 상품이 부가세 포함 금액인지 (결제 수정 창 기본값) */
  product_vat_included?: boolean;
  /** 연결 상품의 판매 직원 (결제 수정 창 기본값) */
  product_seller_member_id?: number | null;
  product_seller_name?: string | null;
  /** 장바구니로 한 번에 결제한 묶음의 대표 결제 id */
  cart_id?: number;
  /** 그 묶음의 결제 건수 (1이면 단건) */
  cart_count?: number;
  /** 온라인(PG) 결제면 어디서 결제·환불됐는지. 직원 발급이면 null */
  pg?: {
    provider: string;
    /** web = 홈페이지, app = 회원앱 */
    channel: string;
    /** PG 쪽에서 취소된 시각. 값이 있으면 센터 환불이 아니라 PG 환불 */
    refundedAt: string | null;
  } | null;
}

/** PG 결제 출처 표시 — 어디서 결제됐는지 한눈에 */
const PG_LABEL: Record<string, string> = { toss: "토스", portone: "KG이니시스", onnuri: "모바일 온누리" };
/**
 * 취소를 **실제로 해야 하는 곳**. 결제사(KG이니시스)와 관리 콘솔(포트원)이 달라서
 * 결제 출처 표기와 따로 둔다. 여기를 틀리면 직원이 엉뚱한 데를 찾아다닌다.
 */
const PG_CONSOLE_LABEL: Record<string, string> = { toss: "토스", portone: "포트원", onnuri: "온누리 가맹점 앱" };
const PG_CHANNEL_LABEL: Record<string, string> = { web: "홈페이지", app: "회원앱" };

const PAYMENT_METHOD_KO: Record<string, string> = {
  cash: "현금",
  card: "카드",
  transfer: "계좌이체",
  etc: "기타",
};

/* ─── 운동 기록 섹션 ─────────────────────────────
   회원 상세 · 운동기록 탭.
   - 날짜 선택 + 메모 입력으로 코칭 노트를 남김
   - 여러 건/날짜 허용 (트레이너/스태프 시점 코멘트)
   - PATCH/DELETE 지원
*/
interface WorkoutLog {
  id: number;
  log_date: string;
  memo: string;
  created_by_uid: string | null;
  created_at: string;
  updated_at: string;
}
function MemberWorkoutLogsSection({
  memberId,
  canEdit,
  kind = "trainer",
}: {
  memberId: number;
  canEdit: boolean;
  /** trainer=강사기록 / shared=회원공유기록 (같은 UI, 별도 기록) */
  kind?: "trainer" | "shared";
}) {
  const noun = kind === "shared" ? "회원 공유 기록" : "강사 기록";
  const { getIdToken } = useAuth();
  const [logs, setLogs] = useState<WorkoutLog[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [openForm, setOpenForm] = useState(false);
  const [logDate, setLogDate] = useState<string>(() =>
    new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10)
  );
  const [memo, setMemo] = useState("");
  const [saving, setSaving] = useState(false);
  // 인라인 편집
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editDate, setEditDate] = useState("");
  const [editMemo, setEditMemo] = useState("");
  const [editSaving, setEditSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      setLoading(true);
      setError("");
      const token = await getIdToken();
      if (!token) throw new Error("로그인 정보를 확인할 수 없습니다");
      const res = await fetch(`/api/crm/members/${memberId}/workout-logs?type=${kind}`, {
        headers: { authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "조회 실패");
      setLogs(data.logs ?? []);
    } catch (e) {
      setError(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setLoading(false);
    }
  }, [getIdToken, memberId, kind]);

  useEffect(() => {
    load();
  }, [load]);

  const submit = async () => {
    if (!memo.trim()) {
      setError("내용을 입력해 주세요");
      return;
    }
    setSaving(true);
    setError("");
    try {
      const token = await getIdToken();
      const res = await fetch(`/api/crm/members/${memberId}/workout-logs`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ log_date: logDate, memo: memo.trim(), log_type: kind }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "저장 실패");
      setMemo("");
      setOpenForm(false);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setSaving(false);
    }
  };

  const startEdit = (log: WorkoutLog) => {
    setEditingId(log.id);
    setEditDate(log.log_date);
    setEditMemo(log.memo);
  };
  const saveEdit = async () => {
    if (!editingId) return;
    if (!editMemo.trim()) return;
    setEditSaving(true);
    try {
      const token = await getIdToken();
      const res = await fetch(
        `/api/crm/members/${memberId}/workout-logs/${editingId}`,
        {
          method: "PATCH",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ log_date: editDate, memo: editMemo.trim() }),
        }
      );
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "저장 실패");
      setEditingId(null);
      await load();
    } catch (e) {
      alert(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setEditSaving(false);
    }
  };
  const remove = async (id: number) => {
    if (!window.confirm(`이 ${noun}을 삭제할까요?`)) return;
    try {
      const token = await getIdToken();
      const res = await fetch(`/api/crm/members/${memberId}/workout-logs/${id}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${token}` },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "삭제 실패");
      await load();
    } catch (e) {
      alert(e instanceof Error ? e.message : "네트워크 오류");
    }
  };

  return (
    <section className="space-y-3">
      {/* 상단 CTA */}
      {canEdit && !openForm && (
        <button
          type="button"
          onClick={() => {
            setOpenForm(true);
            setError("");
            setLogDate(new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10));
            setMemo("");
          }}
          className="w-full flex items-center justify-between gap-3 px-4 py-3.5 rounded-2xl border-2 border-dashed border-[#6B7B3A]/60 bg-gradient-to-r from-[#F3F7EA] to-white dark:from-emerald-950/20 dark:to-zinc-900 hover:border-[#6B7B3A] hover:bg-[#EFE7D5]/50 transition-colors"
        >
          <div className="flex items-center gap-3 min-w-0">
            <span className="shrink-0 inline-flex items-center justify-center w-8 h-8 rounded-full bg-[#6B7B3A] text-white text-[16px] font-bold">
              +
            </span>
            <div className="min-w-0 text-left">
              <div className="text-[14px] font-bold text-[#2A251D] dark:text-zinc-100">
                {noun} 입력하기
              </div>
              <div className="mt-0.5 text-[11.5px] text-[#6B5D47] dark:text-zinc-400 truncate">
                {kind === "shared"
                  ? "날짜 선택 + 자유 메모로 회원과 공유할 기록을 남겨요."
                  : "날짜 선택 + 자유 메모로 회원의 운동 세션을 기록해요."}
              </div>
            </div>
          </div>
          <span className="shrink-0 text-[13px] font-semibold text-[#6B7B3A]">시작 →</span>
        </button>
      )}

      {/* 입력 폼 */}
      {openForm && (
        <div className="rounded-2xl border-2 border-[#6B7B3A]/40 bg-[#FBF7EB]/40 dark:bg-emerald-950/20 p-3 md:p-4 space-y-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[12px] font-semibold text-[#6B5D47] dark:text-zinc-400 shrink-0">
              날짜
            </span>
            <input
              type="date"
              value={logDate}
              onChange={(e) => setLogDate(e.target.value)}
              className="h-9 px-3 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 bg-white dark:bg-zinc-950 text-[13px]"
            />
          </div>
          <textarea
            value={memo}
            onChange={(e) => setMemo(e.target.value)}
            placeholder="예: 상체 데이 - 벤치 60kg 3x8, 랫풀다운 50kg 3x10, 컨디션 좋음"
            className="w-full min-h-[120px] px-3 py-2 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 bg-white dark:bg-zinc-950 text-[13px] leading-relaxed"
            maxLength={5000}
          />
          <div className="text-right text-[11px] text-[#A89B80]">
            {memo.length.toLocaleString()} / 5,000자
          </div>
          {error && (
            <div className="px-3 py-2 rounded-lg bg-red-50 dark:bg-red-950/40 text-[12.5px] text-red-700 dark:text-red-300">
              {error}
            </div>
          )}
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => {
                setOpenForm(false);
                setError("");
              }}
              className="px-3.5 py-2 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 text-[12.5px] text-[#3A342A] dark:text-zinc-300 hover:bg-white"
            >
              취소
            </button>
            <button
              type="button"
              onClick={submit}
              disabled={saving}
              className="px-3.5 py-2 rounded-lg bg-[#6B7B3A] text-white text-[12.5px] font-semibold hover:bg-[#5a6932] disabled:opacity-60"
            >
              {saving ? "저장 중…" : `${noun} 저장`}
            </button>
          </div>
        </div>
      )}

      {/* 목록 */}
      {loading ? (
        <div className="text-center py-8 text-[12.5px] text-[#8C8270]">불러오는 중…</div>
      ) : logs.length === 0 ? (
        <div className="text-center py-8 text-[12.5px] text-[#A89B80]">
          아직 저장된 {noun}이 없어요.
        </div>
      ) : (
        <ul className="space-y-2">
          {logs.map((log) => (
            <li
              key={log.id}
              className="rounded-xl border border-[#E8E0D0] dark:border-zinc-800 bg-[#FEFCF7] dark:bg-zinc-900 p-3"
            >
              {editingId === log.id ? (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[11.5px] font-semibold text-[#6B5D47] shrink-0">날짜</span>
                    <input
                      type="date"
                      value={editDate}
                      onChange={(e) => setEditDate(e.target.value)}
                      className="h-8 px-2.5 rounded-md border border-[#E8E0D0] dark:border-zinc-700 bg-white dark:bg-zinc-950 text-[12.5px]"
                    />
                  </div>
                  <textarea
                    value={editMemo}
                    onChange={(e) => setEditMemo(e.target.value)}
                    className="w-full min-h-[100px] px-3 py-2 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 bg-white dark:bg-zinc-950 text-[13px] leading-relaxed"
                    maxLength={5000}
                  />
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setEditingId(null)}
                      className="px-3 py-1.5 rounded-md border border-[#E8E0D0] text-[12px] text-[#3A342A] hover:bg-white"
                    >
                      취소
                    </button>
                    <button
                      type="button"
                      onClick={saveEdit}
                      disabled={editSaving}
                      className="px-3 py-1.5 rounded-md bg-[#6B7B3A] text-white text-[12px] font-semibold hover:bg-[#5a6932] disabled:opacity-60"
                    >
                      {editSaving ? "저장 중…" : "저장"}
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <div className="flex items-center justify-between gap-2 mb-1.5">
                    <span className="text-[12.5px] font-bold text-[#6B7B3A] dark:text-[#A8B87A] tabular-nums">
                      {log.log_date}
                    </span>
                    {canEdit && (
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => startEdit(log)}
                          className="px-3 py-1.5 rounded-lg border border-[#D9CBB5] dark:border-zinc-700 bg-white dark:bg-zinc-900 text-[12.5px] font-semibold text-[#3A342A] dark:text-zinc-200 hover:bg-[#F5F0E5] dark:hover:bg-zinc-800"
                        >
                          수정
                        </button>
                        <button
                          type="button"
                          onClick={() => remove(log.id)}
                          className="px-3 py-1.5 rounded-lg border border-red-300 dark:border-red-900 bg-white dark:bg-zinc-900 text-[12.5px] font-semibold text-red-700 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-950/40"
                        >
                          삭제
                        </button>
                      </div>
                    )}
                  </div>
                  <p className="text-[13.5px] text-[#2A251D] dark:text-zinc-200 whitespace-pre-wrap leading-relaxed">
                    {log.memo}
                  </p>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function MemberPaymentsSection({
  memberId,
  memberMileage = 0,
  staffList = [],
  canEdit = false,
  canRefund = false,
  canDelete = false,
  onChanged,
  onEditPass,
  onEditMembership,
  onEditRental,
}: {
  memberId: number;
  /** 회원이 보유한 마일리지 — 결제 수정 창에서 추가 사용 한도에 쓴다 */
  memberMileage?: number;
  /** 재직 직원 — 결제 수정 창의 판매 직원 선택지 */
  staffList?: { id: number; display_name: string }[];
  canEdit?: boolean;
  canRefund?: boolean;
  canDelete?: boolean;
  onChanged?: () => void;
  // 결제항목 '수정' → 해당 상품 발급 창(편집 모드)으로 열기
  onEditPass?: (passId: number) => void;
  onEditMembership?: (membershipId: number) => void;
  onEditRental?: (rentalId: number) => void; // 운동복·락커·기타
}) {
  const { getIdToken } = useAuth();
  const [payments, setPayments] = useState<PaymentRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busyId, setBusyId] = useState<number | null>(null);

  // 인라인 수정 상태
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editAmount, setEditAmount] = useState("");
  const [editMethod, setEditMethod] = useState("cash");
  const [editMethodCustom, setEditMethodCustom] = useState("");
  const [editPaidDate, setEditPaidDate] = useState("");
  const [editNote, setEditNote] = useState("");

  const load = useCallback(async () => {
    try {
      const token = await getIdToken();
      if (!token) throw new Error("로그인 정보를 확인할 수 없습니다");
      const res = await fetch(`/api/crm/payments?member_id=${memberId}`, {
        headers: { authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "조회 실패");
      setPayments(data.payments ?? []);
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setLoading(false);
    }
  }, [memberId, getIdToken]);

  useEffect(() => {
    load();
  }, [load]);

  function startEdit(p: PaymentRow) {
    setEditingId(p.id);
    setEditAmount(String(p.amount_won ?? 0));
    setEditMethod(p.method || "cash");
    setEditMethodCustom(p.method_custom || "");
    setEditPaidDate(
      p.paid_at
        ? new Date(new Date(p.paid_at).getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10)
        : ""
    );
    setEditNote(p.note || "");
  }

  function cancelEdit() {
    setEditingId(null);
  }

  async function saveEdit(id: number) {
    setBusyId(id);
    try {
      const token = await getIdToken();
      if (!token) throw new Error("로그인 정보를 확인할 수 없습니다");
      const res = await fetch(`/api/crm/payments/${id}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          amount_won: Number(editAmount) || 0,
          method: editMethod,
          method_custom: editMethod === "etc" ? editMethodCustom : null,
          paid_at: editPaidDate || undefined,
          note: editNote,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "수정 실패");
      setEditingId(null);
      await load();
      onChanged?.();
    } catch (e) {
      alert(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setBusyId(null);
    }
  }

  // 결제 수정 창 대상 (상품이 연결된 결제)
  const [editDialogFor, setEditDialogFor] = useState<PaymentRow | null>(null);
  const [editDialogError, setEditDialogError] = useState("");

  async function saveEditDialog(p: PaymentRow, v: PaymentEditValue) {
    setBusyId(p.id);
    setEditDialogError("");
    try {
      const token = await getIdToken();
      if (!token) throw new Error("로그인 정보를 확인할 수 없습니다");
      const res = await fetch(`/api/crm/payments/${p.id}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          product_list_price_won: v.listPriceWon,
          product_discount_won: v.discountWon,
          product_mileage_used: v.mileageUsed,
          product_vat_included: v.vatIncluded,
          // 판매 직원은 바꿨을 때만 보낸다
          ...(v.sellerMemberId !== (p.product_seller_member_id ?? null)
            ? { product_seller_member_id: v.sellerMemberId }
            : {}),
          method: v.method,
          method_custom: v.method === "etc" ? v.methodCustom : null,
          paid_at: v.paidDate || undefined,
          note: v.note,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "수정 실패");
      setEditDialogFor(null);
      await load();
      onChanged?.();
    } catch (e) {
      setEditDialogError(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setBusyId(null);
    }
  }

  // 환불 창 대상(결제 id) — 금액·사유를 입력받아 처리한다
  const [refundTarget, setRefundTarget] = useState<number | null>(null);
  const [refundError, setRefundError] = useState("");

  async function refund(id: number, refundWon: number, reason: string, restoreMileage: boolean) {
    setBusyId(id);
    setRefundError("");
    try {
      const token = await getIdToken();
      if (!token) throw new Error("로그인 정보를 확인할 수 없습니다");
      const res = await fetch(`/api/crm/payments/${id}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          status: "refunded",
          refund_won: refundWon,
          refund_reason: reason,
          restore_mileage: restoreMileage,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "환불 실패");
      setRefundTarget(null);
      await load();
      onChanged?.();
    } catch (e) {
      setRefundError(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setBusyId(null);
    }
  }

  /** 환불 복원(환불 취소) — 잘못 환불한 건을 되돌린다 */
  async function restoreRefund(id: number) {
    if (
      !window.confirm(
        "이 환불을 복원할까요?\n환불 이력을 지우고 결제와 상품을 다시 유효하게 만듭니다.\n\n⚠️ 환불 시 정산된 마일리지·쿠폰과 회수된 락커 배정은 자동으로 되돌아가지 않아요. 필요하면 따로 맞춰 주세요."
      )
    )
      return;
    setBusyId(id);
    try {
      const token = await getIdToken();
      if (!token) throw new Error("로그인 정보를 확인할 수 없습니다");
      const res = await fetch(`/api/crm/payments/${id}/restore`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "복원 실패");
      await load();
      onChanged?.();
    } catch (e) {
      alert(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setBusyId(null);
    }
  }


  // 누적 = 환불 제외한 유효 결제 합계
  /* 누적 = 결제액에서 환불액을 뺀 실매출.
     전액 환불(status='refunded')은 0, 부분 환불은 남은 금액만 더한다.
     환불 이력이 없는 과거 데이터는 status 만으로 판단한다. */
  const total = payments.reduce((s, p) => {
    const refunds = p.refunds ?? [];
    // 환불 이력이 있으면 실제 환불액만 뺀다(부분 환불 대응).
    // 이력이 없는 과거 데이터는 status 만으로 전액 환불로 본다.
    if (refunds.length === 0) return p.status === "refunded" ? s : s + (p.amount_won ?? 0);
    const refunded = refunds.reduce((a, r) => a + (r.amount_won ?? 0), 0);
    return s + Math.max(0, (p.amount_won ?? 0) - refunded);
  }, 0);
  if (loading) return <div className="py-8 text-center text-[13px] text-[#8C8270]">불러오는 중…</div>;
  if (error)
    return (
      <div className="px-3 py-2 rounded-lg bg-red-50 dark:bg-red-950/40 text-[13px] text-red-700 dark:text-red-300">
        {error}
      </div>
    );
  if (payments.length === 0) {
    return (
      <div className="px-4 py-10 text-center text-[13px] text-[#8C8270] border border-dashed border-[#E8E0D0] dark:border-zinc-700 rounded-xl">
        결제내역이 없습니다.
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex items-baseline justify-between">
        <span className="text-[13px] text-[#6B5D47] dark:text-zinc-400">
          총 {payments.length}건
        </span>
        <span className="text-[15px] font-bold text-[#6B7B3A] dark:text-[#A8B87A]">
          누적 {total.toLocaleString()}원
        </span>
      </div>
      <ul className="rounded-xl border border-[#E8E0D0] dark:border-zinc-800 bg-[#FEFCF7] dark:bg-zinc-900 overflow-hidden divide-y divide-[#E8E0D0]/70 dark:divide-zinc-800">
        {payments.map((p, pIdx) => {
          /* 장바구니로 한 번에 결제한 묶음 — 묶음의 첫 줄에만 머리글을 얹고,
             묶음에 속한 줄들은 왼쪽에 띠를 둬서 한 건으로 묶여 보이게 한다. */
          const cartKey = p.cart_id ?? p.id;
          const cartCount = p.cart_count ?? 1;
          const inCart = cartCount > 1;
          const prev = pIdx > 0 ? payments[pIdx - 1] : null;
          const isCartHead = inCart && (prev?.cart_id ?? prev?.id) !== cartKey;
          const cartTotal = inCart
            ? payments
                .filter((x) => (x.cart_id ?? x.id) === cartKey)
                .reduce((sum, x) => sum + (x.amount_won ?? 0), 0)
            : 0;
          // 수강권 이름 뒤에 붙는 세션 수 표기는 결제내역에서 생략 — '10회 이벤트(10회)' → '10회 이벤트'
          const rawProductLabel = p.product_name || "기타 결제";
          const productLabel = p.pass_id
            ? rawProductLabel.replace(/\s*\(\d+회\)\s*$/, "").trim() || rawProductLabel
            : rawProductLabel;
          // 상품 종류 칩 — 수강권 / 회원권 / 대여권(운동복·락커) / 기타(상품 링크 없는 수기 결제)
          const kindChip = p.pass_id
            ? { label: "수강권", cls: "bg-[#6B7B3A]/12 text-[#55632E] dark:bg-[#6B7B3A]/30 dark:text-[#C3D191]" }
            : p.membership_id
              ? { label: "회원권", cls: "bg-[#5A8BB0]/12 text-[#3F6A8C] dark:bg-[#5A8BB0]/30 dark:text-[#A8CBE4]" }
              : p.rental_id
                ? { label: "대여권", cls: "bg-[#C76C8E]/12 text-[#9C4B6C] dark:bg-[#C76C8E]/30 dark:text-[#E9AFC3]" }
                : { label: "기타", cls: "bg-[#E8E0D0] text-[#6B5D47] dark:bg-zinc-800 dark:text-zinc-400" };
          const methodLabel =
            p.method === "etc" && p.method_custom
              ? p.method_custom
              : PAYMENT_METHOD_KO[p.method] ?? p.method;
          const statusLabel = PAYMENT_STATUS_KO[p.status];
          const isRefunded = p.status === "refunded";
          const hasRefunds = (p.refunds?.length ?? 0) > 0;
          const refundedSum = (p.refunds ?? []).reduce((s2, r) => s2 + (r.amount_won ?? 0), 0);
          const isEditing = editingId === p.id;
          const busy = busyId === p.id;
          return (
            <li
              key={p.id}
              className={`px-4 py-3 ${
                inCart ? "border-l-[3px] border-[#6B7B3A]/40 dark:border-[#A8B87A]/40 bg-[#6B7B3A]/[0.025]" : ""
              }`}
            >
              {isCartHead && (
                <div className="mb-2 flex items-baseline justify-between gap-2 text-[11.5px]">
                  <span className="inline-flex items-center gap-1.5 font-bold text-[#4d5a29] dark:text-[#A8B87A]">
                    🛒 한 번에 결제 {cartCount}건
                  </span>
                  <span className="text-[#6B5D47] dark:text-zinc-400">
                    합계 {formatWon(cartTotal)}원
                  </span>
                </div>
              )}
              {/* 1줄: 결제 상품 + 금액 */}
              <div className="flex items-baseline justify-between gap-2">
                <span className="min-w-0 flex items-baseline gap-1.5">
                  <span
                    className={`shrink-0 px-1.5 py-0.5 rounded text-[11px] font-bold ${kindChip.cls}`}
                  >
                    {kindChip.label}
                  </span>
                  {p.bundle && (
                    <span
                      className="shrink-0 px-1.5 py-0.5 rounded text-[11px] font-bold bg-[#B47B2A]/12 text-[#8a5c1f] dark:bg-[#B47B2A]/30 dark:text-amber-300"
                      title="같은 결제로 함께 구매된 상품이에요"
                    >
                      묶음 상품
                    </span>
                  )}
                  {/* 온라인 결제 출처 — 회원이 직접 결제한 건임을 구분 */}
                  {p.pg && (
                    <span
                      className="shrink-0 px-1.5 py-0.5 rounded text-[11px] font-bold bg-[#3B6BA5]/12 text-[#2F5580] dark:bg-[#3B6BA5]/30 dark:text-[#9FC3E8]"
                      title={`회원이 ${PG_CHANNEL_LABEL[p.pg.channel] ?? p.pg.channel}에서 직접 결제한 건이에요`}
                    >
                      {PG_LABEL[p.pg.provider] ?? p.pg.provider} 결제
                      {p.pg.channel === "app" ? " · 앱" : p.pg.channel === "web" ? " · 홈" : ""}
                    </span>
                  )}
                  <span className="text-[14px] font-bold text-[#2A251D] dark:text-zinc-100 truncate">
                    {productLabel}
                  </span>
                </span>
                <span
                  className={`text-[14px] font-bold shrink-0 ${
                    isRefunded ? "text-[#A89B80]" : "text-[#6B7B3A] dark:text-[#A8B87A]"
                  }`}
                >
                  {p.amount_won.toLocaleString()}원
                </span>
              </div>
              {/* 2줄: 결제수단 · 결제자 · 상태 */}
              <div className="mt-1 flex items-center gap-1.5 flex-wrap">
                <span className="px-2 py-0.5 rounded text-[11px] font-semibold bg-[#B47B2A]/10 text-[#B47B2A] dark:bg-amber-900/40 dark:text-amber-300">
                  {methodLabel}
                </span>
                {p.handler_name && (
                  <span className="text-[12px] text-[#6B5D47] dark:text-zinc-400">
                    결제자 {p.handler_name}
                  </span>
                )}
                {statusLabel && !hasRefunds && (
                  <span className="px-1.5 py-0.5 rounded text-[11px] font-semibold bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-300">
                    {statusLabel}
                  </span>
                )}
              </div>
              {/* 3줄: 결제 일시 (KST) */}
              <div className="mt-1 text-[12px] text-[#A89B80]">
                {fmtPaidAt(p.paid_at)}
              </div>
              {p.note && (
                <div className="mt-1 text-[12px] text-[#6B5D47] dark:text-zinc-400 whitespace-pre-wrap">
                  {p.note}
                </div>
              )}

              {/* 환불 이력 — 결제 아래에 시간순으로 붙인다.
                  결제했다는 사실과 환불됐다는 사실을 둘 다 남기는 게 원장이다. */}
              {hasRefunds && (
                <div className="mt-2 space-y-1.5">
                  {p.refunds!.map((rf) => {
                    const byPg = rf.source === "pg";
                    return (
                      <div
                        key={rf.id}
                        className="flex items-start gap-2 rounded-lg border-l-[3px] border-red-400 dark:border-red-800 bg-red-50/60 dark:bg-red-950/20 pl-2.5 pr-3 py-2"
                      >
                        <span className="shrink-0 text-red-500 dark:text-red-400 text-[13px] leading-5">
                          ↩
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-baseline justify-between gap-2">
                            <span className="flex items-baseline gap-1.5 flex-wrap">
                              <span className="text-[13px] font-bold text-red-700 dark:text-red-300">
                                {rf.is_partial ? "부분 환불" : "환불"}
                              </span>
                              <span
                                className="px-1.5 py-0.5 rounded text-[10.5px] font-bold bg-white/70 dark:bg-zinc-900/60 text-red-700 dark:text-red-300"
                                title={
                                  byPg
                                    ? "PG(토스)에서 취소돼 실제 대금이 회원에게 돌아갔습니다."
                                    : "센터가 장부상 처리한 환불입니다. PG 대금은 따로 취소해야 합니다."
                                }
                              >
                                {byPg
                                  ? `${PG_LABEL[rf.provider ?? ""] ?? rf.provider ?? "PG"} 취소 · 대금 반환`
                                  : "센터 처리 · 장부만"}
                              </span>
                            </span>
                            <span className="shrink-0 text-[13.5px] font-bold text-red-700 dark:text-red-300">
                              -{rf.amount_won.toLocaleString()}원
                            </span>
                          </div>
                          <div className="mt-0.5 text-[12px] text-[#8C7A6B] dark:text-zinc-400">
                            {fmtPaidAt(rf.refunded_at)}
                            {rf.actor_name ? ` · ${rf.actor_name}` : ""}
                            {rf.reason ? ` · ${rf.reason}` : ""}
                          </div>
                        </div>
                      </div>
                    );
                  })}

                  {/* 이 결제에서 최종적으로 남은 금액 — 헷갈릴 여지를 없앤다 */}
                  <div className="flex items-baseline justify-between gap-2 pl-2.5 pr-3">
                    <span className="text-[12px] text-[#6B5D47] dark:text-zinc-400">
                      {refundedSum >= p.amount_won ? "전액 환불 · 실매출" : "환불 후 실매출"}
                    </span>
                    <span
                      className={`text-[13.5px] font-bold ${
                        p.amount_won - refundedSum <= 0
                          ? "text-[#A89B80]"
                          : "text-[#6B7B3A] dark:text-[#A8B87A]"
                      }`}
                    >
                      {Math.max(0, p.amount_won - refundedSum).toLocaleString()}원
                    </span>
                  </div>
                </div>
              )}

              {/* 인라인 수정 폼 */}
              {isEditing && (
                <div className="mt-2 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 bg-white dark:bg-zinc-950 p-3 space-y-2">
                  <div className="grid grid-cols-2 gap-2">
                    <label className="text-[12px] text-[#6B5D47] dark:text-zinc-400">
                      금액(원)
                      <input
                        type="number"
                        inputMode="numeric"
                        value={editAmount}
                        onChange={(e) => setEditAmount(e.target.value)}
                        className="mt-0.5 w-full px-2 py-1.5 rounded border border-[#E8E0D0] dark:border-zinc-700 bg-white dark:bg-zinc-900 text-[13px] text-[#2A251D] dark:text-zinc-100"
                      />
                    </label>
                    <label className="text-[12px] text-[#6B5D47] dark:text-zinc-400">
                      결제일
                      <input
                        type="date"
                        value={editPaidDate}
                        onChange={(e) => setEditPaidDate(e.target.value)}
                        className="mt-0.5 w-full px-2 py-1.5 rounded border border-[#E8E0D0] dark:border-zinc-700 bg-white dark:bg-zinc-900 text-[13px] text-[#2A251D] dark:text-zinc-100"
                      />
                    </label>
                    <label className="text-[12px] text-[#6B5D47] dark:text-zinc-400">
                      결제수단
                      <select
                        value={editMethod}
                        onChange={(e) => setEditMethod(e.target.value)}
                        className="mt-0.5 w-full px-2 py-1.5 rounded border border-[#E8E0D0] dark:border-zinc-700 bg-white dark:bg-zinc-900 text-[13px] text-[#2A251D] dark:text-zinc-100"
                      >
                        <option value="cash">현금</option>
                        <option value="card">카드</option>
                        <option value="transfer">계좌이체</option>
                        <option value="etc">기타</option>
                      </select>
                    </label>
                    {editMethod === "etc" && (
                      <label className="text-[12px] text-[#6B5D47] dark:text-zinc-400">
                        수단(직접입력)
                        <input
                          type="text"
                          value={editMethodCustom}
                          onChange={(e) => setEditMethodCustom(e.target.value)}
                          className="mt-0.5 w-full px-2 py-1.5 rounded border border-[#E8E0D0] dark:border-zinc-700 bg-white dark:bg-zinc-900 text-[13px] text-[#2A251D] dark:text-zinc-100"
                        />
                      </label>
                    )}
                  </div>
                  <label className="block text-[12px] text-[#6B5D47] dark:text-zinc-400">
                    메모
                    <input
                      type="text"
                      value={editNote}
                      onChange={(e) => setEditNote(e.target.value)}
                      className="mt-0.5 w-full px-2 py-1.5 rounded border border-[#E8E0D0] dark:border-zinc-700 bg-white dark:bg-zinc-900 text-[13px] text-[#2A251D] dark:text-zinc-100"
                    />
                  </label>
                  <div className="flex justify-end gap-1.5">
                    <button
                      onClick={cancelEdit}
                      disabled={busy}
                      className="px-3 py-1.5 rounded-lg text-[12px] font-semibold text-[#6B5D47] dark:text-zinc-300 bg-[#F0EAD9] dark:bg-zinc-800 disabled:opacity-50"
                    >
                      취소
                    </button>
                    <button
                      onClick={() => saveEdit(p.id)}
                      disabled={busy}
                      className="px-3 py-1.5 rounded-lg text-[12px] font-semibold text-white bg-[#6B7B3A] disabled:opacity-50"
                    >
                      {busy ? "저장 중…" : "저장"}
                    </button>
                  </div>
                </div>
              )}

              {/* 액션 버튼: 수정 / 환불
                  🚨 '삭제' 는 없앴다(2026-09-24). 결제 기록까지 통째로 지워 원장이 사라졌고,
                     환불이 이용권 회수까지 해주므로 존재 이유가 없다. */}
              {!isEditing && (canEdit || canRefund) && (
                <div className="mt-2 flex items-center gap-1.5">
                  {canEdit && (
                    <button
                      onClick={() => {
                        /* 상품이 연결된 결제는 '결제 수정' 창(발급창과 같은 금액 항목)으로 —
                           마일리지·할인까지 여기서 고친다. 상품 종류·기간은 상품 카드에서. */
                        if (p.pass_id || p.membership_id || p.rental_id) setEditDialogFor(p);
                        else startEdit(p); // 상품 링크 없는 수기 결제는 기존 인라인 수정
                      }}
                      disabled={busy}
                      className="px-2.5 py-1 rounded-lg text-[12px] font-semibold text-[#6B5D47] dark:text-zinc-300 bg-[#F0EAD9] dark:bg-zinc-800 disabled:opacity-50"
                    >
                      수정
                    </button>
                  )}
                  {/* 환불된 건은 '복원하기' — PG 결제는 원장 기준이 PG 라 제외 */}
                  {canRefund && isRefunded && !p.pg && (
                    <button
                      onClick={() => restoreRefund(p.id)}
                      disabled={busy}
                      className="px-2.5 py-1 rounded-lg text-[12px] font-semibold text-[#6B7B3A] dark:text-[#A8B87A] bg-[#6B7B3A]/12 dark:bg-[#6B7B3A]/25 disabled:opacity-50"
                    >
                      복원하기
                    </button>
                  )}
                  {canRefund && !isRefunded && !p.pg && (
                    <button
                      onClick={() => setRefundTarget(p.id)}
                      disabled={busy}
                      className="px-2.5 py-1 rounded-lg text-[12px] font-semibold text-[#B47B2A] bg-[#B47B2A]/10 dark:bg-amber-900/30 dark:text-amber-300 disabled:opacity-50"
                    >
                      환불
                    </button>
                  )}
                  {/* 🚨 PG 결제는 CRM 에서 환불하지 않는다 — 장부만 정리되고 돈은 PG 에 남는다 */}
                  {!isRefunded &&
                    !!p.pg &&
                    (() => {
                      const where = PG_CONSOLE_LABEL[p.pg!.provider] ?? "PG";
                      return (
                        <span
                          className="px-2.5 py-1 rounded-lg text-[12px] font-semibold text-[#8C8270] dark:text-zinc-400 bg-[#F0EAD9] dark:bg-zinc-800 cursor-help"
                          title={`온라인 결제는 ${where}에서 취소해야 대금이 실제로 돌아갑니다. 취소하면 이용권 회수까지 자동으로 처리됩니다.`}
                        >
                          환불은 {where}에서
                        </span>
                      );
                    })()}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {editDialogFor && (
        <PaymentEditDialog
          open
          productName={editDialogFor.product_name || "결제 건"}
          memberMileage={memberMileage}
          staffOptions={staffList}
          sellerName={editDialogFor.product_seller_name}
          busy={busyId === editDialogFor.id}
          error={editDialogError}
          initial={{
            // 정가 = 이 결제액 + 할인 + 마일리지 (price_won 은 이미 할인 후라 그대로 쓰면 할인이 두 번 빠진다)
            listPriceWon:
              (editDialogFor.amount_won ?? 0) +
              (editDialogFor.product_discount_won ?? 0) +
              (editDialogFor.mileage_used ?? 0),
            discountWon: editDialogFor.product_discount_won ?? 0,
            mileageUsed: editDialogFor.mileage_used ?? 0,
            vatIncluded: !!editDialogFor.product_vat_included,
            sellerMemberId: editDialogFor.product_seller_member_id ?? null,
            paidDate: editDialogFor.paid_at
              ? new Date(new Date(editDialogFor.paid_at).getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10)
              : "",
            method: editDialogFor.method || "card",
            methodCustom: editDialogFor.method_custom || "",
            note: editDialogFor.note || "",
          }}
          onClose={() => {
            setEditDialogFor(null);
            setEditDialogError("");
          }}
          onSubmit={(v) => void saveEditDialog(editDialogFor, v)}
        />
      )}

      <RefundDialog
        open={refundTarget != null}
        productName={payments.find((x) => x.id === refundTarget)?.product_name ?? "결제 건"}
        paidWon={payments.find((x) => x.id === refundTarget)?.amount_won ?? 0}
        mileageUsed={payments.find((x) => x.id === refundTarget)?.mileage_used ?? 0}
        busy={busyId === refundTarget}
        error={refundError}
        notice={[
          "결제내역에는 결제와 환불이 모두 기록으로 남습니다",
          "이용권이 회수되어 회원 보유에서 사라집니다",
          "락커 대여권이면 그 락커는 이전 상태로 돌아갑니다",
          "⚠️ 카드 대금은 자동으로 돌아가지 않습니다 — PG(토스)에서 따로 취소해 주세요",
        ]}
        onClose={() => {
          setRefundTarget(null);
          setRefundError("");
        }}
        onSubmit={(won, reason, restoreMileage) => {
          if (refundTarget != null) void refund(refundTarget, won, reason, restoreMileage);
        }}
      />
    </div>
  );
}

/* ─── 회원 변경 로그 (audit 이력) ────────────────────────────── */

interface AuditLog {
  id: number;
  action: string;
  entity_type: string;
  entity_id: number | null;
  actor_uid: string;
  actor_name: string | null;
  payload: unknown;
  created_at: string;
}

// 로그 라벨/요약은 공용 모듈(app/lib/crm-audit-format)로 통일 — actionLabel / summarizeAuditLog 사용.

function MemberLogsSection({
  memberId,
  staffList = [],
}: {
  memberId: number;
  staffList?: { id: number; display_name: string }[];
}) {
  const { getIdToken } = useAuth();
  const [logs, setLogs] = useState<AuditLog[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    (async () => {
      try {
        const token = await getIdToken();
        if (!token) throw new Error("로그인 정보를 확인할 수 없습니다");
        const res = await fetch(`/api/crm/members/${memberId}/logs`, {
          headers: { authorization: `Bearer ${token}` },
          cache: "no-store",
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data?.error || "조회 실패");
        setLogs(data.logs ?? []);
      } catch (e) {
        setError(e instanceof Error ? e.message : "네트워크 오류");
      } finally {
        setLoading(false);
      }
    })();
  }, [memberId, getIdToken]);

  if (loading) {
    return <div className="py-8 text-center text-[13px] text-[#8C8270]">불러오는 중…</div>;
  }
  if (error) {
    return (
      <div className="px-3 py-2 rounded-lg bg-red-50 dark:bg-red-950/40 text-[13px] text-red-700 dark:text-red-300">
        {error}
      </div>
    );
  }
  if (logs.length === 0) {
    return (
      <div className="px-4 py-10 text-center text-[13px] text-[#8C8270] border border-dashed border-[#E8E0D0] dark:border-zinc-700 rounded-xl">
        아직 기록된 변경 이력이 없습니다.
      </div>
    );
  }

  const nameOf = (id: unknown): string => {
    const n = Number(id);
    return staffList.find((s) => s.id === n)?.display_name ?? (n ? `직원 #${n}` : "없음");
  };

  return (
    <div className="space-y-2">
      <div className="text-[11.5px] text-[#8C8270]">최근 {logs.length}건 · 최신순</div>
      <ul className="rounded-xl border border-[#E8E0D0] dark:border-zinc-800 bg-[#FEFCF7] dark:bg-zinc-900 overflow-hidden divide-y divide-[#E8E0D0]/70 dark:divide-zinc-800">
        {logs.map((l) => {
          const summary = summarizeAuditLog(l.action, l.payload, nameOf);
          return (
            <li key={l.id} className="px-4 py-2.5">
              <div className="flex items-baseline justify-between gap-2">
                <div className="min-w-0 flex items-baseline gap-2 flex-wrap">
                  <span className="px-2 py-0.5 rounded text-[11px] font-semibold bg-[#6B7B3A]/10 text-[#6B7B3A] dark:bg-[#6B7B3A]/25 dark:text-[#A8B87A] shrink-0">
                    {actionLabel(l.action)}
                  </span>
                  {summary && (
                    <span className="text-[12.5px] text-[#3A342A] dark:text-zinc-200">{summary}</span>
                  )}
                </div>
                <span className="text-[11px] text-[#A89B80] shrink-0 whitespace-nowrap">
                  {formatLogTime(l.created_at)}
                </span>
              </div>
              <div className="mt-0.5 text-[11px] text-[#A89B80]">{l.actor_name ?? "—"}</div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function formatLogTime(iso: string): string {
  try {
    const d = new Date(iso);
    const k = new Date(d.getTime() + 9 * 3600 * 1000);
    return `${k.getUTCFullYear()}-${String(k.getUTCMonth() + 1).padStart(2, "0")}-${String(k.getUTCDate()).padStart(2, "0")} ${String(k.getUTCHours()).padStart(2, "0")}:${String(k.getUTCMinutes()).padStart(2, "0")}`;
  } catch {
    return iso;
  }
}

/**
 * 인라인 수정 가능한 정보 카드. 필드별 hover 시 '수정' 노출, 클릭하면 인풋으로 전환.
 * 삭제는 없음 (메모 UX 를 정보 필드에 확장 · 사용자 요청).
 */
/**
 * 회원 상세 헤더(사진 옆) 인라인 편집.
 * 표시 텍스트 오른쪽에 연필 아이콘 → 클릭 시 입력창 + 저장/취소 노출.
 * 권한 없으면 연필 자체가 안 보임.
 */
function HeaderInlineEdit({
  memberId,
  field,
  value,
  placeholder,
  inputMode,
  numeric,
  formatDisplay,
  canEdit,
  onSaved,
  className,
}: {
  memberId: number;
  field: "phone" | "attendance_no";
  value: string | null;
  placeholder: string;
  inputMode?: "tel" | "numeric" | "text";
  numeric?: boolean;
  formatDisplay?: (v: string | null) => string;
  canEdit: boolean;
  onSaved: () => void;
  className?: string;
}) {
  const { getIdToken } = useAuth();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<string>(value ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setDraft(value ?? "");
  }, [value]);

  const displayText = formatDisplay ? formatDisplay(value) : value ? String(value) : placeholder;
  const isEmpty = !value;

  const save = async () => {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      const token = await getIdToken();
      let raw = draft.trim();
      if (numeric) raw = raw.replace(/\D+/g, "");
      const res = await fetch(`/api/crm/members/${memberId}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ [field]: raw }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "수정 실패");
      setEditing(false);
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setSaving(false);
    }
  };

  if (editing) {
    return (
      <span className="inline-flex items-center gap-1.5">
        <input
          type="text"
          inputMode={inputMode}
          autoFocus
          className="min-w-[110px] max-w-[180px] px-2 py-1 rounded-md border border-[#6B7B3A] bg-white dark:bg-zinc-900 text-[13.5px] text-[#2A251D] dark:text-zinc-100 focus:outline-none"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") save();
            if (e.key === "Escape") {
              setDraft(value ?? "");
              setEditing(false);
              setError("");
            }
          }}
        />
        <button
          type="button"
          onClick={save}
          disabled={saving}
          className="px-2 py-1 rounded-md bg-[#6B7B3A] disabled:opacity-60 text-white text-[11.5px] font-semibold hover:bg-[#5a6932]"
        >
          {saving ? "저장중" : "저장"}
        </button>
        <button
          type="button"
          onClick={() => {
            setDraft(value ?? "");
            setEditing(false);
            setError("");
          }}
          className="text-[11.5px] text-[#8C8270] hover:underline"
        >
          취소
        </button>
        {error && <span className="text-[11px] text-red-600 ml-1">{error}</span>}
      </span>
    );
  }

  return (
    <span className={`inline-flex items-center gap-1 ${className ?? ""}`}>
      <span className={isEmpty ? "text-[#A89B80] font-normal" : ""}>{displayText}</span>
      {canEdit && (
        <button
          type="button"
          onClick={() => setEditing(true)}
          className="inline-flex items-center justify-center w-5 h-5 rounded-md text-[#A89B80] hover:text-[#6B7B3A] hover:bg-[#F5F0E5] dark:hover:bg-zinc-800"
          aria-label="수정"
          title="수정"
        >
          <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
          </svg>
        </button>
      )}
    </span>
  );
}

function EditableInfoCard({
  memberId,
  field,
  label,
  value,
  type,
  options,
  suffix,
  formatDisplay,
  canEdit = true,
  onSaved,
}: {
  memberId: number;
  field: string;
  label: string;
  value: string | number | boolean | null;
  type: "text" | "date" | "number" | "select" | "bool" | "birth";
  options?: { v: string; l: string }[];
  suffix?: string;
  formatDisplay?: (v: string | number | boolean | null) => string;
  canEdit?: boolean;
  onSaved: () => void;
}) {
  const { getIdToken } = useAuth();
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState<string | boolean>(() => {
    if (type === "bool") return !!value;
    return value === null || value === undefined ? "" : String(value);
  });
  const [error, setError] = useState("");

  useEffect(() => {
    if (type === "bool") setDraft(!!value);
    else setDraft(value === null || value === undefined ? "" : String(value));
  }, [value, type]);

  const displayValue = (() => {
    if (formatDisplay) return formatDisplay(value);
    if (type === "bool") return value ? "동의" : "미동의";
    if (value === null || value === undefined || value === "") return "—";
    if (type === "number" && typeof value === "number") {
      return `${value.toLocaleString()}${suffix ?? ""}`;
    }
    return String(value) + (suffix ?? "");
  })();

  const save = async () => {
    setSaving(true);
    setError("");
    try {
      const token = await getIdToken();
      const payload: Record<string, unknown> = {};
      if (type === "bool") payload[field] = draft as boolean;
      else if (type === "number") {
        const n = Number(draft);
        if (!Number.isFinite(n) || n < 0) {
          setError("숫자를 확인해 주세요");
          setSaving(false);
          return;
        }
        payload[field] = n;
      } else {
        const text = (draft as string).trim();
        if ((field === "name" || field === "phone") && !text) {
          setError(`${label}을 입력해 주세요`);
          setSaving(false);
          return;
        }
        payload[field] = text || null;
      }
      const res = await fetch(`/api/crm/members/${memberId}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "수정 실패");
      setEditing(false);
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="group px-3 py-2 rounded-lg bg-white/60 dark:bg-zinc-950/40 border border-[#E8E0D0]/50 dark:border-zinc-800/60 hover:border-[#6B7B3A]/40 transition-colors">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[11px] text-[#A89B80] dark:text-zinc-500">{label}</span>
        {!editing && canEdit && (
          <button
            type="button"
            onClick={() => setEditing(true)}
            className="text-[11px] text-[#6B7B3A] dark:text-[#A8B87A] hover:underline opacity-0 group-hover:opacity-100 transition-opacity"
          >
            수정
          </button>
        )}
      </div>
      {editing ? (
        <div className="mt-1 space-y-1.5">
          {type === "text" && (
            <input
              type="text"
              value={draft as string}
              onChange={(e) => setDraft(e.target.value)}
              className={crmInputClass}
              autoFocus
            />
          )}
          {type === "date" && (
            <input
              type="date"
              value={draft as string}
              onChange={(e) => setDraft(e.target.value)}
              className={crmInputClass}
              autoFocus
            />
          )}
          {/* 생년월일 — 숫자 키패드로 년(4)→월(2)→일(2) 자동 이동 입력 */}
          {type === "birth" && (
            <BirthDateInput
              value={(draft as string) || ""}
              onChange={(v) => setDraft(v)}
              autoFocus
            />
          )}
          {type === "number" && (
            <div className="flex items-center gap-1">
              <input
                type="number"
                min={0}
                value={draft as string}
                onChange={(e) => setDraft(e.target.value)}
                className={crmInputClass}
                autoFocus
              />
              {suffix && <span className="text-[12px] text-[#8C8270]">{suffix}</span>}
            </div>
          )}
          {type === "select" && (
            <select
              value={draft as string}
              onChange={(e) => setDraft(e.target.value)}
              className={crmInputClass}
              autoFocus
            >
              <option value="">선택</option>
              {(options ?? []).map((o) => (
                <option key={o.v} value={o.v}>
                  {o.l}
                </option>
              ))}
            </select>
          )}
          {type === "bool" && (
            <label className="flex items-center gap-2 text-[13px] text-[#3A342A] dark:text-zinc-200">
              <input
                type="checkbox"
                checked={draft as boolean}
                onChange={(e) => setDraft(e.target.checked)}
                className="w-4 h-4 accent-[#6B7B3A]"
              />
              동의
            </label>
          )}
          {error && (
            <div className="text-[11px] text-red-600">{error}</div>
          )}
          <div className="flex gap-1.5">
            <button
              onClick={save}
              disabled={saving}
              className="px-3 py-1 rounded-lg bg-[#6B7B3A] text-white text-[11.5px] font-semibold hover:bg-[#5a6932] disabled:opacity-60"
            >
              {saving ? "…" : "저장"}
            </button>
            <button
              onClick={() => {
                setEditing(false);
                setError("");
                if (type === "bool") setDraft(!!value);
                else setDraft(value === null || value === undefined ? "" : String(value));
              }}
              disabled={saving}
              className="px-3 py-1 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 text-[11.5px] text-[#6B5D47] dark:text-zinc-400 hover:bg-[#F5F0E5]"
            >
              취소
            </button>
          </div>
        </div>
      ) : (
        <div className="mt-0.5 text-[13px] text-[#2A251D] dark:text-zinc-100 font-medium break-words">
          {displayValue}
        </div>
      )}
    </div>
  );
}

/**
 * 마일리지 카드 — [수정] 을 누르면 숫자를 입력하고 [추가하기] / [차감하기] 로 증감 조정.
 * 절대값 덮어쓰기가 아니라 서버(POST /api/crm/members/[id]/mileage)에서 현재 잔액에 delta 를 적용해
 * 회원앱 마일리지 내역(crm_member_mileage_logs)에도 남는다.
 */
function MileageAdjustCard({
  memberId,
  value,
  canEdit = true,
  onSaved,
}: {
  memberId: number;
  value: number | null;
  canEdit?: boolean;
  onSaved: () => void;
}) {
  const { getIdToken } = useAuth();
  const [editing, setEditing] = useState(false);
  const [amount, setAmount] = useState("");
  const [saving, setSaving] = useState<"add" | "sub" | "set" | null>(null);
  const [error, setError] = useState("");

  const current = Math.max(0, Math.floor(Number(value ?? 0)));
  const n = Math.max(0, Math.floor(Number(amount.replace(/[^\d]/g, "")) || 0));

  // mode: add=입력값만큼 추가 / sub=차감 / set=입력한 숫자로 보유 마일리지를 변경(차이를 delta 로 반영)
  const apply = async (mode: "add" | "sub" | "set") => {
    if (!amount.trim()) {
      setError("마일리지를 입력해 주세요");
      return;
    }
    if (n <= 0 && mode !== "set") {
      setError("조정할 마일리지를 입력해 주세요");
      return;
    }
    if (mode === "sub" && n > current) {
      setError(`보유 ${current.toLocaleString()}P 보다 많이 차감할 수 없어요`);
      return;
    }
    const delta = mode === "add" ? n : mode === "sub" ? -n : n - current;
    if (delta === 0) {
      setError("현재 마일리지와 같아요");
      return;
    }
    setSaving(mode);
    setError("");
    try {
      const token = await getIdToken();
      const res = await fetch(`/api/crm/members/${memberId}/mileage`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ delta }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "수정 실패");
      setAmount("");
      setEditing(false);
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setSaving(null);
    }
  };

  return (
    <div className="group px-3 py-2 rounded-lg bg-white/60 dark:bg-zinc-950/40 border border-[#E8E0D0]/50 dark:border-zinc-800/60 hover:border-[#6B7B3A]/40 transition-colors">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[11px] text-[#A89B80] dark:text-zinc-500">마일리지</span>
        {!editing && canEdit && (
          <button
            type="button"
            onClick={() => setEditing(true)}
            className="text-[11px] text-[#6B7B3A] dark:text-[#A8B87A] hover:underline opacity-0 group-hover:opacity-100 transition-opacity"
          >
            수정
          </button>
        )}
      </div>
      <div className="mt-0.5 text-[13px] text-[#2A251D] dark:text-zinc-100 font-medium break-words">
        {current.toLocaleString()}P
      </div>
      {editing && (
        <div className="mt-1.5 space-y-1.5">
          <div className="flex items-center gap-1">
            <input
              type="text"
              inputMode="numeric"
              value={amount ? n.toLocaleString() : ""}
              onChange={(e) => {
                setAmount(e.target.value);
                setError("");
              }}
              placeholder="0"
              className={crmInputClass}
              autoFocus
            />
            <span className="text-[12px] text-[#8C8270]">P</span>
          </div>
          {amount.trim() !== "" && (
            <div className="text-[11px] text-[#8C8270] dark:text-zinc-500">
              추가 {(current + n).toLocaleString()}P · 차감 {Math.max(0, current - n).toLocaleString()}P · 수정 {n.toLocaleString()}P
            </div>
          )}
          {error && <div className="text-[11px] text-red-600">{error}</div>}
          <div className="flex flex-wrap gap-1.5">
            <button
              type="button"
              onClick={() => apply("add")}
              disabled={saving !== null}
              className="px-3 py-1 rounded-lg bg-[#6B7B3A] text-white text-[11.5px] font-semibold hover:bg-[#5a6932] disabled:opacity-60"
            >
              {saving === "add" ? "…" : "추가"}
            </button>
            <button
              type="button"
              onClick={() => apply("sub")}
              disabled={saving !== null}
              className="px-3 py-1 rounded-lg bg-[#B47B2A] text-white text-[11.5px] font-semibold hover:bg-[#9c682a] disabled:opacity-60"
            >
              {saving === "sub" ? "…" : "차감"}
            </button>
            <button
              type="button"
              onClick={() => apply("set")}
              disabled={saving !== null}
              title="입력한 숫자로 보유 마일리지를 변경해요"
              className="px-3 py-1 rounded-lg border border-[#6B7B3A] text-[#6B7B3A] dark:text-[#A8B87A] text-[11.5px] font-semibold hover:bg-[#6B7B3A]/10 disabled:opacity-60"
            >
              {saving === "set" ? "…" : "수정"}
            </button>
            <button
              type="button"
              onClick={() => {
                setEditing(false);
                setAmount("");
                setError("");
              }}
              disabled={saving !== null}
              className="px-3 py-1 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 text-[11.5px] text-[#6B5D47] dark:text-zinc-400 hover:bg-[#F5F0E5]"
            >
              닫기
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** 마일리지 내역 칩 색 — 출석 적립=초록 / 퇴실 적립=주황 / 사용(차감)=빨강 */
function mileageChipClass(reason: string, delta: number): string {
  if (delta < 0) return "bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-300";
  if (reason === "checkout") return "bg-[#B47B2A]/12 text-[#8a5c1f] dark:bg-[#B47B2A]/25 dark:text-amber-300";
  return "bg-[#6B7B3A]/10 text-[#4d5a29] dark:bg-[#6B7B3A]/25 dark:text-[#A8B87A]";
}

/* ─── 마일리지 탭 — 적립·사용·센터 지급 전체 기록 ───────── */
interface MileageEntry {
  id: string;
  delta: number;
  reason: string;
  label: string;
  at: string;
  balanceAfter: number | null;
  by: string | null;
  memo: string | null;
}

function MemberMileageSection({ memberId, reloadKey }: { memberId: number; reloadKey: number }) {
  const { getIdToken } = useAuth();
  const [data, setData] = useState<{
    balance: number;
    earned: number;
    used: number;
    entries: MileageEntry[];
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    (async () => {
      setLoading(true);
      try {
        const token = await getIdToken();
        if (!token) return;
        const res = await fetch(`/api/crm/members/${memberId}/mileage-history`, {
          headers: { authorization: `Bearer ${token}` },
          cache: "no-store",
        });
        const d = await res.json();
        if (!alive) return;
        if (!res.ok) throw new Error(d?.error || "조회 실패");
        setData(d);
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : "네트워크 오류");
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [memberId, getIdToken, reloadKey]);

  const [filter, setFilter] = useState<"all" | "earn" | "use">("all");

  if (loading) return <div className="text-[13px] text-[#8C8270] py-6 text-center">불러오는 중…</div>;
  if (error)
    return (
      <div className="px-3 py-2 rounded-lg bg-red-50 dark:bg-red-950/40 text-[13px] text-red-700 dark:text-red-300">
        {error}
      </div>
    );
  if (!data) return null;

  const shown = data.entries.filter((e) =>
    filter === "all" ? true : filter === "earn" ? e.delta > 0 : e.delta < 0
  );

  return (
    <div className="space-y-4">
      <section className="grid grid-cols-3 gap-2">
        <div className="px-4 py-3 rounded-xl border border-[#E4D9C6] dark:border-zinc-800 bg-white/80 dark:bg-zinc-900">
          <div className="text-[12px] text-[#8C8270] dark:text-zinc-500">현재 보유</div>
          <div className="mt-0.5 text-[20px] font-extrabold text-[#6B7B3A] dark:text-[#A8B87A] tabular-nums">
            {data.balance.toLocaleString()}P
          </div>
        </div>
        <div className="px-4 py-3 rounded-xl border border-[#E4D9C6] dark:border-zinc-800 bg-white/80 dark:bg-zinc-900">
          <div className="text-[12px] text-[#8C8270] dark:text-zinc-500">총 적립</div>
          <div className="mt-0.5 text-[20px] font-bold text-[#3A342A] dark:text-zinc-100 tabular-nums">
            +{data.earned.toLocaleString()}P
          </div>
        </div>
        <div className="px-4 py-3 rounded-xl border border-[#E4D9C6] dark:border-zinc-800 bg-white/80 dark:bg-zinc-900">
          <div className="text-[12px] text-[#8C8270] dark:text-zinc-500">총 사용</div>
          <div className="mt-0.5 text-[20px] font-bold text-[#B47B2A] dark:text-amber-300 tabular-nums">
            −{data.used.toLocaleString()}P
          </div>
        </div>
      </section>

      <div>
        <div className="mb-2 flex items-center justify-between gap-2 flex-wrap">
          <div className="text-[12.5px] font-semibold text-[#2A251D] dark:text-zinc-100">
            마일리지 내역 ({shown.length}건, 최신순)
          </div>
          <div className="inline-flex rounded-lg border border-[#E8E0D0] dark:border-zinc-700 overflow-hidden">
            {([["all", "전체"], ["earn", "적립"], ["use", "사용"]] as const).map(([k, label]) => (
              <button
                key={k}
                type="button"
                onClick={() => setFilter(k)}
                className={`px-3 py-1 text-[12px] font-medium ${
                  filter === k
                    ? "bg-[#6B7B3A] text-white"
                    : "bg-[#FEFCF7] dark:bg-zinc-900 text-[#6B5D47] dark:text-zinc-400"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        {shown.length === 0 ? (
          <div className="px-4 py-8 text-center text-[13px] text-[#8C8270] border border-dashed border-[#E8E0D0] dark:border-zinc-700 rounded-xl">
            마일리지 기록이 없습니다.
          </div>
        ) : (
          <ul className="rounded-xl border border-[#E8E0D0] dark:border-zinc-800 bg-[#FEFCF7] dark:bg-zinc-900 overflow-hidden divide-y divide-[#E8E0D0]/70 dark:divide-zinc-800 max-h-[560px] overflow-y-auto">
            {shown.map((e) => {
              const d = new Date(e.at);
              const k = new Date(d.getTime() + 9 * 3600 * 1000);
              const dateStr = `${k.getUTCFullYear()}-${String(k.getUTCMonth() + 1).padStart(2, "0")}-${String(k.getUTCDate()).padStart(2, "0")} (${DOW_KO[k.getUTCDay()]})`;
              const hm = `${String(k.getUTCHours()).padStart(2, "0")}:${String(k.getUTCMinutes()).padStart(2, "0")}`;
              const plus = e.delta > 0;
              return (
                <li key={e.id} className="px-4 py-2.5">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className={`px-1.5 py-0.5 rounded text-[10.5px] font-semibold ${mileageChipClass(
                          e.reason,
                          e.delta
                        )}`}
                      >
                        {e.label}
                      </span>
                      <span className="text-[12.5px] text-[#6B5D47] dark:text-zinc-400">
                        {dateStr} {hm}
                      </span>
                    </div>
                    <div className="flex items-baseline gap-2 shrink-0">
                      <span
                        className={`text-[14px] font-bold tabular-nums ${
                          plus ? "text-[#6B7B3A] dark:text-[#A8B87A]" : "text-[#C0392B] dark:text-red-300"
                        }`}
                      >
                        {plus ? "+" : "−"}
                        {Math.abs(e.delta).toLocaleString()}P
                      </span>
                      {e.balanceAfter != null && (
                        <span className="text-[11.5px] text-[#A89B80] tabular-nums">
                          잔여 {e.balanceAfter.toLocaleString()}P
                        </span>
                      )}
                    </div>
                  </div>
                  {(() => {
                    // 센터(직원)가 손으로 넣고 뺀 건은 누가 했는지 분명히 남긴다
                    const manual = e.reason === "center_add" || e.reason === "center_deduct" || e.reason === "adjust";
                    const who = manual
                      ? `${e.by ? `${e.by} ` : ""}직원이 ${plus ? "지급" : "차감"}`
                      : e.by
                        ? `처리: ${e.by}`
                        : "";
                    const line = [who, e.memo ?? ""].filter(Boolean).join(" · ");
                    return line ? (
                      <div className="mt-0.5 text-[11.5px] text-[#8C8270] dark:text-zinc-500">{line}</div>
                    ) : null;
                  })()}
                </li>
              );
            })}
          </ul>
        )}
        <p className="mt-2 text-[11px] text-[#A89B80]">
          최근 300건까지 표시돼요. 출석 적립은 출석 기록에서, 나머지는 마일리지 원장에서 가져옵니다.
        </p>
        {data.earned - data.used !== data.balance && (
          <p className="mt-1 text-[11px] text-[#B47B2A] dark:text-amber-300">
            기록 합계({(data.earned - data.used).toLocaleString()}P)와 현재 보유(
            {data.balance.toLocaleString()}P)가 달라요 — 기존 데이터 이관 전 적립분은 기록이 남아 있지
            않을 수 있어요.
          </p>
        )}
      </div>
    </div>
  );
}

// 콤마로 구분된 보유 상품 문자열을 개별 항목으로 분리 (괄호 안 콤마는 무시)
function splitTopLevel(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of text) {
    if (ch === "(") depth += 1;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    if (ch === "," && depth === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

// "이름 (2026. 4. 13. ~ 2026. 7. 12.)" → { name, period }
function splitNamePeriod(s: string): { name: string; period: string | null } {
  const m = s.match(/^(.*?)\s*\(([^()]*~[^()]*)\)\s*$/);
  if (m) return { name: m[1].trim(), period: m[2].replace(/\s+/g, " ").trim() };
  return { name: s.trim(), period: null };
}

const SNAP_STYLE: Record<string, string> = {
  회원권: "border-[#6B7B3A]/40 bg-[#6B7B3A]/10 text-[#6B7B3A] dark:text-[#A8B87A]",
  수강권: "border-[#B47B2A]/40 bg-[#B47B2A]/10 text-[#B47B2A] dark:text-amber-300",
  대여권: "border-[#3E7C8C]/40 bg-[#3E7C8C]/10 text-[#3E7C8C] dark:text-cyan-300",
  락커: "border-[#8B6BB1]/40 bg-[#8B6BB1]/10 text-[#8B6BB1] dark:text-purple-300",
};

/**
 * '현재 보유' 카드 정렬 — **예정(아직 시작 전) 카드를 맨 뒤로** 보낸다.
 * 상품 종류별로 렌더하다 보니 예정/현재가 섞여 보여서(윤다희 회원 사례),
 * 지금 쓰고 있는 것부터 보이도록 자식 순서만 바꾼다. 같은 그룹 안의 순서는 유지(안정 정렬).
 */
function ScheduledLast({ children, className }: { children: React.ReactNode; className?: string }) {
  const items = Children.toArray(children).filter(Boolean);
  const isScheduled = (c: unknown) =>
    isValidElement(c) && (c.props as { holdState?: string | null }).holdState === "scheduled";
  return (
    <div className={className}>
      {[...items.filter((c) => !isScheduled(c)), ...items.filter(isScheduled)]}
    </div>
  );
}

type HoldingChipState = "hold" | "hold_scheduled" | "scheduled" | "imminent" | null;
type HoldPause = {
  pass_id: number | null;
  membership_id: number | null;
  rental_id: number | null;
  start_date: string;
  end_date: string;
  status: string;
};

/**
 * 회원 상세 상품 카드 칩 판정 — 상단 '현재 보유'(SnapHoldingCard)와
 * 아래 '회원권 · 대여권 · 락커' 목록(UsageCard)이 함께 쓴다.
 * 🚨 두 곳이 따로 판정하다 [임박] 이 위쪽 회원권에만 붙었던 적이 있어 한 함수로 모았다.
 *  - hold           = 오늘(KST)이 홀딩 기간 안 → [홀딩]  (is_paused 플래그가 아니라 crm_pauses 기간 기준)
 *  - hold_scheduled = 홀딩이 잡혀 있으나 아직 시작 전 → [홀딩예정]
 *  - scheduled      = 홀딩과 무관하게 상품 자체가 아직 시작 전 → [예정]
 *  - imminent       = 사용 중인데 7일 이내 만료 → [임박]. 무기한(9999-12-31) 제외
 */
function holdingChipState(
  pauses: HoldPause[],
  kind: "membership" | "pass" | "rental",
  id: number | null | undefined,
  startDate: string | null | undefined,
  expiresAt?: string | null
): HoldingChipState {
  // 오늘(KST) 기준. UTC 로 하면 한국 자정~오전9시 사이 판정이 하루 어긋난다.
  const today = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  const in7d = new Date(Date.now() + 9 * 3600 * 1000 + 7 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  if (id) {
    const field = kind === "membership" ? "membership_id" : kind === "pass" ? "pass_id" : "rental_id";
    const ps = pauses.filter((p) => p.status === "active" && p[field] === id);
    if (ps.some((p) => p.start_date <= today && today <= p.end_date)) return "hold";
    if (ps.some((p) => p.start_date > today)) return "hold_scheduled";
  }
  if (startDate && startDate > today) return "scheduled";
  if (expiresAt && expiresAt !== "9999-12-31" && expiresAt >= today && expiresAt <= in7d) return "imminent";
  return null;
}

function SnapHoldingCard({
  tag,
  name,
  period,
  lockerUnassigned,
  holdState,
  onClick,
}: {
  tag: string;
  name: string;
  period: string | null;
  lockerUnassigned?: boolean;
  // 홀딩 칩: hold=현재 홀딩([홀딩]빨강) / hold_scheduled=홀딩 시작 전([홀딩예정]주황) / scheduled=상품 미시작([예정]파랑) / imminent=7일 이내 만료([임박]빨강)
  holdState?: HoldingChipState;
  onClick?: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`inline-flex flex-col text-left rounded-lg border px-2.5 py-1.5 leading-tight hover:brightness-95 ${
        SNAP_STYLE[tag] ?? "border-[#E8E0D0] bg-[#F5F0E5] text-[#8C8270]"
      }`}
    >
      <span className="flex items-center gap-1">
        {holdState === "hold" && (
          <span className="px-1.5 py-0.5 rounded-full bg-red-500/15 text-red-600 dark:text-red-400 text-[9.5px] font-bold">
            홀딩
          </span>
        )}
        {holdState === "hold_scheduled" && (
          <span className="px-1.5 py-0.5 rounded-full bg-[#B47B2A]/15 text-[#B47B2A] dark:text-amber-300 text-[9.5px] font-bold">
            홀딩예정
          </span>
        )}
        {holdState === "scheduled" && (
          <span className="px-1.5 py-0.5 rounded-full bg-sky-500/15 text-sky-600 dark:text-sky-400 text-[9.5px] font-bold">
            예정
          </span>
        )}
        {holdState === "imminent" && (
          <span className="px-1.5 py-0.5 rounded-full bg-red-500/15 text-red-600 dark:text-red-400 text-[9.5px] font-bold">
            임박
          </span>
        )}
        <span className="text-[9.5px] font-bold uppercase tracking-wide opacity-80">{tag}</span>
      </span>
      <span className="flex items-center gap-1 text-[12.5px] font-semibold text-[#2A251D] dark:text-zinc-100">
        {name}
        {lockerUnassigned && (
          <span className="px-1.5 py-0.5 rounded-full bg-red-500/12 text-red-600 dark:text-red-400 text-[9.5px] font-bold">
            미배정
          </span>
        )}
      </span>
      {period && <span className="text-[10.5px] text-[#A89B80] dark:text-zinc-500">{period}</span>}
    </button>
  );
}

function holdingCards(
  tag: string,
  text: string | null,
  onSelect?: (tag: string, name: string, period: string | null) => void
) {
  if (!text) return null;
  return splitTopLevel(text).map((chunk, i) => {
    const { name, period } = splitNamePeriod(chunk);
    return (
      <SnapHoldingCard
        key={`${tag}-${i}`}
        tag={tag}
        name={name}
        period={period}
        onClick={onSelect ? () => onSelect(tag, name, period) : undefined}
      />
    );
  });
}

interface MemberLocker {
  id: number;
  zone_id: number;
  zone_name: string;
  number: number | string;
  start_date: string | null;
  expires_at: string | null;
  password: string | null;
  memo: string | null;
}
interface LockerMoveTarget {
  id: number;
  zone_id: number;
  zone_name: string;
  number: number | string;
}

/** 회원 상세 '현재 보유' 락커 상세 — 락커 결제(락커만)·위치, 수정 시 락커 이동 */
function LockerDetailModal({
  open,
  memberId,
  onClose,
  onSaved,
}: {
  open: boolean;
  memberId: number;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { getIdToken } = useAuth();
  const [lockers, setLockers] = useState<MemberLocker[]>([]);
  const [payment, setPayment] = useState<{ total_won: number; last_at: string | null; count: number }>({
    total_won: 0,
    last_at: null,
    count: 0,
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  // 이동 편집 — 구역 선택 → 배치도에서 빈 락커 선택
  const [editId, setEditId] = useState<number | null>(null);
  const [moveZones, setMoveZones] = useState<{ zone_number: number; name: string }[]>([]);
  const [movePickedZone, setMovePickedZone] = useState<number | "">("");
  const [movePickerOpen, setMovePickerOpen] = useState(false);
  const [targetId, setTargetId] = useState<number | "">("");
  const [targetLabel, setTargetLabel] = useState("");
  const [moving, setMoving] = useState(false);
  // 비밀번호 수정
  const [pwEditId, setPwEditId] = useState<number | null>(null);
  const [pwValue, setPwValue] = useState("");
  const [savingPw, setSavingPw] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const token = await getIdToken();
      const res = await fetch(`/api/crm/lockers/of-member?member_id=${memberId}`, {
        headers: { authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "조회 실패");
      setLockers(data.lockers ?? []);
      setPayment(data.payment ?? { total_won: 0, last_at: null, count: 0 });
    } catch (e) {
      setError(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setLoading(false);
    }
  }, [getIdToken, memberId]);

  useEffect(() => {
    if (!open) return;
    setEditId(null);
    setTargetId("");
    load();
  }, [open, load]);

  const startMove = async (lockerId: number) => {
    setEditId(lockerId);
    setTargetId("");
    setTargetLabel("");
    setMovePickedZone("");
    setError("");
    try {
      const token = await getIdToken();
      const headers = { authorization: `Bearer ${token}` };
      // 빈 락커가 있는 구역만 노출 (이동 가능한 락커가 없는 구역은 숨김)
      const [zRes, vRes] = await Promise.all([
        fetch("/api/crm/lockers/zones", { headers, cache: "no-store" }),
        fetch("/api/crm/lockers/vacant", { headers, cache: "no-store" }),
      ]);
      const allZones: { zone_number: number; name: string }[] = zRes.ok ? (await zRes.json()).zones ?? [] : [];
      const vacant: { zone_number: number | null }[] = vRes.ok ? (await vRes.json()).lockers ?? [] : [];
      const vacantZoneNums = new Set(vacant.map((v) => v.zone_number).filter((n): n is number => n != null));
      setMoveZones(allZones.filter((z) => vacantZoneNums.has(z.zone_number)));
    } catch {
      /* ignore */
    }
  };

  const move = async () => {
    if (!editId || !targetId || moving) return;
    setMoving(true);
    setError("");
    try {
      const token = await getIdToken();
      const res = await fetch(`/api/crm/lockers/${editId}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ action: "move", to_locker_id: Number(targetId) }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "이동 실패");
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : "네트워크 오류");
      setMoving(false);
    }
  };

  const startPwEdit = (l: MemberLocker) => {
    setPwEditId(l.id);
    setPwValue(l.password ?? "");
    setEditId(null);
    setError("");
  };
  const savePassword = async () => {
    if (!pwEditId || savingPw) return;
    setSavingPw(true);
    setError("");
    try {
      const token = await getIdToken();
      const res = await fetch(`/api/crm/lockers/${pwEditId}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ action: "update", password: pwValue }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "비밀번호 수정 실패");
      setPwEditId(null);
      await load();
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setSavingPw(false);
    }
  };

  return (
    <CrmModal open={open} onClose={onClose} title="락커 상세" size="lg">
      {loading ? (
        <div className="py-6 text-center text-[13px] text-[#8C8270]">불러오는 중…</div>
      ) : lockers.length === 0 ? (
        <div className="py-6 text-center text-[13px] text-[#8C8270]">배정된 락커가 없습니다.</div>
      ) : (
        <div className="space-y-4">
          {lockers.map((l) => (
            <div
              key={l.id}
              className="rounded-2xl border border-[#E8E0D0] dark:border-zinc-800 bg-[#FBF7EB]/50 dark:bg-zinc-900/40 px-4 py-3"
            >
              <div className="text-[15px] font-bold text-[#2A251D] dark:text-zinc-100">
                {l.zone_name} · {l.number}번
              </div>
              <DetailGrid
                rows={[
                  ["이용 기간", fmtPeriod(l.start_date, l.expires_at)],
                  ["락커 대여료", `${formatWon(payment.total_won)}원`],
                  ["마지막 구매일", payment.last_at ?? "—"],
                  ...(l.password ? [["비밀번호", l.password] as [string, string]] : []),
                  ...(l.memo ? [["메모", l.memo] as [string, string]] : []),
                ]}
              />

              {editId === l.id ? (
                <div className="mt-3 rounded-xl border-2 border-[#6B7B3A]/40 bg-white dark:bg-zinc-900 p-3 space-y-2.5">
                  <div className="text-[12.5px] font-semibold text-[#3A342A] dark:text-zinc-200">
                    이동할 락커 구역
                  </div>
                  <select
                    value={movePickedZone}
                    onChange={(e) => {
                      setMovePickedZone(e.target.value ? Number(e.target.value) : "");
                      setTargetId("");
                      setTargetLabel("");
                    }}
                    className={crmInputClass}
                  >
                    <option value="">구역 선택</option>
                    {moveZones.map((z) => (
                      <option key={z.zone_number} value={z.zone_number}>
                        {z.name}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    disabled={movePickedZone === ""}
                    onClick={() => setMovePickerOpen(true)}
                    className="w-full px-4 py-2.5 rounded-lg border border-[#6B7B3A] text-[#6B7B3A] dark:border-[#A8B87A] dark:text-[#A8B87A] text-[13px] font-semibold hover:bg-[#6B7B3A]/5 disabled:opacity-50"
                  >
                    {targetLabel ? `이동할 락커: ${targetLabel} · 다시 선택` : "락커 선택하기 (배치도)"}
                  </button>
                  <p className="text-[11.5px] text-[#A89B80]">
                    현재 락커의 회원·기간·비밀번호가 선택한 빈 락커로 옮겨지고, 지금 락커는 비워집니다.
                    (비밀번호는 락커 관리 설정 그대로 유지)
                  </p>
                  {error && <div className="text-[12px] text-red-600">{error}</div>}
                  <div className="flex gap-2">
                    <button
                      onClick={move}
                      disabled={moving || !targetId}
                      className="flex-1 py-2.5 rounded-lg bg-[#6B7B3A] text-white text-[13.5px] font-semibold hover:bg-[#5a6932] disabled:opacity-50"
                    >
                      {moving ? "이동 중…" : "이 락커로 이동"}
                    </button>
                    <button
                      onClick={() => setEditId(null)}
                      className="px-4 py-2.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 text-[13.5px] text-[#6B5D47] dark:text-zinc-300"
                    >
                      취소
                    </button>
                  </div>
                </div>
              ) : pwEditId === l.id ? (
                <div className="mt-3 rounded-xl border-2 border-[#6B7B3A]/40 bg-white dark:bg-zinc-900 p-3 space-y-2.5">
                  <div className="text-[12.5px] font-semibold text-[#3A342A] dark:text-zinc-200">
                    비밀번호 수정
                  </div>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={pwValue}
                    onChange={(e) => setPwValue(e.target.value)}
                    placeholder="비밀번호 (비우고 저장하면 삭제)"
                    className={crmInputClass}
                  />
                  <p className="text-[11.5px] text-[#A89B80]">락커 관리 페이지에도 동일하게 반영됩니다.</p>
                  {error && <div className="text-[12px] text-red-600">{error}</div>}
                  <div className="flex gap-2">
                    <button
                      onClick={savePassword}
                      disabled={savingPw}
                      className="flex-1 py-2.5 rounded-lg bg-[#6B7B3A] text-white text-[13.5px] font-semibold hover:bg-[#5a6932] disabled:opacity-50"
                    >
                      {savingPw ? "저장 중…" : "저장"}
                    </button>
                    <button
                      onClick={() => setPwEditId(null)}
                      className="px-4 py-2.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 text-[13.5px] text-[#6B5D47] dark:text-zinc-300"
                    >
                      취소
                    </button>
                  </div>
                </div>
              ) : (
                <div className="mt-3 flex gap-2">
                  <button
                    onClick={() => startMove(l.id)}
                    className="flex-1 px-4 py-2 rounded-lg border border-[#6B7B3A] text-[#6B7B3A] dark:border-[#A8B87A] dark:text-[#A8B87A] text-[13px] font-semibold hover:bg-[#6B7B3A]/8"
                  >
                    🔁 락커 이동
                  </button>
                  <button
                    onClick={() => startPwEdit(l)}
                    className="flex-1 px-4 py-2 rounded-lg border border-[#B47B2A]/60 text-[#B47B2A] dark:text-amber-300 text-[13px] font-semibold hover:bg-[#B47B2A]/8"
                  >
                    🔑 비밀번호 수정
                  </button>
                </div>
              )}
            </div>
          ))}

          {error && !editId && <div className="text-[12px] text-red-600">{error}</div>}

          <div className="flex justify-end pt-1">
            <button
              onClick={onClose}
              className="px-5 py-2.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 text-[13.5px] font-semibold text-[#3A342A] dark:text-zinc-300 hover:bg-[#F5F0E5]"
            >
              닫기
            </button>
          </div>
        </div>
      )}
      <LockerPickerModal
        open={movePickerOpen}
        zone={movePickedZone === "" ? null : movePickedZone}
        excludeLockerId={editId}
        onPick={(l) => {
          setTargetId(l.id);
          setTargetLabel(`${l.zone_name} ${l.number}번`);
          setMovePickerOpen(false);
        }}
        onClose={() => setMovePickerOpen(false)}
      />
    </CrmModal>
  );
}

function PassStatusChip({
  status,
  totalSessions,
  remainingSessions,
}: {
  status: string;
  totalSessions?: number | null;
  remainingSessions?: number | null;
}) {
  // 횟수제(총 회차>0) 수강권이 모두 소진(잔여<=0)되면 날짜 유효기간과 무관하게 '만료'로 표시.
  const exhausted =
    status === "valid" && (totalSessions ?? 0) > 0 && (remainingSessions ?? 0) <= 0;
  const eff = exhausted ? "expired" : status;
  const label = PASS_STATUS_LABEL[eff] ?? eff;
  const cls =
    eff === "valid"
      ? "bg-[#22C55E] text-white dark:bg-[#22C55E] dark:text-white shadow-sm"
      : eff === "expired"
      ? "bg-[#F5F0E5] text-[#A89B80] dark:bg-zinc-800 dark:text-zinc-500"
      : "bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-300";
  return (
    <span className={`px-2 py-0.5 rounded text-[11px] font-bold ${cls}`}>
      {label}
    </span>
  );
}

interface MembershipRow {
  id: number;
  seller_member_id: number | null;
  plan_name: string;
  price_won: number;
  discount_won: number;
  mileage_earned: number;
  mileage_used: number;
  vat_included: boolean;
  payment_method: string;
  payment_method_custom: string | null;
  start_date: string;
  expires_at: string;
  status: string;
  memo: string | null;
  outstanding_won: number;
  payment_status: string;
  is_paused?: boolean;
  attendance_mileage_earn?: number;
  /** 1일 출석 가능 횟수의 실제 적용값(0=무제한) — 회원권 개별 설정이 없으면 상품 설정 */
  effective_daily_check_in_limit?: number;
  purchased_at?: string | null;
  created_at: string;
}
interface RentalRow {
  id: number;
  seller_member_id: number | null;
  item_name: string;
  price_won: number;
  discount_won: number;
  mileage_earned: number;
  mileage_used: number;
  vat_included: boolean;
  payment_method: string;
  payment_method_custom: string | null;
  start_date: string;
  expires_at: string;
  status: string;
  memo: string | null;
  is_paused?: boolean;
  purchased_at?: string | null;
  created_at: string;
}

interface PaymentDetail {
  tag: string;
  name: string;
  period: string | null;
  source: "record" | "snapshot";
  /** 편집용 (record 인 경우) */
  id?: number;
  kind?: "membership" | "rental";
  sellerMemberId?: number | null;
  startDate?: string | null;
  expiresAt?: string | null;
  status?: string;
  isPaused?: boolean;
  priceWon?: number;
  discountWon?: number;
  vatIncluded?: boolean;
  paymentMethod?: string | null;
  paymentCustom?: string | null;
  outstandingWon?: number | null;
  paymentStatus?: string | null;
  mileageEarned?: number | null;
  mileageUsed?: number | null;
  /** 출석 시 적립 마일리지(이 발급 건 스냅샷). 회원권 편집에서 개별 수정 */
  attendanceMileageEarn?: number | null;
  /** 1일 출석 가능 횟수(0=무제한). 회원권 편집에서 개별 수정 */
  dailyCheckInLimit?: number | null;
  sellerName?: string | null;
  paidAt?: string | null;
  memo?: string | null;
  note?: string | null;
  /** 열자마자 편집(발급 창 형태) 모드로 시작 — 결제내역 '수정' 진입용 */
  startInEdit?: boolean;
  /** 배정된 물리 락커 (있으면 결제 상세에서 락커 이동/비밀번호 수정 가능) */
  lockerAssignId?: number | null;
  lockerAssignLabel?: string | null;
  lockerAssignPassword?: string | null;
}

function membershipToDetail(
  m: MembershipRow,
  sellerName: (id: number | null) => string | null
): PaymentDetail {
  return {
    tag: "회원권",
    name: m.plan_name,
    period: fmtPeriod(m.start_date, m.expires_at),
    source: "record",
    id: m.id,
    kind: "membership",
    sellerMemberId: m.seller_member_id,
    startDate: m.start_date,
    expiresAt: m.expires_at,
    status: m.status,
    isPaused: m.is_paused,
    priceWon: m.price_won,
    discountWon: m.discount_won,
    vatIncluded: m.vat_included,
    paymentMethod: m.payment_method,
    paymentCustom: m.payment_method_custom,
    outstandingWon: m.outstanding_won,
    paymentStatus: m.payment_status,
    mileageEarned: m.mileage_earned,
    mileageUsed: m.mileage_used,
    attendanceMileageEarn: m.attendance_mileage_earn ?? 0,
    dailyCheckInLimit: m.effective_daily_check_in_limit ?? null,
    sellerName: sellerName(m.seller_member_id),
    paidAt: m.purchased_at ?? m.created_at,
    memo: m.memo,
  };
}

function rentalToDetail(
  r: RentalRow,
  sellerName: (id: number | null) => string | null
): PaymentDetail {
  return {
    tag: "대여권",
    name: r.item_name,
    period: fmtPeriod(r.start_date, r.expires_at),
    source: "record",
    id: r.id,
    kind: "rental",
    sellerMemberId: r.seller_member_id,
    startDate: r.start_date,
    expiresAt: r.expires_at,
    status: r.status,
    isPaused: r.is_paused,
    priceWon: r.price_won,
    discountWon: r.discount_won,
    vatIncluded: r.vat_included,
    paymentMethod: r.payment_method,
    paymentCustom: r.payment_method_custom,
    mileageEarned: r.mileage_earned,
    mileageUsed: r.mileage_used,
    sellerName: sellerName(r.seller_member_id),
    paidAt: r.purchased_at ?? r.created_at,
    memo: r.memo,
  };
}

// 락커 배정 레코드
type LockerAssignRow = {
  id: number;
  zone_name: string;
  number: number;
  start_date: string | null;
  expires_at: string | null;
  password?: string | null;
};

/** 대여권(결제) 기록 없이 직접 배정된 락커 → 결제 상세 모달용 합성 detail.
 *  id 없음(가격/기간 수정·홀딩 불가) + lockerAssignId 있음(락커 이동·비밀번호 수정 가능). */
function lockerAssignToDetail(a: LockerAssignRow): PaymentDetail {
  const label = `${a.zone_name} ${a.number}번`;
  const todayStr = new Date().toISOString().slice(0, 10);
  return {
    tag: "락커",
    name: `${label} 락커`,
    period: fmtPeriod(a.start_date, a.expires_at),
    source: "record",
    kind: "rental",
    status: !a.expires_at || a.expires_at >= todayStr ? "valid" : "expired",
    startDate: a.start_date,
    expiresAt: a.expires_at,
    priceWon: 0,
    lockerAssignId: a.id,
    lockerAssignLabel: label,
    lockerAssignPassword: a.password ?? null,
  };
}
// 락커 발급 = 대여권(락커) 행 + 물리 배정 이 함께 생겨 목록에 중복 표시됨.
// 배정 memo("남자탈의실 20번")로 대여권을 매칭해 하나로 합친다.
type MergedLocker = {
  key: string;
  name: string;
  price: number;
  start: string | null;
  exp: string | null;
  assign: LockerAssignRow | null; // null = 미배정
  rental: RentalRow | null;
  /** 이 카드가 '지금 그 자리를 실제로 쓰고 있는' 배정인지 (배지를 받은 카드) */
  assignCurrent?: boolean;
};
/** YYYY-MM-DD 하루 전 */
function prevYmdOf(ymd: string): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

function mergeLockerItems(
  lockers: LockerAssignRow[],
  rentals: RentalRow[]
): { cards: MergedLocker[]; usedRentalIds: Set<number> } {
  const used = new Set<number>();
  const cards: MergedLocker[] = [];
  const todayStr = new Date().toISOString().slice(0, 10);
  // 락커 대여권 판별: memo 가 락커 배정/미배정 이거나, 상품명이 락커/상가.
  const isLockerRental = (x: RentalRow) =>
    (x.memo ?? "").includes("미배정") ||
    (x.memo ?? "").includes("락커") ||
    /\d+번/.test(x.memo ?? "") ||
    /^(락커|상가)/.test((x.item_name ?? "").trim());

  // 🚨 락커도 회원권처럼 "구매 1건 = 카드 1개".
  //    crm_rentals 에는 이미 구매마다 새 행이 쌓이므로, 각 락커 대여권을 개별 카드로 펼친다.
  //    물리 자리(번호/비밀번호) 배지는 그 자리의 '현재 유효한' 대여권 카드 1개에만 붙인다.
  const lockerRentals = rentals.filter(isLockerRental);
  for (const x of lockerRentals) used.add(x.id); // 락커 대여권은 전부 카드로 소비 (otherRentals 제외)

  const isValidR = (x: RentalRow) =>
    x.status === "valid" && (x.expires_at ?? "") >= todayStr;
  const badgeByRental = new Map<number, LockerAssignRow>(); // rentalId → 붙일 물리 락커
  const badgedRentalIds = new Set<number>();
  const slotsWithoutRental: LockerAssignRow[] = [];
  for (const l of lockers) {
    const label = `${l.zone_name} ${l.number}번`;
    // ① memo 라벨 매칭 후보, 없으면(구역 미배정 memo 등) 아무 락커 대여권 후보
    let cands = lockerRentals.filter(
      (x) => !badgedRentalIds.has(x.id) && (x.memo ?? "").includes(label)
    );
    if (cands.length === 0) {
      cands = lockerRentals.filter((x) => !badgedRentalIds.has(x.id));
    }
    // 현재 유효+시작일일치 > 유효 > 시작일일치 > 만료일 최신
    const chosen =
      cands.find((x) => isValidR(x) && x.start_date === l.start_date) ??
      cands.find((x) => isValidR(x)) ??
      cands.find((x) => x.start_date === l.start_date) ??
      [...cands].sort((a, b) => (b.expires_at ?? "").localeCompare(a.expires_at ?? ""))[0] ??
      null;
    if (chosen) {
      badgeByRental.set(chosen.id, l);
      badgedRentalIds.add(chosen.id);
    } else {
      slotsWithoutRental.push(l); // 대여권 없는 물리 배정(락커관리 직접 배정)
    }
  }

  // 각 락커 대여권 = 카드 1개 (그 구매의 기간 그대로). 현재 자리 대여권엔 물리 배지.
  for (const x of lockerRentals) {
    let l = badgeByRental.get(x.id) ?? null;
    // 배지(현재 자리)를 못 받은 대여권도, '회수-보존(미배정) 상품'이 아니면
    // 기존 배정된 락커 정보를 이어서 표시한다. (유효기간 남은 락커에 이어 재구매한 경우 = 같은 자리)
    if (!l && lockers.length > 0) {
      const genuinelyUnassigned = (x.item_name ?? "").includes("미배정");
      if (!genuinelyUnassigned) {
        l =
          lockers.find((ll) => (x.memo ?? "").includes(`${ll.zone_name} ${ll.number}번`)) ??
          (lockers.length === 1 ? lockers[0] : null);
      }
    }
    cards.push({
      key: `lr${x.id}`,
      name: x.item_name,
      price: x.price_won,
      start: x.start_date,
      exp: x.expires_at,
      assign: l,
      rental: x,
      assignCurrent: badgeByRental.get(x.id) != null,
    });
  }
  // 대여권 없이 물리로만 배정된 자리 = 카드 1개
  for (const l of slotsWithoutRental) {
    cards.push({
      key: `la${l.id}`,
      name: "락커",
      price: 0,
      start: l.start_date,
      exp: l.expires_at,
      assign: l,
      rental: null,
      assignCurrent: true,
    });
  }

  /* 🚨 지금 쓰는 자리인데 그 기간을 덮는 대여권이 없는 경우 (센터1 기준 67명)
     BROJ 이관 때 락커는 자리 배정만 넘어오고 구매(대여권) 레코드는 안 만들었다.
     그래서 이관 이후 재등록한 대여권(예: 10/03~) 하나만 카드가 되고, 그게 '예정'이라
     정작 지금 쓰고 있는 락커가 '현재 보유'에서 사라져 보인다.
     → 배정 기간 기준 '현재' 카드를 한 장 만들어 준다(DB 는 건드리지 않는다). */
  const coversToday = (x: RentalRow) =>
    x.status === "valid" && x.start_date <= todayStr && (x.expires_at ?? "") >= todayStr;
  for (const l of lockers) {
    if (slotsWithoutRental.includes(l)) continue; // 위에서 이미 카드가 됐다
    const assignCoversToday =
      (!l.start_date || l.start_date <= todayStr) && (!l.expires_at || l.expires_at >= todayStr);
    if (!assignCoversToday) continue;
    const label = `${l.zone_name} ${l.number}번`;
    const mine = lockerRentals.filter((x) => (x.memo ?? "").includes(label));
    const related = mine.length > 0 ? mine : lockerRentals;
    if (related.some(coversToday)) continue; // 지금 기간을 덮는 구매가 있으면 그 카드로 충분
    cards.push({
      key: `lnow${l.id}`,
      name: "락커",
      price: 0,
      start: l.start_date,
      // 이어서 산 대여권이 있으면 그 시작 전날까지가 '지금 쓰는 기간'
      exp:
        [...related]
          .filter((x) => x.start_date > todayStr)
          .sort((a, b) => a.start_date.localeCompare(b.start_date))
          .map((x) => prevYmdOf(x.start_date))[0] ?? l.expires_at,
      assign: l,
      rental: null,
      assignCurrent: true,
    });
  }
  return { cards, usedRentalIds: used };
}

/** 환불 표시용 — 상품(회원권·수강권·대여권)별 환불 요약 */
interface RefundInfo {
  /** 환불 합계(양수) */
  amountWon: number;
  /** 마지막 환불 시각 */
  at: string;
  reason: string | null;
  /** 결제액보다 적게 돌려준 건 */
  isPartial: boolean;
  /** 원결제액 */
  paidWon: number;
}

/**
 * 결제내역에서 상품별 환불 요약을 만든다.
 * 키는 `m{회원권id}` / `p{수강권id}` / `r{대여권id}`.
 * (환불 금액·사유는 결제 원장에만 있으므로 상품 목록 API 가 아니라 결제내역에서 가져온다)
 */
function useRefundMap(memberId: number, reloadKey: number): Record<string, RefundInfo> {
  const { getIdToken } = useAuth();
  const [map, setMap] = useState<Record<string, RefundInfo>>({});
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const token = await getIdToken();
        if (!token) return;
        const res = await fetch(`/api/crm/payments?member_id=${memberId}`, {
          headers: { authorization: `Bearer ${token}` },
          cache: "no-store",
        });
        if (!res.ok) return;
        const rows = ((await res.json()).payments ?? []) as {
          amount_won: number;
          pass_id: number | null;
          membership_id: number | null;
          rental_id: number | null;
          refunds?: { amount_won: number; refunded_at: string; reason: string | null }[];
        }[];
        const out: Record<string, RefundInfo> = {};
        for (const r of rows) {
          const rfs = r.refunds ?? [];
          if (rfs.length === 0) continue;
          const key = r.membership_id
            ? `m${r.membership_id}`
            : r.pass_id
              ? `p${r.pass_id}`
              : r.rental_id
                ? `r${r.rental_id}`
                : null;
          if (!key) continue;
          const sum = rfs.reduce((a, x) => a + Math.abs(x.amount_won ?? 0), 0);
          const last = rfs[rfs.length - 1];
          out[key] = {
            amountWon: sum,
            at: last.refunded_at,
            reason: last.reason ?? null,
            isPartial: sum < (r.amount_won ?? 0),
            paidWon: r.amount_won ?? 0,
          };
        }
        if (alive) setMap(out);
      } catch {
        /* 표시용이라 실패해도 조용히 넘어간다 */
      }
    })();
    return () => {
      alive = false;
    };
  }, [memberId, reloadKey, getIdToken]);
  return map;
}

/** 환불 상세 한 줄 — 만료 목록에서 '환불 처리됨' 을 금액·날짜·사유까지 보여준다 */
function RefundNote({ info }: { info: RefundInfo }) {
  const d = new Date(new Date(info.at).getTime() + 9 * 3600 * 1000);
  const ymd = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
  return (
    <div className="mt-1 rounded-lg border-l-[3px] border-red-400 dark:border-red-800 bg-red-50/60 dark:bg-red-950/20 pl-2 pr-2.5 py-1.5 text-[11.5px] text-red-700 dark:text-red-300">
      <span className="font-bold">{info.isPartial ? "부분 환불" : "환불"}</span> {ymd} · -
      {info.amountWon.toLocaleString()}원
      {info.reason ? ` · ${info.reason}` : ""}
      {info.isPartial && (
        <span className="ml-1 text-[#8C7A6B] dark:text-zinc-400">
          (실매출 {Math.max(0, info.paidWon - info.amountWon).toLocaleString()}원)
        </span>
      )}
    </div>
  );
}

function UsageSection({
  memberId,
  reloadKey,
  staffList,
  onOpenDetail,
  onOpenLocker,
}: {
  memberId: number;
  reloadKey: number;
  staffList: { id: number; display_name: string; role: string; status: string }[];
  onOpenDetail: (d: PaymentDetail) => void;
  onOpenLocker: () => void;
}) {
  const { getIdToken } = useAuth();
  const [memberships, setMemberships] = useState<MembershipRow[]>([]);
  const [rentals, setRentals] = useState<RentalRow[]>([]);
  const [lockers, setLockers] = useState<
    { id: number; zone_name: string; number: number; start_date: string | null; expires_at: string | null; password?: string | null }[]
  >([]);
  const [loading, setLoading] = useState(true);
  const [showExpired, setShowExpired] = useState(false); // 만료 항목 펼치기
  const [pauses, setPauses] = useState<
    { id: number; pass_id: number | null; membership_id: number | null; rental_id: number | null; start_date: string; end_date: string; status: string }[]
  >([]);

  useEffect(() => {
    (async () => {
      setLoading(true);
      try {
        const token = await getIdToken();
        if (!token) return;
        const headers = { authorization: `Bearer ${token}` };
        const [mRes, rRes, lRes, pRes] = await Promise.all([
          fetch(`/api/crm/memberships?member_id=${memberId}`, { headers, cache: "no-store" }),
          fetch(`/api/crm/rentals?member_id=${memberId}`, { headers, cache: "no-store" }),
          fetch(`/api/crm/lockers/of-member?member_id=${memberId}`, { headers, cache: "no-store" }),
          fetch(`/api/crm/pauses?member_id=${memberId}`, { headers, cache: "no-store" }),
        ]);
        if (mRes.ok) setMemberships((await mRes.json()).memberships ?? []);
        if (rRes.ok) setRentals((await rRes.json()).rentals ?? []);
        if (lRes.ok) {
          const lData = await lRes.json();
          setLockers(lData.lockers ?? []);
        }
        if (pRes.ok) setPauses((await pRes.json()).pauses ?? []);
      } finally {
        setLoading(false);
      }
    })();
  }, [memberId, reloadKey, getIdToken]);

  const refundMap = useRefundMap(memberId, reloadKey);
  // 오늘(KST) 기준 — 위 '현재 보유' 와 같은 날짜로 유효/종료를 가른다
  const todayStr = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  const isValid = (s: string, exp: string) => s === "valid" && exp >= todayStr;
  // 카드 칩 — 위 '현재 보유' 와 같은 판정 함수. [임박]은 유효한 카드에만(종료·환불 카드엔 안 붙임)
  const chipStateFor = (
    kind: "membership" | "rental",
    id: number | null | undefined,
    startDate: string | null | undefined,
    expiresAt: string | null | undefined,
    valid: boolean
  ) => holdingChipState(pauses, kind, id, startDate, valid ? expiresAt : null);
  const sellerName = (id: number | null) =>
    id ? staffList.find((s) => s.id === id)?.display_name ?? null : null;

  // 락커(배정) + 락커 대여권 을 하나로 합침. 남은 대여권 = 운동복 등.
  const { cards: lockerCards, usedRentalIds } = mergeLockerItems(lockers, rentals);
  const otherRentals = rentals.filter((r) => !usedRentalIds.has(r.id));
  const total = memberships.length + otherRentals.length + lockerCards.length;

  // 유효/만료 분리 — 유효는 항상 최상단, 만료는 펼치기로.
  const items: { valid: boolean; node: React.ReactNode }[] = [
    ...memberships.map((m) => ({
      valid: isValid(m.status, m.expires_at),
      node: (
        <UsageCard
          key={`m${m.id}`}
          tag="회원권"
          name={m.plan_name}
          price={m.price_won}
          period={fmtPeriod(m.start_date, m.expires_at)}
          valid={isValid(m.status, m.expires_at)}
          status={m.status}
          refund={refundMap[`m${m.id}`] ?? null}
          holdState={chipStateFor("membership", m.id, m.start_date, m.expires_at, isValid(m.status, m.expires_at))}
          onClick={() => onOpenDetail(membershipToDetail(m, sellerName))}
        />
      ),
    })),
    ...otherRentals.map((r) => ({
      valid: isValid(r.status, r.expires_at),
      node: (
        <UsageCard
          key={`r${r.id}`}
          tag="대여권"
          name={r.item_name}
          price={r.price_won}
          period={fmtPeriod(r.start_date, r.expires_at)}
          valid={isValid(r.status, r.expires_at)}
          status={r.status}
          refund={refundMap[`r${r.id}`] ?? null}
          holdState={chipStateFor("rental", r.id, r.start_date, r.expires_at, isValid(r.status, r.expires_at))}
          onClick={() => onOpenDetail(rentalToDetail(r, sellerName))}
        />
      ),
    })),
    ...lockerCards.map((c) => {
      // 🚨 지금 그 자리를 쓰고 있는 카드는 '물리 배정 기간' 이 실제 이용 기간이다.
      //    (대여권은 예전에 끝났는데 배정만 연장된 경우 — 현재 보유 표시와 판정이 어긋나지 않게)
      const useAssign = !!c.assignCurrent && !!c.assign;
      const effStart = useAssign ? c.assign!.start_date ?? c.start : c.start;
      const effExp = useAssign ? c.assign!.expires_at ?? c.exp : c.exp;
      const valid = useAssign
        ? !effExp || effExp >= todayStr
        : c.rental
          ? isValid(c.rental.status, c.rental.expires_at)
          : !!c.exp && c.exp >= todayStr;
      return {
        valid,
        node: (
          <UsageCard
            key={c.key}
            tag="락커"
            name={c.name}
            price={c.price}
            period={fmtPeriod(effStart, effExp)}
            valid={valid}
            status={c.rental?.status}
            refund={c.rental ? refundMap[`r${c.rental.id}`] ?? null : null}
            holdState={chipStateFor("rental", c.rental?.id, effStart, effExp, valid)}
            lockerAssign={c.assign ? { zone_name: c.assign.zone_name, number: c.assign.number } : "unassigned"}
            onClick={
              c.rental
                ? () =>
                    onOpenDetail({
                      ...rentalToDetail(c.rental!, sellerName),
                      lockerAssignId: c.assign?.id ?? null,
                      lockerAssignLabel: c.assign ? `${c.assign.zone_name} ${c.assign.number}번` : null,
                      lockerAssignPassword: c.assign?.password ?? null,
                    })
                : c.assign
                  ? () => onOpenDetail(lockerAssignToDetail(c.assign!))
                  : onOpenLocker
            }
          />
        ),
      };
    }),
  ];
  const validNodes = items.filter((i) => i.valid).map((i) => i.node);
  const expiredNodes = items.filter((i) => !i.valid).map((i) => i.node);

  return (
    <section className="mt-6 mb-2">
      <h2 className="text-[14.5px] font-semibold text-[#2A251D] dark:text-zinc-100 mb-3">
        회원권 · 대여권 · 락커 ({validNodes.length})
      </h2>
      {loading && total === 0 ? (
        <div className="text-[13px] text-[#8C8270]">불러오는 중…</div>
      ) : total === 0 ? (
        <div className="px-4 py-6 text-center text-[12.5px] text-[#8C8270] border border-dashed border-[#E8E0D0] dark:border-zinc-700 rounded-xl">
          발급된 회원권·대여권·락커가 없습니다. &quot;+ 회원권 발급&quot;으로 추가해 주세요.
        </div>
      ) : (
        <>
          {validNodes.length > 0 ? (
            <ul className="grid grid-cols-1 md:grid-cols-2 gap-2">{validNodes}</ul>
          ) : (
            <div className="px-4 py-4 text-center text-[12.5px] text-[#8C8270] border border-dashed border-[#E8E0D0] dark:border-zinc-700 rounded-xl">
              유효한 회원권·대여권·락커가 없어요.
            </div>
          )}
          {expiredNodes.length > 0 && (
            <div className="mt-2.5">
              <button
                type="button"
                onClick={() => setShowExpired((v) => !v)}
                className="w-full px-3 py-2 rounded-lg border border-[#E8E0D0] dark:border-zinc-800 bg-[#F5F0E5]/50 dark:bg-zinc-900/50 text-[12.5px] font-semibold text-[#8C8270] dark:text-zinc-400 hover:bg-[#F5F0E5] dark:hover:bg-zinc-800/60"
              >
                {showExpired
                  ? `만료된 회원권·대여권·락커 접기 ▴`
                  : `만료된 회원권·대여권·락커 ${expiredNodes.length}건 펼치기 ▾`}
              </button>
              {showExpired && (
                <ul className="grid grid-cols-1 md:grid-cols-2 gap-2 mt-2">{expiredNodes}</ul>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}

function UsageCard({
  tag,
  name,
  price,
  period,
  valid,
  status,
  refund,
  holdState,
  lockerAssign,
  onClick,
}: {
  tag: string;
  name: string;
  price: number;
  period: string;
  valid: boolean;
  /** 상품 상태 — 'refunded' 면 만료가 아니라 '환불' 로 표시한다 */
  status?: string | null;
  /** 환불 요약 (있으면 상세 줄을 함께 보여준다) */
  refund?: RefundInfo | null;
  // 홀딩 칩: hold=현재 홀딩([홀딩]) / hold_scheduled=홀딩 시작 전([홀딩예정]) / scheduled=상품 미시작([예정]) / imminent=7일 이내 만료([임박])
  holdState?: HoldingChipState;
  // 락커 배정 상태 칩: 배정됨(구역·번호) / "unassigned"(미배정) / 없음
  lockerAssign?: { zone_name: string; number: number } | "unassigned";
  onClick: () => void;
}) {
  const tone =
    tag === "회원권"
      ? "text-[#6B7B3A] dark:text-[#A8B87A]"
      : tag === "락커"
        ? "text-[#8B6BB1] dark:text-purple-300"
        : "text-[#3E7C8C] dark:text-cyan-300";
  return (
    <li>
      <button
        onClick={onClick}
        className="w-full text-left px-4 py-3 rounded-xl border border-[#E8E0D0] dark:border-zinc-800 bg-[#FEFCF7] dark:bg-zinc-900 hover:border-[#6B7B3A]/50 transition-colors"
      >
        <div className="flex items-baseline justify-between gap-2">
          <span className="flex flex-wrap items-center gap-1.5">
            {holdState === "hold" && (
              <span className="px-1.5 py-0.5 rounded-full bg-red-500/15 text-red-600 dark:text-red-400 text-[10px] font-bold">
                홀딩
              </span>
            )}
            {holdState === "hold_scheduled" && (
              <span className="px-1.5 py-0.5 rounded-full bg-[#B47B2A]/15 text-[#B47B2A] dark:text-amber-300 text-[10px] font-bold">
                홀딩예정
              </span>
            )}
            {holdState === "scheduled" && (
              <span className="px-1.5 py-0.5 rounded-full bg-sky-500/15 text-sky-600 dark:text-sky-400 text-[10px] font-bold">
                예정
              </span>
            )}
            {holdState === "imminent" && (
              <span className="px-1.5 py-0.5 rounded-full bg-red-500/15 text-red-600 dark:text-red-400 text-[10px] font-bold">
                임박
              </span>
            )}
            <span className={`text-[10.5px] font-bold ${tone}`}>{tag}</span>
            <span className="text-[14px] font-semibold text-[#2A251D] dark:text-zinc-100">{name}</span>
            {lockerAssign === "unassigned" ? (
              <span className="px-1.5 py-0.5 rounded-full bg-red-500/12 text-red-600 dark:text-red-400 text-[10px] font-bold">
                미배정
              </span>
            ) : lockerAssign ? (
              <>
                <span className="px-1.5 py-0.5 rounded-full bg-[#8B6BB1]/12 text-[#8B6BB1] dark:text-purple-300 text-[10px] font-semibold">
                  {lockerAssign.zone_name}
                </span>
                <span className="px-1.5 py-0.5 rounded-full bg-[#8B6BB1]/12 text-[#8B6BB1] dark:text-purple-300 text-[10px] font-bold">
                  {lockerAssign.number}번
                </span>
              </>
            ) : null}
          </span>
          <span
            className={`px-2 py-0.5 rounded-full text-[11px] font-bold ${
              status === "refunded"
                ? "bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-300"
                : valid
                  ? "bg-[#22C55E] text-white shadow-sm"
                  : "bg-[#F5F0E5] dark:bg-zinc-800 text-[#A89B80]"
            }`}
          >
            {status === "refunded" ? "환불" : valid ? "유효" : "종료"}
          </span>
        </div>
        <div className="mt-1 text-[11.5px] text-[#A89B80]">
          {period}
          {price > 0 && ` · ${formatWon(price)}원`}
          <span className="ml-1 text-[#6B7B3A] dark:text-[#A8B87A]">· 결제 상세 ›</span>
        </div>
        {refund && <RefundNote info={refund} />}
      </button>
    </li>
  );
}

function HoldingDetailModal({
  detail,
  memberId,
  memberName,
  memberAttendanceNo,
  onClose,
  staffList,
  onSaved,
  onHold,
}: {
  detail: PaymentDetail | null;
  memberId: number;
  memberName: string;
  /** 출석번호 — 결제 상세에서 회원 바로 아래에 표시 */
  memberAttendanceNo: string | null;
  onClose: () => void;
  staffList: { id: number; display_name: string; role: string; status: string }[];
  onSaved: () => void;
  onHold: (target: { kind: "membership" | "rental"; id: number }) => void;
}) {
  const { getIdToken } = useAuth();
  const open = detail !== null;
  const [contractPickerOpen, setContractPickerOpen] = useState(false);
  // 편집 가능: 결제 레코드(대여권/회원권)가 있거나, 배정된 락커(대여권 없이 직접 배정)면 가능.
  const editable =
    !!detail &&
    detail.source === "record" &&
    !!detail.kind &&
    (!!detail.id || !!detail.lockerAssignId);
  // 결제 레코드가 실제로 있는지(가격/기간 '수정'·'홀딩'은 레코드가 있어야 가능)
  const hasRecord = !!detail?.id;

  const [canEdit, setCanEdit] = useState(false);
  // 결제 기록 없는 락커(자리만 배정)의 기간 수정은 락커 자리를 고치는 일이라 '락커 수정' 권한을 따른다
  const [canEditLocker, setCanEditLocker] = useState(false);
  const [canRefund, setCanRefund] = useState(false);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [refunding, setRefunding] = useState(false);
  const [refundOpen, setRefundOpen] = useState(false);
  const [unholding, setUnholding] = useState(false);
  const [error, setError] = useState("");

  // 이 상품 단독 홀딩 해제 (진행중 홀딩=연장분 원복, 고아 일시정지=is_paused만 해제)
  const doUnhold = async () => {
    if (!detail?.id || !detail?.kind || unholding) return;
    if (!window.confirm("이 상품의 홀딩을 해제할까요?\n진행 중인 홀딩이면 연장했던 만료일이 원복됩니다.")) return;
    setUnholding(true);
    setError("");
    try {
      const token = await getIdToken();
      const res = await fetch("/api/crm/pauses/unhold-item", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ kind: detail.kind, id: detail.id }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "홀딩 해제 실패");
      onSaved();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "네트워크 오류");
      setUnholding(false);
    }
  };

  // 편집 폼 값
  const [ePrice, setEPrice] = useState(0);
  const [eDiscount, setEDiscount] = useState(0);
  const [eVat, setEVat] = useState(false);
  const [eMethod, setEMethod] = useState<string>("card");
  const [eMethodCustom, setEMethodCustom] = useState("");
  const [eSeller, setESeller] = useState<number | "">("");
  const [ePaidAt, setEPaidAt] = useState(""); // 결제일(결제내역 paid_at · 회원권은 구매일까지 동기화)
  const [eStart, setEStart] = useState("");
  const [eExpires, setEExpires] = useState("");
  const [eMemo, setEMemo] = useState("");
  // 출석 마일리지 적립 (이 회원의 이 회원권에만 개별 적용 — 스냅샷)
  const [eMileageOn, setEMileageOn] = useState(false);
  const [eMileageAmount, setEMileageAmount] = useState(0);
  // 1일 출석 가능 횟수 (이 회원의 이 회원권에만 개별 적용)
  const [eDailyLimit, setEDailyLimit] = useState(1);
  const [eDailyUnlimited, setEDailyUnlimited] = useState(false);

  // 락커 배정 (미배정 락커 대여권 전용) — 구역 선택 → 배치도에서 빈 락커 선택
  const [lockerAssignOpen, setLockerAssignOpen] = useState(false);
  const [zones, setZones] = useState<{ zone_number: number; name: string }[]>([]);
  const [pickedZone, setPickedZone] = useState<number | "">("");
  const [lockerPickerOpen, setLockerPickerOpen] = useState(false);
  const [pickedLockerId, setPickedLockerId] = useState<number | "">("");
  const [pickedLockerLabel, setPickedLockerLabel] = useState("");
  const [lockerPassword, setLockerPassword] = useState("");
  const [assigningLocker, setAssigningLocker] = useState(false);
  // 미배정 락커 대여권: 대여권이고 메모가 '…미배정'
  const isUnassignedLocker =
    !!detail &&
    detail.kind === "rental" &&
    detail.status === "valid" &&
    !detail.lockerAssignId && // 물리 락커가 배정돼 있으면 '이동'으로 처리
    (detail.memo ?? "").includes("미배정");

  const openLockerAssign = async () => {
    setLockerAssignOpen(true);
    setError("");
    setPickedZone("");
    setPickedLockerId("");
    setPickedLockerLabel("");
    setLockerPassword("");
    try {
      const token = await getIdToken();
      const headers = { authorization: `Bearer ${token}` };
      // 빈 락커가 있는 구역만 노출 (배정할 락커가 없는 구역은 숨김)
      const [zRes, vRes] = await Promise.all([
        fetch("/api/crm/lockers/zones", { headers }),
        fetch("/api/crm/lockers/vacant", { headers, cache: "no-store" }),
      ]);
      const allZones: { zone_number: number; name: string }[] = zRes.ok ? (await zRes.json()).zones ?? [] : [];
      const vacant: { zone_number: number | null }[] = vRes.ok ? (await vRes.json()).lockers ?? [] : [];
      const vacantZoneNums = new Set(vacant.map((v) => v.zone_number).filter((n): n is number => n != null));
      setZones(allZones.filter((z) => vacantZoneNums.has(z.zone_number)));
    } catch {
      /* ignore */
    }
  };

  const assignLocker = async () => {
    if (!pickedLockerId || !detail?.id) {
      setError("배정할 락커를 선택해 주세요");
      return;
    }
    setAssigningLocker(true);
    setError("");
    try {
      const token = await getIdToken();
      // 1) 락커 배정 — 기간은 이 대여권의 시작·만료일로, 비밀번호는 그대로 저장(락커관리 연동)
      const aRes = await fetch(`/api/crm/lockers/${pickedLockerId}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          action: "assign",
          member_id: memberId,
          start_date: detail.startDate || undefined,
          expires_at: detail.expiresAt || undefined,
          password: lockerPassword || undefined,
        }),
      });
      const aData = await aRes.json();
      if (!aRes.ok) throw new Error(aData?.error || "락커 배정 실패");
      // 2) 대여권 메모: '구역 미배정' → '{구역} {번호}번 락커 배정'
      const label = pickedLockerLabel ? `${pickedLockerLabel} 락커 배정` : "락커 배정";
      await fetch(`/api/crm/rentals/${detail.id}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ memo: label }),
      });
      setLockerAssignOpen(false);
      onSaved();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setAssigningLocker(false);
    }
  };

  // 배정된 락커: 이동 / 비밀번호 수정
  const isAssignedLocker = !!detail && detail.kind === "rental" && !!detail.lockerAssignId;
  const [moveOpen, setMoveOpen] = useState(false);
  const [moveZone, setMoveZone] = useState<number | "">("");
  const [movePickerOpen, setMovePickerOpen] = useState(false);
  const [moveTargetId, setMoveTargetId] = useState<number | "">("");
  const [moveTargetLabel, setMoveTargetLabel] = useState("");
  const [moving, setMoving] = useState(false);
  const [pwOpen, setPwOpen] = useState(false);
  const [pwValue, setPwValue] = useState("");
  const [savingPw, setSavingPw] = useState(false);
  // 이 상품의 진행 중(active) 홀딩 기록 — 헤더 칩(홀딩/홀딩예정)·기간 표시용
  const [activePause, setActivePause] = useState<{ start_date: string; end_date: string } | null>(null);
  /** 이 상품의 실제 결제 금액(결제 기록 합). 결제 기록이 없으면 null → price_won(이미 할인 후) 사용 */
  const [paidWon, setPaidWon] = useState<number | null>(null);
  // 이 상품 결제에 쓴 쿠폰 이름. undefined=불러오는 중, null=없음
  const [couponName, setCouponName] = useState<string | null | undefined>(undefined);
  const finalPaidWon = paidWon ?? Math.max(0, detail?.priceWon ?? 0);
  // 정가 = 실결제 + 할인 + 마일리지 (price_won 에 마일리지가 빠져 있든 아니든 결제 기록 기준이면 항상 맞다)
  const listPriceWon =
    paidWon != null
      ? paidWon + (detail?.discountWon ?? 0) + (detail?.mileageUsed ?? 0)
      : (detail?.priceWon ?? 0) + (detail?.discountWon ?? 0);
  // 홀딩 헤더 칩: crm_pauses 기준(오늘이 기간 내=hold / 시작 전=hold_scheduled). is_paused 플래그 아님.
  const holdTodayKst2 = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  const holdHeader: "hold" | "hold_scheduled" | null = activePause
    ? activePause.start_date <= holdTodayKst2 && holdTodayKst2 <= activePause.end_date
      ? "hold"
      : activePause.start_date > holdTodayKst2
        ? "hold_scheduled"
        : null
    : null;

  const loadVacantZones = async (): Promise<{ zone_number: number; name: string }[]> => {
    try {
      const token = await getIdToken();
      const headers = { authorization: `Bearer ${token}` };
      const [zRes, vRes] = await Promise.all([
        fetch("/api/crm/lockers/zones", { headers }),
        fetch("/api/crm/lockers/vacant", { headers, cache: "no-store" }),
      ]);
      const allZones: { zone_number: number; name: string }[] = zRes.ok ? (await zRes.json()).zones ?? [] : [];
      const vacant: { zone_number: number | null }[] = vRes.ok ? (await vRes.json()).lockers ?? [] : [];
      const vn = new Set(vacant.map((v) => v.zone_number).filter((n): n is number => n != null));
      return allZones.filter((z) => vn.has(z.zone_number));
    } catch {
      return [];
    }
  };

  const openMove = async () => {
    setMoveOpen(true);
    setLockerAssignOpen(false);
    setPwOpen(false);
    setError("");
    setMoveZone("");
    setMoveTargetId("");
    setMoveTargetLabel("");
    setZones(await loadVacantZones());
  };

  const doMove = async () => {
    if (!moveTargetId || !detail?.lockerAssignId || moving) {
      if (!moveTargetId) setError("이동할 락커를 선택해 주세요");
      return;
    }
    setMoving(true);
    setError("");
    try {
      const token = await getIdToken();
      const res = await fetch(`/api/crm/lockers/${detail.lockerAssignId}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ action: "move", to_locker_id: Number(moveTargetId) }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "이동 실패");
      setMoveOpen(false);
      onSaved();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setMoving(false);
    }
  };

  const openPw = () => {
    setPwOpen(true);
    setMoveOpen(false);
    setLockerAssignOpen(false);
    setError("");
    setPwValue(detail?.lockerAssignPassword ?? "");
  };

  const savePw = async () => {
    if (!detail?.lockerAssignId || savingPw) return;
    setSavingPw(true);
    setError("");
    try {
      const token = await getIdToken();
      const res = await fetch(`/api/crm/lockers/${detail.lockerAssignId}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ action: "update", password: pwValue }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "비밀번호 수정 실패");
      setPwOpen(false);
      onSaved();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setSavingPw(false);
    }
  };

  // 모달 열릴 때 권한 조회 + 편집 상태 초기화
  useEffect(() => {
    setEditing(false);
    setError("");
    // 액션 진행중 플래그 초기화 — 모달은 언마운트되지 않고 detail prop 만 바뀌므로,
    // 이전 상품에서 홀딩해제/환불 등을 한 뒤 다른 상품을 열면 "해제 중…" 등이 그대로 남는 문제 방지.
    setUnholding(false);
    setRefunding(false);
    setSaving(false);
    setAssigningLocker(false);
    setActivePause(null);
    setPaidWon(null);
    setCouponName(undefined);
    if (!open) return;
    (async () => {
      try {
        const token = await getIdToken();
        if (!token) return;
        // 🚨 최종 결제 금액 = 실제 결제 기록(crm_payments) 합. price_won 은 이미 할인이 빠진 값이고
        //    마일리지는 경로마다 빠져 있기도·아니기도 해서 price_won 으로 역산하면 틀린다(2026-12-02).
        if (detail?.id && (detail.kind === "membership" || detail.kind === "rental")) {
          const col = detail.kind === "membership" ? "membership_id" : "rental_id";
          fetch(`/api/crm/payments?member_id=${memberId}`, {
            headers: { authorization: `Bearer ${token}` },
            cache: "no-store",
          })
            .then((r) => (r.ok ? r.json() : null))
            .then((j) => {
              const rows = ((j?.payments ?? []) as { amount_won: number; status: string; membership_id: number | null; rental_id: number | null }[])
                .filter((r) => r[col] === detail.id && (r.status === "completed" || r.status === "refunded"));
              if (rows.length > 0) setPaidWon(rows.reduce((sum, r) => sum + (r.amount_won ?? 0), 0));
            })
            .catch(() => {});
        }
        if (detail?.id && detail.kind === "membership") {
          fetch(`/api/crm/coupons/used-on?kind=${detail.kind}&id=${detail.id}`, {
            headers: { authorization: `Bearer ${token}` },
            cache: "no-store",
          })
            .then((r) => (r.ok ? r.json() : null))
            .then((j) => setCouponName(j ? (j.coupon_name ?? null) : null))
            .catch(() => setCouponName(null));
        }
        const res = await fetch("/api/crm/bootstrap", {
          headers: { authorization: `Bearer ${token}` },
          cache: "no-store",
        });
        if (res.ok) {
          const data = await res.json();
          setCanEdit(!!data.permissions?.["sales.edit"]);
          setCanEditLocker(!!data.permissions?.["lockers.edit"]);
          setCanRefund(!!data.permissions?.["sales.refund"]);
        }
        // 이 상품(회원권/대여권)의 진행 중 홀딩 기록 조회 → 헤더 칩·기간 표시
        if (detail?.id && (detail.kind === "membership" || detail.kind === "rental")) {
          const pRes = await fetch(`/api/crm/pauses?member_id=${memberId}`, {
            headers: { authorization: `Bearer ${token}` },
            cache: "no-store",
          });
          if (pRes.ok) {
            const ps = ((await pRes.json()).pauses ?? []) as {
              membership_id: number | null; rental_id: number | null; status: string; start_date: string; end_date: string;
            }[];
            const col = detail.kind === "membership" ? "membership_id" : "rental_id";
            const act = ps.find((p) => p.status === "active" && p[col] === detail.id) ?? null;
            setActivePause(act ? { start_date: act.start_date, end_date: act.end_date } : null);
          }
        }
      } catch {
        /* ignore */
      }
    })();
  }, [open, getIdToken, detail?.id, detail?.kind, memberId]);

  const refund = async (refundWon: number, reason: string, restoreMileage: boolean) => {
    if (!detail?.id || !detail.kind || refunding) return;
    setRefunding(true);
    setError("");
    try {
      const token = await getIdToken();
      const path = detail.kind === "rental" ? "rentals" : "memberships";
      const qs = `?refund_won=${refundWon}&reason=${encodeURIComponent(reason)}${restoreMileage ? "&restore_mileage=1" : ""}`;
      const res = await fetch(`/api/crm/${path}/${detail.id}${qs}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ refund_won: refundWon, reason, restore_mileage: restoreMileage }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "환불 실패");
      setRefundOpen(false);
      onSaved();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setRefunding(false);
    }
  };

  const startEdit = () => {
    if (!detail) return;
    setEPrice(detail.priceWon ?? 0);
    setEDiscount(detail.discountWon ?? 0);
    setEVat(!!detail.vatIncluded);
    setEMethod(detail.paymentMethod || "card");
    setEMethodCustom(detail.paymentCustom || "");
    setESeller(detail.sellerMemberId ?? "");
    setEPaidAt((detail.paidAt ?? "").slice(0, 10));
    setEStart(detail.startDate ?? "");
    setEExpires(detail.expiresAt ?? "");
    setEMemo(detail.memo ?? "");
    setEMileageAmount(detail.attendanceMileageEarn ?? 0);
    setEMileageOn((detail.attendanceMileageEarn ?? 0) > 0);
    setEDailyUnlimited(detail.dailyCheckInLimit === 0);
    setEDailyLimit(Math.max(1, detail.dailyCheckInLimit ?? 1));
    setError("");
    setEditing(true);
  };

  // 결제내역 '수정' 진입 시(detail.startInEdit) 권한 확인 후 바로 편집 폼으로 시작
  useEffect(() => {
    if (open && detail?.startInEdit && editable && canEdit && !editing) startEdit();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, canEdit, editable, detail?.startInEdit]);

  const saveEdit = async () => {
    if (!detail?.kind || saving) return;
    if (!detail.id && !detail.lockerAssignId) return;
    // 🚨 결제 기록 없이 자리만 배정된 락커(이관 락커 등) — 고칠 수 있는 건 이용 기간뿐이고,
    //    저장할 곳도 대여권이 아니라 락커 자리다. (예전엔 여기서 아무 일 없이 끝나 '저장이 안 됨')
    if (!detail.id) {
      if (!eExpires) return setError("만료일을 입력해 주세요");
      if (!eStart && detail.startDate) return setError("시작일을 입력해 주세요");
      if (eStart && eExpires < eStart) return setError("만료일이 시작일보다 빠를 수 없어요");
      const lockerBody: Record<string, unknown> = { action: "update" };
      if (eStart && eStart !== (detail.startDate ?? "")) lockerBody.start_date = eStart;
      if (eExpires !== (detail.expiresAt ?? "")) lockerBody.expires_at = eExpires;
      if (Object.keys(lockerBody).length === 1) {
        setEditing(false); // 바뀐 게 없으면 그냥 닫는다
        return;
      }
      setSaving(true);
      setError("");
      try {
        const token = await getIdToken();
        const res = await fetch(`/api/crm/lockers/${detail.lockerAssignId}`, {
          method: "PATCH",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify(lockerBody),
        });
        const data = await res.json().catch(() => null);
        if (!res.ok) throw new Error(data?.error || "수정 실패");
        setEditing(false);
        onSaved();
        onClose();
      } catch (e) {
        setError(e instanceof Error ? e.message : "네트워크 오류");
      } finally {
        setSaving(false);
      }
      return;
    }
    setSaving(true);
    setError("");
    try {
      const token = await getIdToken();
      const path = detail.kind === "membership" ? "memberships" : "rentals";
      const res = await fetch(`/api/crm/${path}/${detail.id}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          price_won: ePrice,
          discount_won: eDiscount,
          vat_included: eVat,
          payment_method: eMethod,
          payment_method_custom: eMethod === "etc" ? eMethodCustom : undefined,
          seller_member_id: eSeller || undefined,
          paid_at: ePaidAt || undefined,
          start_date: eStart || undefined,
          expires_at: eExpires || undefined,
          memo: eMemo,
          ...(detail.kind === "membership"
            ? { attendance_mileage_earn: eMileageOn ? Math.max(0, eMileageAmount) : 0 }
            : {}),
          // 1일 출석 가능 횟수 — 바꿨을 때만 보낸다(안 바꾸면 상품 설정을 계속 따른다)
          ...(detail.kind === "membership" &&
          detail.dailyCheckInLimit != null &&
          (eDailyUnlimited ? 0 : Math.max(1, eDailyLimit)) !== detail.dailyCheckInLimit
            ? { daily_check_in_limit: eDailyUnlimited ? 0 : Math.max(1, eDailyLimit) }
            : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "수정 실패");

      // 락커 대여권을 편집하는 경우: 물리 락커(crm_lockers)의 시작/만료일도 동기화.
      // 대여권 만료일만 바뀌면 회원 상세 '현재 보유' 카드가 락커 배정일을 그대로 보여 어긋난다.
      if (detail.kind === "rental" && detail.lockerAssignId) {
        const lockerBody: Record<string, unknown> = { action: "update" };
        if (eStart) lockerBody.start_date = eStart;
        if (eExpires) lockerBody.expires_at = eExpires;
        if (Object.keys(lockerBody).length > 1) {
          await fetch(`/api/crm/lockers/${detail.lockerAssignId}`, {
            method: "PATCH",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify(lockerBody),
          });
        }
      }
      setEditing(false);
      onSaved();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setSaving(false);
    }
  };

  const paymentLabel =
    detail?.paymentMethod === "etc" && detail?.paymentCustom
      ? `${detail.paymentCustom} (기타)`
      : detail
        ? PAYMENT_METHOD_LABEL[detail.paymentMethod ?? ""] ?? detail.paymentMethod ?? "—"
        : "—";

  return (
    <>
    <CrmModal open={open} onClose={onClose} title="결제 상세">
      {!detail ? null : detail.source === "snapshot" ? (
        <div className="space-y-4">
          <div className="px-4 py-3 rounded-xl border border-[#E8E0D0] dark:border-zinc-800 bg-[#FBF7EB] dark:bg-zinc-900/60">
            <div className="text-[10.5px] font-bold text-[#8C8270]">{detail.tag}</div>
            <div className="text-[15px] font-bold text-[#2A251D] dark:text-zinc-100">{detail.name}</div>
            {detail.period && (
              <div className="mt-0.5 text-[12px] text-[#A89B80]">{detail.period}</div>
            )}
          </div>
          <DetailGrid
            rows={[
              ["누적 결제", detail.priceWon ? `${formatWon(detail.priceWon)}원` : "—"],
              ["마지막 구매일", detail.paidAt ?? "—"],
            ]}
          />
          <div className="px-3 py-2.5 rounded-lg bg-[#FBF7EB] dark:bg-zinc-900/60 border border-[#E8E0D0]/70 dark:border-zinc-800 text-[12px] text-[#8C8270] leading-relaxed">
            {detail.note ??
              "POS에서 가져온 보유 내역이라 이 상품의 개별 결제 상세(담당자·결제일·할인 등)는 저장돼 있지 않아요. '회원권 발급'으로 새로 발급하면 상세가 기록됩니다."}
          </div>
          <button
            onClick={onClose}
            className="w-full px-4 py-2.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 text-[13.5px] font-semibold text-[#3A342A] dark:text-zinc-300 hover:bg-[#F5F0E5]"
          >
            닫기
          </button>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="px-4 py-3 rounded-xl border border-[#E8E0D0] dark:border-zinc-800 bg-[#FBF7EB] dark:bg-zinc-900/60">
            <div className="text-[10.5px] font-bold text-[#6B7B3A] dark:text-[#A8B87A]">{detail.tag}</div>
            <div className="mt-0.5 flex items-baseline justify-between gap-2">
              <span className="text-[15px] font-bold text-[#2A251D] dark:text-zinc-100">{detail.name}</span>
              <span className="flex items-center gap-1 shrink-0">
                {holdHeader === "hold" && (
                  <span className="px-2 py-0.5 rounded text-[11px] font-semibold bg-red-500/15 text-red-600 dark:text-red-400">
                    홀딩
                  </span>
                )}
                {holdHeader === "hold_scheduled" && (
                  <span className="px-2 py-0.5 rounded text-[11px] font-semibold bg-[#B47B2A]/15 text-[#B47B2A] dark:text-amber-300">
                    홀딩예정
                  </span>
                )}
                {detail.status && <PassStatusChip status={detail.status} />}
              </span>
            </div>
            {detail.period && (
              <div className="mt-0.5 text-[12px] text-[#A89B80]">{detail.period}</div>
            )}
            {activePause && (
              <div className="mt-0.5 text-[12px] font-medium text-[#B47B2A] dark:text-amber-300">
                홀딩 {activePause.start_date} ~ {activePause.end_date}
                {holdHeader === "hold_scheduled" ? " (예정)" : ""}
              </div>
            )}
          </div>
          <DetailGrid
            rows={[
              ["회원", memberName],
              ["출석번호", memberAttendanceNo || "—"],
              ["판매 직원", detail.sellerName ?? "—"],
              ["결제일", detail.paidAt ? new Date(detail.paidAt).toISOString().slice(0, 10) : "—"],
              ...(detail.startDate
                ? ([["시작일", detail.startDate]] as [string, React.ReactNode][])
                : []),
              ...(detail.expiresAt
                ? ([["만료일", detail.expiresAt === "9999-12-31" ? "무기한" : detail.expiresAt]] as [string, React.ReactNode][])
                : []),
              [
                "상품 금액",
                `${formatWon(listPriceWon)}원${detail.vatIncluded ? " (부가세 포함)" : " (부가세 별도)"}`,
              ],
              ...(detail.kind === "membership" && detail.dailyCheckInLimit != null
                ? ([["1일 출석 가능 횟수", detail.dailyCheckInLimit === 0 ? "무제한" : `${detail.dailyCheckInLimit}회`]] as [string, React.ReactNode][])
                : []),
              ...(detail.kind === "membership"
                ? ([["쿠폰 적용", couponName === undefined ? "…" : couponName ?? "없음"]] as [string, React.ReactNode][])
                : []),
              [
                "할인 금액",
                (detail.discountWon ?? 0) > 0
                  ? `-${formatWon(detail.discountWon ?? 0)}원`
                  : "0원",
              ],
              // 🚨 마일리지는 실제로 받은 돈이 아니다 → 최종 결제 금액 위에서 차감 과정을 보여준다
              ...(detail.mileageUsed && detail.mileageUsed > 0
                ? ([["마일리지 사용", `-${detail.mileageUsed.toLocaleString()}P`]] as [string, React.ReactNode][])
                : []),
              [
                "최종 결제 금액",
                <span key="final" className="font-bold text-[#6B7B3A] dark:text-[#A8B87A]">
                  {formatWon(finalPaidWon)}
                  원{detail.vatIncluded ? " (부가세 포함)" : " (부가세 별도)"}
                </span>,
              ],
              ["결제 수단", paymentLabel],
              ...(detail.mileageEarned && detail.mileageEarned > 0
                ? ([["마일리지 적립", <span key="me" className="text-[#6B7B3A] dark:text-[#A8B87A] font-semibold">+{detail.mileageEarned.toLocaleString()}P</span>]] as [string, React.ReactNode][])
                : []),
              ...(detail.outstandingWon && detail.outstandingWon > 0
                ? ([["미수금", <span key="o" className="text-red-600 dark:text-red-400 font-semibold">{formatWon(detail.outstandingWon)}원</span>]] as [string, React.ReactNode][])
                : detail.paymentStatus
                  ? ([["결제 상태", detail.paymentStatus === "paid" ? "완납" : detail.paymentStatus === "partial" ? "부분 결제" : "미결제"]] as [string, React.ReactNode][])
                  : []),
            ]}
          />
          {detail.memo && !editing && (
            <div className="px-3.5 py-2.5 rounded-lg bg-[#FBF7EB] dark:bg-zinc-900/60 border border-[#E8E0D0]/70 dark:border-zinc-800 text-[12.5px] text-[#6B5D47] dark:text-zinc-400 whitespace-pre-wrap leading-relaxed">
              <strong className="text-[#3A342A] dark:text-zinc-300">메모 ·</strong> {detail.memo}
            </div>
          )}

          {/* 회원권 상세: 전자 계약서 (수강권 상세와 동일 동작) */}
          {!editing && detail.kind === "membership" && detail.status === "valid" && (
            <div className="flex flex-wrap items-center gap-2">
              <Link
                href={`/crm/contracts/sign/new?member_id=${memberId}&membership_id=${detail.id}`}
                className="inline-flex px-3 py-1.5 rounded-lg border border-[#B47B2A] text-[#B47B2A] dark:border-amber-300 dark:text-amber-300 text-[12.5px] font-semibold hover:bg-amber-50/60"
              >
                전자 계약서
              </Link>
              <button
                type="button"
                onClick={() => setContractPickerOpen(true)}
                className="inline-flex px-3 py-1.5 rounded-lg bg-[#B47B2A] text-white text-[12.5px] font-semibold hover:bg-[#9c682a]"
              >
                전자 계약서 작성 요청
              </button>
            </div>
          )}

          {error && (
            <div className="px-3 py-2 rounded-lg bg-red-50 dark:bg-red-950/40 text-[12.5px] text-red-700 dark:text-red-300">
              {error}
            </div>
          )}

          {editing ? (
            <div className="rounded-2xl border-2 border-[#6B7B3A]/40 bg-[#FBF7EB]/40 dark:bg-zinc-900/40 p-4 space-y-3">
              <div className="text-[13px] font-semibold text-[#2A251D] dark:text-zinc-100">
                {hasRecord ? "결제 상세 수정" : "이용 기간 수정"}
              </div>
              {!hasRecord && (
                <p className="text-[12px] text-[#8C8270] dark:text-zinc-400 leading-relaxed">
                  결제 기록 없이 자리만 배정된 락커라 이용 기간만 수정할 수 있어요.
                </p>
              )}
              <div className="grid grid-cols-2 gap-3">
                {hasRecord && (
                <>
                <CrmField label="결제 금액(원)">
                  <input
                    className={`${crmInputClass} text-right`}
                    value={ePrice ? formatWon(ePrice) : ""}
                    onChange={(e) => setEPrice(parseWon(e.target.value))}
                    inputMode="numeric"
                  />
                </CrmField>
                <CrmField label="할인(원)">
                  <input
                    className={`${crmInputClass} text-right`}
                    value={eDiscount ? formatWon(eDiscount) : ""}
                    onChange={(e) => setEDiscount(parseWon(e.target.value))}
                    inputMode="numeric"
                  />
                </CrmField>
                <CrmField label="담당자">
                  <select
                    value={eSeller}
                    onChange={(e) => setESeller(e.target.value ? Number(e.target.value) : "")}
                    className={crmInputClass}
                  >
                    <option value="">선택</option>
                    {staffList
                      .filter((s) => s.status === "active")
                      .map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.display_name} ({s.role})
                        </option>
                      ))}
                  </select>
                </CrmField>
                <CrmField label="결제 수단">
                  <select
                    value={eMethod}
                    onChange={(e) => setEMethod(e.target.value)}
                    className={crmInputClass}
                  >
                    {(["card", "cash", "transfer", "etc"] as const).map((m) => (
                      <option key={m} value={m}>
                        {PAYMENT_METHOD_LABEL[m]}
                      </option>
                    ))}
                  </select>
                </CrmField>
                {eMethod === "etc" && (
                  <CrmField label="결제 수단 직접 입력">
                    <input
                      className={crmInputClass}
                      value={eMethodCustom}
                      onChange={(e) => setEMethodCustom(e.target.value)}
                      placeholder="예: 상품권"
                    />
                  </CrmField>
                )}
                <CrmField label="결제일">
                  <input
                    type="date"
                    className={crmInputClass}
                    value={ePaidAt}
                    onChange={(e) => setEPaidAt(e.target.value)}
                  />
                </CrmField>
                </>
                )}
                <CrmField label="시작일">
                  <input
                    type="date"
                    className={crmInputClass}
                    value={eStart}
                    onChange={(e) => setEStart(e.target.value)}
                  />
                </CrmField>
                <CrmField label="만료일">
                  <input
                    type="date"
                    className={crmInputClass}
                    value={eExpires}
                    onChange={(e) => setEExpires(e.target.value)}
                  />
                </CrmField>
              </div>
              {hasRecord && (
                <>
                  <label className="flex items-center gap-2 text-[13px] text-[#3A342A] dark:text-zinc-300">
                    <input type="checkbox" checked={eVat} onChange={(e) => setEVat(e.target.checked)} />
                    부가세 포함 금액
                  </label>
                  <CrmField label="메모">
                    <textarea
                      className={`${crmInputClass} min-h-[60px]`}
                      value={eMemo}
                      onChange={(e) => setEMemo(e.target.value)}
                    />
                  </CrmField>
                </>
              )}

              {/* 출석 마일리지 적립 — 이 회원의 이 회원권에만 개별 적용 */}
              {detail.kind === "membership" && (
                <div className="rounded-lg border border-[#E8E0D0] dark:border-zinc-800 bg-[#FBF7EB]/50 dark:bg-zinc-900/40 p-3 space-y-2">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={eMileageOn}
                      onChange={(e) => setEMileageOn(e.target.checked)}
                      className="w-4 h-4 accent-[#6B7B3A]"
                    />
                    <span className="text-[13px] font-semibold text-[#3A342A] dark:text-zinc-200">
                      출석 시 마일리지 적립
                    </span>
                  </label>
                  {eMileageOn && (
                    <CrmField label="1회 출석당 적립(P)">
                      <input
                        type="text"
                        inputMode="numeric"
                        className={`${crmInputClass} text-left`}
                        value={eMileageAmount ? formatWon(eMileageAmount) + "P" : ""}
                        onChange={(e) => setEMileageAmount(parseWon(e.target.value))}
                        placeholder="0P"
                      />
                    </CrmField>
                  )}
                  <p className="text-[11.5px] text-[#A89B80] leading-relaxed">
                    이 설정은 <strong>이 회원의 이 회원권에만</strong> 적용돼요(상품 원본·다른 회원과 무관).
                  </p>
                </div>
              )}

              {/* 1일 출석 가능 횟수 — 이 회원의 이 회원권에만 개별 적용 (상품관리와 같은 입력 방식) */}
              {detail.kind === "membership" && detail.dailyCheckInLimit != null && (
                <div className="rounded-lg border border-[#E8E0D0] dark:border-zinc-800 bg-[#FBF7EB]/50 dark:bg-zinc-900/40 p-3 space-y-2">
                  <div className="text-[13px] font-semibold text-[#3A342A] dark:text-zinc-200">
                    1일 출석 가능 횟수
                  </div>
                  <div className="flex items-center gap-3">
                    <div className="relative flex-1 max-w-[160px]">
                      <input
                        type="number"
                        min={1}
                        max={99}
                        disabled={eDailyUnlimited}
                        value={eDailyLimit}
                        onChange={(e) =>
                          setEDailyLimit(Math.min(99, Math.max(1, Number(e.target.value) || 1)))
                        }
                        className={`${crmInputClass} pr-9 disabled:opacity-50`}
                      />
                      <span className="absolute right-3 top-1/2 -translate-y-1/2 text-[13px] text-[#6B5D47] dark:text-zinc-400">
                        회
                      </span>
                    </div>
                    <label className="inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap">
                      <input
                        type="checkbox"
                        checked={eDailyUnlimited}
                        onChange={(e) => setEDailyUnlimited(e.target.checked)}
                        className="w-4 h-4 accent-[#6B7B3A]"
                      />
                      <span className="text-[13px] text-[#3A342A] dark:text-zinc-300">무제한</span>
                    </label>
                  </div>
                  <p className="text-[11.5px] text-[#A89B80] leading-relaxed">
                    하루에 이 회원권으로 입장할 수 있는 횟수예요. <strong>이 회원의 이 회원권에만</strong> 적용돼요(상품 원본·다른 회원과 무관).
                  </p>
                </div>
              )}

              <div className="flex gap-2">
                <button
                  onClick={saveEdit}
                  disabled={saving}
                  className="flex-1 px-4 py-2.5 rounded-lg bg-[#6B7B3A] text-white text-[13.5px] font-semibold hover:bg-[#5a6932] disabled:opacity-60"
                >
                  {saving ? "저장 중…" : "저장"}
                </button>
                <button
                  onClick={() => setEditing(false)}
                  className="px-4 py-2.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 text-[13.5px] text-[#6B5D47] dark:text-zinc-300"
                >
                  취소
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              {editable && detail.status === "valid" && (
                <div className="flex flex-wrap gap-2">
                  {canEdit && hasRecord && (
                    <button
                      onClick={startEdit}
                      className="flex-1 min-w-[46%] px-4 py-2.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 text-[#3A342A] dark:text-zinc-200 text-[13.5px] font-semibold hover:bg-[#F5F0E5] dark:hover:bg-zinc-800"
                    >
                      ✏️ 수정
                    </button>
                  )}
                  {isUnassignedLocker && (
                    <button
                      onClick={openLockerAssign}
                      className="flex-1 min-w-[46%] px-4 py-2.5 rounded-lg border border-[#6B7B3A] text-[#6B7B3A] dark:border-[#A8B87A] dark:text-[#A8B87A] text-[13.5px] font-semibold hover:bg-[#6B7B3A]/5"
                    >
                      🔑 락커배정
                    </button>
                  )}
                  {isAssignedLocker && (
                    <button
                      onClick={openMove}
                      className="flex-1 min-w-[46%] px-4 py-2.5 rounded-lg border border-[#6B7B3A] text-[#6B7B3A] dark:border-[#A8B87A] dark:text-[#A8B87A] text-[13.5px] font-semibold hover:bg-[#6B7B3A]/5"
                    >
                      🔁 락커 이동
                    </button>
                  )}
                  {isAssignedLocker && (
                    <button
                      onClick={openPw}
                      className="flex-1 min-w-[46%] px-4 py-2.5 rounded-lg border border-[#8B6BB1]/60 text-[#8B6BB1] dark:text-purple-300 text-[13.5px] font-semibold hover:bg-[#8B6BB1]/8"
                    >
                      🔒 비밀번호 수정
                    </button>
                  )}
                  {hasRecord &&
                    (detail.isPaused ? (
                      <button
                        onClick={doUnhold}
                        disabled={unholding}
                        className="flex-1 min-w-[46%] px-4 py-2.5 rounded-lg border border-[#B47B2A]/60 bg-[#B47B2A]/10 text-[#B47B2A] dark:text-amber-300 text-[13.5px] font-semibold hover:bg-[#B47B2A]/20 disabled:opacity-50"
                        title="홀딩 중 · 눌러서 해제"
                      >
                        {unholding ? "해제 중…" : "▶ 홀딩 해제"}
                      </button>
                    ) : (
                      <button
                        onClick={() => detail.id && detail.kind && onHold({ kind: detail.kind, id: detail.id })}
                        className="flex-1 min-w-[46%] px-4 py-2.5 rounded-lg border border-[#B47B2A]/50 text-[#B47B2A] dark:text-amber-300 text-[13.5px] font-semibold hover:bg-[#B47B2A]/5"
                      >
                        ⏸ 홀딩 (일시정지)
                      </button>
                    ))}
                </div>
              )}

              {/* 락커 이동 패널 (배정된 락커) */}
              {moveOpen && (
                <div className="rounded-lg border border-[#6B7B3A]/40 bg-[#6B7B3A]/5 p-3 space-y-2.5">
                  <div className="text-[12.5px] font-semibold text-[#3A342A] dark:text-zinc-200">
                    락커 이동 {detail.lockerAssignLabel ? `· 현재 ${detail.lockerAssignLabel}` : ""}
                  </div>
                  <div>
                    <div className="text-[11.5px] text-[#6B5D47] dark:text-zinc-400 mb-1">이동할 락커 구역</div>
                    <select
                      className={crmInputClass}
                      value={moveZone}
                      onChange={(e) => {
                        setMoveZone(e.target.value ? Number(e.target.value) : "");
                        setMoveTargetId("");
                        setMoveTargetLabel("");
                      }}
                    >
                      <option value="">구역 선택</option>
                      {zones.map((z) => (
                        <option key={z.zone_number} value={z.zone_number}>
                          {z.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <button
                    type="button"
                    disabled={moveZone === ""}
                    onClick={() => setMovePickerOpen(true)}
                    className="w-full px-4 py-2.5 rounded-lg border border-[#6B7B3A] text-[#6B7B3A] dark:border-[#A8B87A] dark:text-[#A8B87A] text-[13px] font-semibold hover:bg-[#6B7B3A]/5 disabled:opacity-50"
                  >
                    {moveTargetLabel ? `이동할 락커: ${moveTargetLabel} · 다시 선택` : "락커 선택하기 (배치도)"}
                  </button>
                  <p className="text-[11.5px] text-[#A89B80]">
                    회원·기간·비밀번호가 선택한 빈 락커로 옮겨지고 지금 락커는 비워집니다. (비밀번호는 그대로 유지)
                  </p>
                  <div className="flex gap-2">
                    <button
                      onClick={doMove}
                      disabled={moving || !moveTargetId}
                      className="flex-1 px-4 py-2 rounded-lg bg-[#6B7B3A] text-white text-[13px] font-semibold hover:bg-[#5a6932] disabled:opacity-50"
                    >
                      {moving ? "이동 중…" : "이 락커로 이동"}
                    </button>
                    <button
                      onClick={() => setMoveOpen(false)}
                      className="px-4 py-2 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 text-[13px] text-[#6B5D47] dark:text-zinc-300"
                    >
                      취소
                    </button>
                  </div>
                </div>
              )}

              {/* 비밀번호 수정 패널 (배정된 락커) */}
              {pwOpen && (
                <div className="rounded-lg border border-[#8B6BB1]/40 bg-[#8B6BB1]/5 p-3 space-y-2.5">
                  <div className="text-[12.5px] font-semibold text-[#3A342A] dark:text-zinc-200">
                    비밀번호 수정 {detail.lockerAssignLabel ? `· ${detail.lockerAssignLabel}` : ""}
                  </div>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={pwValue}
                    onChange={(e) => setPwValue(e.target.value)}
                    placeholder="비밀번호 (비우고 저장하면 삭제)"
                    className={crmInputClass}
                  />
                  <p className="text-[11.5px] text-[#A89B80]">락커 관리 페이지에도 동일하게 반영됩니다.</p>
                  <div className="flex gap-2">
                    <button
                      onClick={savePw}
                      disabled={savingPw}
                      className="flex-1 px-4 py-2 rounded-lg bg-[#8B6BB1] text-white text-[13px] font-semibold hover:bg-[#7a5ca0] disabled:opacity-50"
                    >
                      {savingPw ? "저장 중…" : "저장"}
                    </button>
                    <button
                      onClick={() => setPwOpen(false)}
                      className="px-4 py-2 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 text-[13px] text-[#6B5D47] dark:text-zinc-300"
                    >
                      취소
                    </button>
                  </div>
                </div>
              )}
              <LockerPickerModal
                open={movePickerOpen}
                zone={moveZone === "" ? null : moveZone}
                excludeLockerId={detail.lockerAssignId ?? null}
                onPick={(l) => {
                  setMoveTargetId(l.id);
                  setMoveTargetLabel(`${l.zone_name} ${l.number}번`);
                  setMovePickerOpen(false);
                }}
                onClose={() => setMovePickerOpen(false)}
              />

              {/* 락커 배정 패널 (미배정 락커 대여권) */}
              {lockerAssignOpen && (
                <div className="rounded-lg border border-[#6B7B3A]/40 bg-[#6B7B3A]/5 p-3 space-y-2.5">
                  <div className="text-[12.5px] font-semibold text-[#3A342A] dark:text-zinc-200">
                    락커 배정 · 기간 {detail.startDate ?? "—"} ~ {detail.expiresAt ?? "—"}
                  </div>
                  {/* 배정할 락커 구역 */}
                  <div>
                    <div className="text-[11.5px] text-[#6B5D47] dark:text-zinc-400 mb-1">배정할 락커 구역</div>
                    <select
                      className={crmInputClass}
                      value={pickedZone}
                      onChange={(e) => {
                        setPickedZone(e.target.value ? Number(e.target.value) : "");
                        setPickedLockerId("");
                        setPickedLockerLabel("");
                      }}
                    >
                      <option value="">구역 선택</option>
                      {zones.map((z) => (
                        <option key={z.zone_number} value={z.zone_number}>
                          {z.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  {/* 락커 선택하기 → 배치도 모달 */}
                  <button
                    type="button"
                    disabled={pickedZone === ""}
                    onClick={() => setLockerPickerOpen(true)}
                    className="w-full px-4 py-2.5 rounded-lg border border-[#6B7B3A] text-[#6B7B3A] dark:border-[#A8B87A] dark:text-[#A8B87A] text-[13px] font-semibold hover:bg-[#6B7B3A]/5 disabled:opacity-50"
                  >
                    {pickedLockerLabel ? `선택: ${pickedLockerLabel} · 다시 선택` : "락커 선택하기 (배치도)"}
                  </button>
                  {/* 락커 비밀번호 (락커관리 연동) */}
                  <div>
                    <div className="text-[11.5px] text-[#6B5D47] dark:text-zinc-400 mb-1">락커 비밀번호</div>
                    <input
                      type="text"
                      inputMode="numeric"
                      value={lockerPassword}
                      onChange={(e) => setLockerPassword(e.target.value)}
                      placeholder="비밀번호 (선택) — 락커 관리에도 함께 반영됩니다"
                      className={crmInputClass}
                    />
                    <p className="mt-1 text-[11px] text-[#A89B80]">
                      {pickedLockerId
                        ? lockerPassword
                          ? "선택한 자리에 설정된 비밀번호예요. 그대로 두면 유지되고, 고치면 변경됩니다."
                          : "선택한 자리에 설정된 비밀번호가 없어요. 비워 두면 비밀번호 없이 배정됩니다."
                        : "락커를 선택하면 그 자리의 비밀번호가 표시됩니다."}
                    </p>
                  </div>
                  <div className="flex gap-2">
                    <button
                      onClick={assignLocker}
                      disabled={assigningLocker || !pickedLockerId}
                      className="flex-1 px-4 py-2 rounded-lg bg-[#6B7B3A] text-white text-[13px] font-semibold hover:bg-[#5a6932] disabled:opacity-50"
                    >
                      {assigningLocker ? "배정 중…" : "배정하기"}
                    </button>
                    <button
                      onClick={() => setLockerAssignOpen(false)}
                      className="px-4 py-2 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 text-[13px] text-[#6B5D47] dark:text-zinc-300"
                    >
                      취소
                    </button>
                  </div>
                </div>
              )}
              <LockerPickerModal
                open={lockerPickerOpen}
                zone={pickedZone === "" ? null : pickedZone}
                onPick={(l) => {
                  setPickedLockerId(l.id);
                  setPickedLockerLabel(`${l.zone_name} ${l.number}번`);
                  // 🚨 그 자리에 이미 설정된 비밀번호를 그대로 보여준다(없으면 비움).
                  //    직원이 고치지 않으면 저장 시에도 그 값이 유지된다.
                  setLockerPassword(l.password ?? "");
                  setLockerPickerOpen(false);
                }}
                onClose={() => setLockerPickerOpen(false)}
              />
              <div className="flex gap-2">
                {editable && (hasRecord ? canEdit : canEditLocker) && (
                  <button
                    onClick={startEdit}
                    className="flex-1 px-4 py-2.5 rounded-lg border border-[#6B7B3A] text-[#6B7B3A] dark:border-[#A8B87A] dark:text-[#A8B87A] text-[13.5px] font-semibold hover:bg-[#6B7B3A]/5"
                  >
                    수정
                  </button>
                )}
                {editable && canRefund && detail.status === "valid" && (
                  <button
                    onClick={() => setRefundOpen(true)}
                    disabled={refunding}
                    className="flex-1 px-4 py-2.5 rounded-lg border border-red-200 dark:border-red-900 text-red-700 dark:text-red-300 text-[13.5px] font-semibold hover:bg-red-50 disabled:opacity-60"
                  >
                    {refunding ? "처리 중…" : "환불"}
                  </button>
                )}
                <button
                  onClick={onClose}
                  className="flex-1 px-4 py-2.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 text-[13.5px] font-semibold text-[#3A342A] dark:text-zinc-300 hover:bg-[#F5F0E5]"
                >
                  닫기
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </CrmModal>
    <ContractRequestPickerModal
      open={contractPickerOpen}
      memberId={memberId}
      membershipId={detail?.kind === "membership" ? detail.id : undefined}
      onClose={() => setContractPickerOpen(false)}
    />
    <RefundDialog
      open={refundOpen}
      productName={detail?.name ?? (detail?.kind === "rental" ? "대여권" : "회원권")}
      paidWon={finalPaidWon}
      mileageUsed={detail?.mileageUsed ?? 0}
      busy={refunding}
      error={error}
      notice={[
        "결제내역에 환불 이력이 남고, 누적 결제에서 환불액만큼 빠집니다",
        "환불 후에는 유효 상품 목록에서 제외됩니다",
        "⚠️ 카드 대금은 자동으로 돌아가지 않습니다 — PG(토스)에서 따로 취소해 주세요",
      ]}
      onClose={() => setRefundOpen(false)}
      onSubmit={(won, reason, restoreMileage) => void refund(won, reason, restoreMileage)}
    />
    </>
  );
}

type UsageType = "membership" | "locker" | "apparel";

const USAGE_TABS: { key: UsageType; label: string }[] = [
  { key: "membership", label: "회원권" },
  { key: "locker", label: "락커" },
  { key: "apparel", label: "운동복" },
];

// 묶음 구성 상품 (crm_products.components 항목)
interface BundleComp {
  type: string;
  name?: string;
  price_won?: number;
  billing_mode?: string;
  duration_value?: number;
  duration_unit?: string;
  total_sessions?: number;
  session_minutes?: number;
  group_capacity?: number;
}

// 무기한 만료 sentinel (count 기반 구성 수강권은 기간 개념이 없어 무기한으로).
const UNLIMITED_EXPIRY = "9999-12-31";

function addDaysYmd(startYmd: string, days: number): string {
  const d = new Date(`${startYmd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + Math.max(1, days));
  return d.toISOString().slice(0, 10);
}

/**
 * 묶음 구성 상품 1건을 유형에 맞는 API로 발급. (판매 시 부모 상품과 함께 발급)
 * membership → /api/crm/memberships, locker·apparel → /api/crm/rentals,
 * personal·group(수강권) → /api/crm/passes (담당강사=판매자 기본).
 */
async function postBundleComponent(
  comp: BundleComp,
  args: {
    memberId: number;
    sellerId: number;
    trainerId: number;
    startDate: string;
    purchaseDate: string;
    paymentMethod: string;
    paymentCustom?: string;
    token: string;
  }
): Promise<{ ok: boolean; error?: string }> {
  const headers = {
    authorization: `Bearer ${args.token}`,
    "content-type": "application/json",
  };
  const name = (comp.name || "").trim() || "구성 상품";
  const price = Math.max(0, Math.floor(comp.price_won ?? 0));
  const isCount = comp.billing_mode === "count";
  // 기간제 구성 상품: duration_value + duration_unit(일/개월/년) → 일수로 환산 (12개월=365)
  const durationDays = unitToDays(
    Math.max(0, Math.floor(comp.duration_value ?? 0)),
    comp.duration_unit ?? "day"
  );
  const expires = isCount
    ? UNLIMITED_EXPIRY
    : computeExpiryYmd(args.startDate, comp.duration_value ?? 0, comp.duration_unit ?? "day");
  try {
    let res: Response;
    if (comp.type === "membership") {
      res = await fetch("/api/crm/memberships", {
        method: "POST",
        headers,
        body: JSON.stringify({
          member_id: args.memberId,
          seller_member_id: args.sellerId,
          plan_name: name,
          duration_days: durationDays || 30,
          price_won: price,
          payment_method: args.paymentMethod,
          payment_method_custom: args.paymentCustom,
          start_date: args.startDate,
          purchased_at: args.purchaseDate,
          expires_at: expires,
        }),
      });
    } else if (comp.type === "apparel") {
      res = await fetch("/api/crm/rentals", {
        method: "POST",
        headers,
        body: JSON.stringify({
          member_id: args.memberId,
          seller_member_id: args.sellerId,
          item_name: name,
          price_won: price,
          payment_method: args.paymentMethod,
          payment_method_custom: args.paymentCustom,
          start_date: args.startDate,
          purchased_at: args.purchaseDate,
          expires_at: expires,
        }),
      });
    } else if (comp.type === "locker") {
      // 묶음에 락커가 포함된 경우: 회원이 이미 배정받은 락커가 있으면
      // 그 자리를 그대로 이어서(기간 연장) 배정한다(미배정 방지).
      // 시작일 = 기존 락커 만료 다음날부터 체인(없으면 부모 시작일).
      let lockerStart = args.startDate;
      let existingLocker:
        | { id: number; zone_name: string; number: number; expires_at?: string | null }
        | null = null;
      try {
        const [nsRes, ofRes] = await Promise.all([
          fetch(`/api/crm/members/${args.memberId}/next-start?type=locker`, { headers }),
          fetch(`/api/crm/lockers/of-member?member_id=${args.memberId}`, {
            headers,
            cache: "no-store",
          }),
        ]);
        const ns = await nsRes.json().catch(() => ({}));
        if (nsRes.ok && ns?.start_date && ns?.chained) lockerStart = ns.start_date;
        const of = await ofRes.json().catch(() => ({}));
        const lks: Array<{ id: number; zone_name: string; number: number; expires_at?: string | null }> =
          Array.isArray(of?.lockers) ? of.lockers : [];
        // 만료일이 가장 늦은(가장 최근) 배정 락커 선택
        existingLocker =
          lks
            .slice()
            .sort((a, b) =>
              String(b.expires_at ?? "").localeCompare(String(a.expires_at ?? ""))
            )[0] ?? null;
      } catch {
        /* 조회 실패 시 미배정 대여권만 생성(기존 동작) */
      }
      const lockerExpires = computeExpiryYmd(lockerStart, comp.duration_value ?? 0, comp.duration_unit ?? "day");
      res = await fetch("/api/crm/rentals", {
        method: "POST",
        headers,
        body: JSON.stringify({
          member_id: args.memberId,
          seller_member_id: args.sellerId,
          item_name: name,
          price_won: price,
          payment_method: args.paymentMethod,
          payment_method_custom: args.paymentCustom,
          start_date: lockerStart,
          purchased_at: args.purchaseDate,
          expires_at: lockerExpires,
          memo: existingLocker
            ? `${existingLocker.zone_name} ${existingLocker.number}번`
            : "구역 미배정",
        }),
      });
      const rentalData = await res.json().catch(() => ({}));
      if (!res.ok) return { ok: false, error: rentalData?.error || `${name} 발급 실패` };
      // 기존 락커를 같은 자리로 이어서 연장 배정
      if (existingLocker) {
        const aRes = await fetch(`/api/crm/lockers/${existingLocker.id}`, {
          method: "PATCH",
          headers,
          body: JSON.stringify({
            action: "assign",
            member_id: args.memberId,
            start_date: lockerStart,
            expires_at: lockerExpires,
          }),
        });
        if (!aRes.ok) {
          const ad = await aRes.json().catch(() => ({}));
          return { ok: false, error: ad?.error || "락커 이어배정 실패" };
        }
      }
      return { ok: true };
    } else {
      // personal | group (수강권)
      const totalSessions = Math.max(0, Math.floor(comp.total_sessions ?? 0));
      res = await fetch("/api/crm/passes", {
        method: "POST",
        headers,
        body: JSON.stringify({
          member_id: args.memberId,
          trainer_member_id: args.trainerId,
          seller_member_id: args.sellerId,
          issue_type: "new",
          lesson_kind: isCount ? `${name}(${totalSessions}회)` : name,
          total_sessions: totalSessions,
          session_minutes: Math.max(0, Math.floor(comp.session_minutes ?? 0)) || 50,
          price_won: price,
          payment_method: args.paymentMethod,
          payment_method_custom: args.paymentCustom,
          issued_at: args.purchaseDate,
          start_date: args.startDate,
          expires_at: expires,
          billing_mode: isCount ? "count" : "period",
          group_capacity:
            comp.type === "group" ? Math.max(2, Math.floor(comp.group_capacity ?? 0) || 2) : 1,
        }),
      });
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, error: data?.error || `${name} 발급 실패` };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "네트워크 오류" };
  }
}

interface UsageProduct {
  id: number;
  name: string;
  price_won: number;
  duration_value: number | null;
  duration_unit: string | null;
  mileage_earn: number;
  mileage_usable: boolean;
  attendance_mileage_earn?: number;
  components?: BundleComp[];
}
interface VacantLocker {
  id: number;
  zone_id: number;
  zone_name: string;
  number: number;
  /** 그 자리에 설정돼 있는 비밀번호 (lockers.edit 권한자에게만 내려온다) */
  password?: string | null;
}
interface PassProduct {
  id: number;
  name: string;
  price_won: number;
  total_sessions: number | null;
  session_minutes: number | null;
  service_days: number | null;
  duration_value: number | null;
  duration_unit: string | null;
  type?: string;
  capacity?: number | null;
  components?: BundleComp[];
  /** 상품관리 '이 상품 구매 시 마일리지 사용 허용' (없으면 허용) */
  mileage_usable?: boolean;
}

function UsageIssueModal({
  open,
  onClose,
  memberId,
  memberMileage,
  staffList,
  onSuccess,
}: {
  open: boolean;
  onClose: () => void;
  memberId: number;
  memberMileage: number;
  staffList: { id: number; display_name: string; role: string; status: string }[];
  myMemberId?: number | null;
  onSuccess: () => void;
}) {
  const { getIdToken } = useAuth();
  const [type, setType] = useState<UsageType>("membership");
  const [name, setName] = useState("");
  const [priceWon, setPriceWon] = useState(0);
  const [mileageEarn, setMileageEarn] = useState(0);
  const [mileageUsable, setMileageUsable] = useState(true);
  const [attendanceMileageEarn, setAttendanceMileageEarn] = useState(0);
  const [mileageUse, setMileageUse] = useState(0);
  const [discountWon, setDiscountWon] = useState(0);
  // 적용한 쿠폰 — 할인 금액 칸을 채우고, 결제 시 서버가 사용 처리
  const [coupon, setCoupon] = useState<AppliedCoupon | null>(null);
  const [vatIncluded, setVatIncluded] = useState(true);
  const [paymentMethod, setPaymentMethod] = useState<"cash" | "card" | "transfer" | "etc">("card");
  const [paymentCustom, setPaymentCustom] = useState("");
  // 상품 선택 전에는 비어 있음. 상품 픽 → applyProduct 에서 자동 채움.
  const [startDate, setStartDate] = useState("");
  // 구매일(결제일) — 실제 구매/결제가 일어난 날. 기본 오늘(KST). 시작일과 별개(이어붙이기 등에서 다름).
  const [purchaseDate, setPurchaseDate] = useState(
    () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10)
  );
  const [durationDays, setDurationDays] = useState<number>(0);
  // 개월/년 상품은 달력 기준 만료 계산을 위해 원본 value+unit 도 추적. 일수 직접입력이면 unit=day.
  const [durationUnit, setDurationUnit] = useState<string>("day");
  const [durationValue, setDurationValue] = useState<number>(0);
  const [memo, setMemo] = useState("");
  const [sellerId, setSellerId] = useState<number | "">("");
  const [products, setProducts] = useState<UsageProduct[]>([]);
  const [lockers, setLockers] = useState<VacantLocker[]>([]);
  const [lockerZone, setLockerZone] = useState<number | "">("");
  const [lockerId, setLockerId] = useState<number | "">("");
  const [lockerPassword, setLockerPassword] = useState("");
  // 회수 전 기존 배정 락커(만료 포함) — 있으면 그 자리를 이어서 배정하고 비밀번호를 유지한다.
  const [existingLocker, setExistingLocker] = useState<
    { id: number; zone_id: number; zone_name: string; number: number; password: string | null } | null
  >(null);
  const [showProducts, setShowProducts] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  // 판매자 미선택 → 결제 창 가운데에 잠깐 안내
  const [centerAlertNode, showCenterAlert] = useCrmCenterAlert();

  // 장바구니 — 여러 상품을 한 번의 결제로 처리하기 위한 스냅샷 배열
  interface CartLine {
    key: string;
    type: UsageType;
    name: string;
    priceWon: number;
    discountWon: number;
    mileageEarn: number;
    mileageUse: number;
    attendanceMileageEarn: number;
    mileageUsable: boolean;
    vatIncluded: boolean;
    startDate: string;
    purchaseDate: string;
    durationDays: number;
    durationValue: number;
    durationUnit: string;
    lockerId?: number;
    lockerLabel?: string;
    lockerPassword?: string;
    paymentMethod: "cash" | "card" | "transfer" | "etc";
    paymentCustom?: string;
    sellerId: number;
    memo: string;
    // 묶음 구성 상품 — 이 라인 발급 시 함께 발급될 상품들
    components?: BundleComp[];
    // 쿠폰 — 이 라인에 적용한 쿠폰(발급 시 서버가 사용 처리)
    productId?: number | null;
    couponIssueId?: number;
    couponLabel?: string;
  }
  const [cart, setCart] = useState<CartLine[]>([]);
  // 시작일 일괄변경 모달
  const [bulkStartOpen, setBulkStartOpen] = useState(false);
  const [bulkStartDate, setBulkStartDate] = useState("");
  // 현재 폼에 선택된 상품의 묶음 구성 (담기/결제 시 라인에 실려 함께 발급)
  const [pickedComponents, setPickedComponents] = useState<BundleComp[]>([]);
  // 목록에서 선택한 상품 id (선택 여부 시각 표시용)
  const [pickedProductId, setPickedProductId] = useState<number | null>(null);
  // 라인 합계 = (상품 순금액) + (구성 상품 가격 합)
  const lineTotal = (c: CartLine) =>
    // money-ok: 발급 폼·장바구니의 priceWon=정가 입력값(DB price_won 아님)
    Math.max(0, c.priceWon - c.discountWon) +
    (c.components ?? []).reduce((s, k) => s + Math.max(0, Math.floor(k.price_won ?? 0)), 0);
  const cartTotalPrice = cart.reduce((s, c) => s + lineTotal(c), 0);
  // 묶음에 이미 든 락커·운동복을 같은 기간에 따로 또 담았는지 (경고만, 막지 않음)
  const cartDupWarnings = findBundleDupWarnings(cart);
  const cartTotalMileageEarn = cart.reduce((s, c) => s + c.mileageEarn, 0);

  // 결제 단위 "보유 마일리지 사용": 체크 시 회원 보유 마일리지를 총액 한도 내에서 적용해 결제액 차감.
  // 미체크 시 원래 금액 그대로. 적용 마일리지는 결제 시 회원 잔고에서 차감되고 회원 로그에 남는다.
  const [useOwnedMileage, setUseOwnedMileage] = useState(false);
  // 사용할 마일리지 직접 입력값 (체크 시 노출). 체크 켤 때 최대치로 프리필, 이후 사용자가 조정.
  const [mileageUseInput, setMileageUseInput] = useState(0);
  const ownedMileage = Math.max(0, memberMileage);
  // 장바구니가 있으면 장바구니 합계, 없으면 현재 폼 항목(바로 결제) 순금액 + 묶음 구성 가격 합.
  const formNetPrice = name.trim()
    // money-ok: 발급 폼·장바구니의 priceWon=정가 입력값(DB price_won 아님)
    ? Math.max(0, priceWon - discountWon) +
      pickedComponents.reduce((s, k) => s + Math.max(0, Math.floor(k.price_won ?? 0)), 0)
    : 0;
  const checkoutTotal = cart.length > 0 ? cartTotalPrice : formNetPrice;
  // 마일리지 사용이 가능한 금액 = 사용 제한 상품(mileage_usable=false)을 뺀 합계.
  const mileageEligibleTotal =
    cart.length > 0
      ? cart.reduce((s, c) => s + (c.mileageUsable === false ? 0 : lineTotal(c)), 0)
      : mileageUsable
        ? formNetPrice
        : 0;
  // 적용 가능한 최대 마일리지 = 보유량과 사용 가능 금액 중 작은 값.
  const maxApplicableMileage = Math.min(ownedMileage, mileageEligibleTotal);
  // 장바구니가 비어 폼 항목을 바로 결제하는 경우, 폼에 입력한 마일리지도 결제 단위 사용액으로 합산.
  // (장바구니에 담으면 담는 시점에 아래 mileageUseInput 으로 승격되므로 중복 계산되지 않는다.)
  const formMileageUse =
    cart.length === 0 && mileageUsable ? Math.max(0, Math.floor(mileageUse) || 0) : 0;
  const appliedOwnedMileage = Math.min(
    maxApplicableMileage,
    (useOwnedMileage ? Math.max(0, Math.floor(mileageUseInput) || 0) : 0) + formMileageUse
  );
  const finalPayAmount = Math.max(0, checkoutTotal - appliedOwnedMileage);

  // 결제 성공 직후: 전자계약서 작성 여부 묻는 다이얼로그
  const [contractPromptOpen, setContractPromptOpen] = useState(false);
  const [contractPickerOpen, setContractPickerOpen] = useState(false);
  interface ContractTpl {
    id: number;
    category: string;
    title: string;
  }
  const [contractTemplates, setContractTemplates] = useState<ContractTpl[]>([]);
  const [contractTplLoading, setContractTplLoading] = useState(false);

  const resetFormOnly = () => {
    setName("");
    setPriceWon(0);
    setDiscountWon(0);
    setCoupon(null);
    setMileageEarn(0);
    setMileageUsable(true);
    setMileageUse(0);
    setStartDate("");
    setDurationDays(0);
    setDurationUnit("day");
    setDurationValue(0);
    setMemo("");
    setLockerZone("");
    setLockerId("");
    setLockerPassword("");
    setPickedComponents([]);
    setPickedProductId(null);
    setError("");
  };

  const addToCart = (): string | null => {
    if (!name.trim()) {
      return type === "membership"
        ? "회원권 상품을 선택하거나 입력해 주세요"
        : type === "locker"
          ? "락커 상품을 선택하거나 입력해 주세요"
          : "대여 상품을 선택하거나 입력해 주세요";
    }
    // 락커는 배정(구역/자리)을 결제 후로 미룰 수 있음 → 필수 아님.
    if (!startDate) return "시작일을 선택해 주세요";
    if (!durationDays || durationDays < 1) return "이용 기간을 입력해 주세요";
    if (!expiresAt) return "기간을 확인해 주세요";
    if (!sellerId) {
      showCenterAlert("판매자를 선택해 주세요");
      return "판매자를 선택해 주세요";
    }
    const loc = type === "locker" && lockerId
      ? lockers.find((l) => l.id === lockerId)
      : null;
    const line: CartLine = {
      key: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      type,
      name: name.trim(),
      priceWon,
      discountWon,
      mileageEarn,
      mileageUse,
      attendanceMileageEarn,
      mileageUsable,
      vatIncluded,
      startDate,
      purchaseDate: purchaseDate || new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10),
      durationDays,
      durationValue: durationValue > 0 ? durationValue : durationDays,
      durationUnit: durationValue > 0 ? durationUnit : "day",
      lockerId: type === "locker" && lockerId ? Number(lockerId) : undefined,
      lockerLabel: loc ? `${loc.zone_name} ${loc.number}번` : undefined,
      lockerPassword: type === "locker" ? lockerPassword : undefined,
      paymentMethod,
      paymentCustom: paymentMethod === "etc" ? paymentCustom : undefined,
      sellerId: Number(sellerId),
      memo,
      productId: pickedProductId,
      couponIssueId: coupon?.issueId,
      couponLabel: coupon?.label,
      components: pickedComponents.length ? pickedComponents : undefined,
    };
    const nextCart = [...cart, line];
    setCart(nextCart);
    // 폼에 입력한 마일리지는 결제 단위 사용액으로 승격 —
    // 담는 즉시 '보유 마일리지 사용' 체크 + 사용할 마일리지 자동 입력 + 총 결제 금액에 반영.
    if (line.mileageUse > 0) syncMileageFromCart(nextCart);
    resetFormOnly();
    return null;
  };

  /** 장바구니 라인들에 입력된 마일리지 합계를 결제 단위 사용액에 반영 (담기·제거 시 호출) */
  const syncMileageFromCart = (lines: CartLine[]) => {
    const sum = lines.reduce(
      (acc, c) => acc + (c.mileageUsable === false ? 0 : Math.max(0, Math.floor(c.mileageUse) || 0)),
      0
    );
    setUseOwnedMileage(sum > 0);
    setMileageUseInput(Math.min(sum, ownedMileage));
  };

  const expiresAt = (() => {
    if (!startDate) return "";
    // 개월/년은 달력 기준(시작일+N개월-1일), 일수는 그대로. 일수 직접입력이면 unit=day.
    if (durationValue > 0) return computeExpiryYmd(startDate, durationValue, durationUnit);
    return computeExpiryYmd(startDate, Math.max(1, durationDays), "day");
  })();

  // 초기화
  useEffect(() => {
    if (open) {
      setType("membership");
      setName("");
      setPriceWon(0);
      setDiscountWon(0);
      setCoupon(null);
      setMileageEarn(0);
      setMileageUsable(true);
      setMileageUse(0);
      setVatIncluded(true);
      setPaymentMethod("card");
      setPaymentCustom("");
      // 상품 선택 전엔 비어 있게 (applyProduct 가 채움)
      setStartDate("");
      // 구매일은 매 오픈마다 오늘(KST)로 초기화
      setPurchaseDate(new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10));
      setDurationDays(0);
      setDurationUnit("day");
      setDurationValue(0);
      setMemo("");
      setLockerZone("");
      setLockerId("");
      setLockerPassword("");
      // 🚨 판매자는 자동으로 채우지 않는다 — 열 때마다 비우고 직접 고르게 (2026-11-09)
      setSellerId("");
      setCart([]);
      setError("");
    }
  }, [open]);


  // 타입별 상품 카탈로그 로드 (프리필용)
  //   + 유형이 바뀌면 왼쪽 폼을 초기화(이전 유형의 상품/기간/금액 잔재 제거).
  //     장바구니(cart)/공통 결제 정보(sellerId, paymentMethod)는 그대로 유지.
  useEffect(() => {
    if (!open) return;
    setName("");
    setPriceWon(0);
    setDiscountWon(0);
    setCoupon(null);
    setMileageEarn(0);
    setMileageUsable(true);
    setMileageUse(0);
    setStartDate("");
    setDurationDays(0);
    setDurationUnit("day");
    setDurationValue(0);
    setMemo("");
    setLockerZone("");
    setLockerId("");
    setLockerPassword("");
    setPickedComponents([]);
    setPickedProductId(null);
    (async () => {
      const token = await getIdToken();
      if (!token) return;
      const productType = type === "apparel" ? "apparel" : type; // membership | locker | apparel
      const res = await fetch(`/api/crm/products?type=${productType}&sellable=1`, {
        headers: { authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      if (res.ok) {
        const data = await res.json();
        setProducts(data.products ?? []);
      }
      if (type === "locker") {
        const [lr, mr] = await Promise.all([
          fetch("/api/crm/lockers/vacant", {
            headers: { authorization: `Bearer ${token}` },
            cache: "no-store",
          }),
          // 회수 전 기존 락커 조회(만료여도 state='assigned' 라 vacant 에는 안 잡힘)
          fetch(`/api/crm/lockers/of-member?member_id=${memberId}`, {
            headers: { authorization: `Bearer ${token}` },
            cache: "no-store",
          }),
        ]);
        const vacant: VacantLocker[] = lr.ok ? (await lr.json()).lockers ?? [] : [];
        const mine = mr.ok ? (await mr.json()).lockers ?? [] : [];
        const held = mine[0]
          ? {
              id: mine[0].id,
              zone_id: mine[0].zone_id,
              zone_name: mine[0].zone_name,
              number: mine[0].number,
              password: mine[0].password ?? null,
            }
          : null;
        setExistingLocker(held);
        if (held) {
          // 기존 자리를 선택지에 포함(빈 자리 목록엔 없으므로 주입) + 자동 이어서 배정 + 비밀번호 유지
          setLockers([
            {
              id: held.id,
              zone_id: held.zone_id,
              zone_name: held.zone_name,
              number: held.number,
              password: held.password,
            },
            ...vacant.filter((v) => v.id !== held.id),
          ]);
          setLockerZone(held.zone_id);
          setLockerId(held.id);
          setLockerPassword(held.password ?? "");
        } else {
          setLockers(vacant);
        }
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, type]);

  // 같은 종류의 유효한 이용권이 이미 있으면 그 만료 다음날부터 이어서 시작(없으면 오늘).
  const fetchChainedStart = async (t: UsageType): Promise<string> => {
    const today = new Date().toISOString().slice(0, 10);
    try {
      const token = await getIdToken();
      if (!token) return today;
      const res = await fetch(`/api/crm/members/${memberId}/next-start?type=${t}`, {
        headers: { authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      if (res.ok) {
        const d = await res.json();
        return (d.start_date as string) || today;
      }
    } catch {
      /* ignore */
    }
    return today;
  };

  const applyProduct = (p: UsageProduct) => {
    // 상품이 바뀌면 쿠폰 적용 조건도 달라진다 → 붙어 있던 쿠폰과 그 할인은 떼어낸다
    if (coupon) {
      setCoupon(null);
      setDiscountWon(0);
    }
    setName(p.name);
    setPriceWon(p.price_won ?? 0);
    setMileageEarn(p.mileage_earn ?? 0);
    setMileageUsable(p.mileage_usable !== false);
    setAttendanceMileageEarn(p.attendance_mileage_earn ?? 0);
    setPickedComponents(p.components ?? []);
    setPickedProductId(p.id);
    if (p.mileage_usable === false) setMileageUse(0);
    // 시작일: 기존 같은 종류 이용권이 있으면 만료 다음날, 없으면 오늘 (사용자가 이후 수정 가능)
    setStartDate(new Date().toISOString().slice(0, 10)); // 즉시 fallback
    fetchChainedStart(type).then(setStartDate);
    if (p.duration_value && p.duration_unit) {
      // 개월/년 상품은 원본 value+unit 유지(달력 만료). 일수 표시는 unitToDays 로.
      setDurationDays(Math.max(1, unitToDays(p.duration_value, p.duration_unit)));
      setDurationUnit(p.duration_unit);
      setDurationValue(p.duration_value);
    } else {
      // 기간 미설정 상품은 기본 30일로
      setDurationDays(30);
      setDurationUnit("day");
      setDurationValue(30);
    }
  };

  // 단일 CartLine 을 서버에 발급.
  const postLine = async (
    line: CartLine,
    headers: { authorization: string; "content-type": string }
  ): Promise<{ ok: boolean; error?: string }> => {
    const lineExpires = (() => {
      if (!line.startDate) return "";
      // 개월/년은 달력 기준(시작일+N개월-1일), 일수는 그대로.
      if (line.durationValue > 0) return computeExpiryYmd(line.startDate, line.durationValue, line.durationUnit);
      return computeExpiryYmd(line.startDate, Math.max(1, line.durationDays), "day");
    })();
    try {
      let res: Response;
      // 서버 스키마상 price_won = 실결제(할인 후) 로 저장돼야 함.
      // detail 팝업이 '정가 = price_won + discount_won' 로 역산하므로,
      // 클라이언트에서 net(=정가-할인) 을 계산해 price_won 으로 보낸다.
      // money-ok: 발급 폼·장바구니의 priceWon=정가 입력값(DB price_won 아님)
      const linePriceNet = Math.max(0, (line.priceWon ?? 0) - (line.discountWon ?? 0));
      if (line.type === "membership") {
        res = await fetch("/api/crm/memberships", {
          method: "POST",
          headers,
          body: JSON.stringify({
            member_id: memberId,
            seller_member_id: line.sellerId,
            plan_name: line.name,
            duration_days: line.durationDays,
            price_won: linePriceNet,
            discount_won: line.discountWon,
            coupon_issue_id: line.couponIssueId,
            coupon_product_type: line.type,
            coupon_product_id: line.productId ?? undefined,
            mileage_earned: line.mileageEarn,
            mileage_used: line.mileageUse,
            attendance_mileage_earn: line.attendanceMileageEarn,
            vat_included: line.vatIncluded,
            payment_method: line.paymentMethod,
            payment_method_custom: line.paymentCustom,
            start_date: line.startDate,
            purchased_at: line.purchaseDate,
            expires_at: lineExpires,
            memo: line.memo || undefined,
          }),
        });
      } else if (line.type === "apparel") {
        res = await fetch("/api/crm/rentals", {
          method: "POST",
          headers,
          body: JSON.stringify({
            member_id: memberId,
            seller_member_id: line.sellerId,
            item_name: line.name,
            price_won: linePriceNet,
            discount_won: line.discountWon,
            coupon_issue_id: line.couponIssueId,
            coupon_product_type: line.type,
            coupon_product_id: line.productId ?? undefined,
            mileage_earned: line.mileageEarn,
            mileage_used: line.mileageUse,
            vat_included: line.vatIncluded,
            payment_method: line.paymentMethod,
            payment_method_custom: line.paymentCustom,
            start_date: line.startDate,
            purchased_at: line.purchaseDate,
            expires_at: lineExpires,
            memo: line.memo || undefined,
          }),
        });
      } else {
        // locker: 이용권(대여권)을 먼저 발급하고, 그 다음에 자리(lockerId)를 배정한다.
        //   🚨 순서를 바꾸면 안 된다 — 락커 배정은 '유효한 락커 이용권 수' 를 한도로 검사하므로
        //      (app/lib/crm-locker-quota.ts) 배정을 먼저 하면 아직 이용권이 없어
        //      "유효한 락커 이용권이 없어요" 로 막힌다.
        //   자리를 안 골랐으면 결제(rental 매출)만 기록 → 배정은 나중에 락커 관리에서 진행.
        const rentalMemo = [
          line.lockerLabel ?? "구역 미배정",
          line.memo,
        ]
          .filter(Boolean)
          .join(" · ");

        res = await fetch("/api/crm/rentals", {
          method: "POST",
          headers,
          body: JSON.stringify({
            member_id: memberId,
            seller_member_id: line.sellerId,
            item_name: line.name,
            price_won: linePriceNet,
            discount_won: line.discountWon,
            coupon_issue_id: line.couponIssueId,
            coupon_product_type: line.type,
            coupon_product_id: line.productId ?? undefined,
            mileage_earned: line.mileageEarn,
            mileage_used: line.mileageUse,
            vat_included: line.vatIncluded,
            payment_method: line.paymentMethod,
            payment_method_custom: line.paymentCustom,
            start_date: line.startDate,
            purchased_at: line.purchaseDate,
            expires_at: lineExpires,
            memo: rentalMemo,
          }),
        });

        if (res.ok && line.lockerId) {
          const assignRes = await fetch(`/api/crm/lockers/${line.lockerId}`, {
            method: "PATCH",
            headers,
            body: JSON.stringify({
              action: "assign",
              member_id: memberId,
              start_date: line.startDate,
              expires_at: lineExpires,
              password: line.lockerPassword || undefined,
              memo: line.memo || undefined,
            }),
          });
          if (!assignRes.ok) {
            const aData = await assignRes.json().catch(() => null);
            // 이용권은 이미 발급됐으므로 그 사실을 함께 알려 준다(중복 발급 방지).
            return {
              ok: false,
              error: `${aData?.error || "락커 배정 실패"} 이용권은 발급됐으니 락커관리에서 자리만 배정해 주세요.`,
            };
          }
        }
      }
      const data = await res.json();
      if (!res.ok) return { ok: false, error: data?.error || "발급 실패" };

      // 묶음 구성 상품 함께 발급 (판매 시 부모 + 구성 항목 동시 생성)
      if (line.components && line.components.length > 0) {
        const token = headers.authorization.replace(/^Bearer\s+/, "");
        for (const comp of line.components) {
          const r = await postBundleComponent(comp, {
            memberId,
            sellerId: line.sellerId,
            trainerId: line.sellerId,
            startDate: line.startDate,
            purchaseDate: line.purchaseDate,
            paymentMethod: line.paymentMethod,
            paymentCustom: line.paymentCustom,
            token,
          });
          if (!r.ok) return { ok: false, error: `[구성] ${r.error}` };
        }
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : "네트워크 오류" };
    }
  };

  const submit = async () => {
    setError("");
    // 장바구니에 아무것도 없고 현재 폼에 상품이 입력돼 있으면 자동으로 담고 결제.
    let toProcess: CartLine[] = cart;
    if (toProcess.length === 0) {
      const err = addToCart();
      if (err) return setError(err);
      // addToCart 는 setCart 를 호출하므로 다음 렌더에서만 반영됨.
      // 즉시 처리 위해 로컬로 다시 만든다.
      const loc = type === "locker" ? lockers.find((l) => l.id === lockerId) : null;
      toProcess = [
        {
          key: `now-${Date.now()}`,
          type,
          name: name.trim(),
          priceWon,
          discountWon,
          mileageEarn,
          mileageUse,
          attendanceMileageEarn,
          mileageUsable,
          vatIncluded,
          startDate,
          purchaseDate: purchaseDate || new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10),
          durationDays,
          durationValue: durationValue > 0 ? durationValue : durationDays,
          durationUnit: durationValue > 0 ? durationUnit : "day",
          lockerId: type === "locker" ? (lockerId as number) : undefined,
          lockerLabel: loc ? `${loc.zone_name} ${loc.number}번` : undefined,
          lockerPassword: type === "locker" ? lockerPassword : undefined,
          paymentMethod,
          paymentCustom: paymentMethod === "etc" ? paymentCustom : undefined,
          sellerId: Number(sellerId),
          memo,
          productId: pickedProductId,
          couponIssueId: coupon?.issueId,
          couponLabel: coupon?.label,
          components: pickedComponents.length ? pickedComponents : undefined,
        },
      ];
    }

    // 묶음 구성품과 같은 락커·운동복을 같은 기간에 또 담았으면 결제 전에 한 번 더 확인
    const dupWarnings = findBundleDupWarnings(toProcess);
    if (
      dupWarnings.length > 0 &&
      !window.confirm(`${dupWarnings.join("\n\n")}\n\n그래도 이대로 결제할까요?`)
    ) {
      return;
    }

    // 보유 마일리지 사용: 결제 단위 사용액(appliedOwnedMileage)이 유일한 기준.
    //   폼/라인에 입력된 마일리지는 이미 이 값에 합산돼 있으므로 라인 값은 0으로 초기화한 뒤
    //   총액 한도 내에서 각 라인에 순서대로 재배분한다(중복 차감 방지).
    //   마일리지 사용이 제한된 상품(mileageUsable=false)은 배분 대상에서 제외.
    let remaining = appliedOwnedMileage;
    toProcess = toProcess.map((line) => {
      if (remaining <= 0 || line.mileageUsable === false) return { ...line, mileageUse: 0 };
      const alloc = Math.min(remaining, lineTotal(line));
      remaining -= alloc;
      return { ...line, mileageUse: alloc };
    });

    setSubmitting(true);
    try {
      const token = await getIdToken();
      const headers = {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      };
      const failed: string[] = [];
      for (const line of toProcess) {
        const r = await postLine(line, headers);
        if (!r.ok) failed.push(`${line.name}: ${r.error}`);
      }
      if (failed.length > 0) throw new Error(failed.join(" · "));
      // 결제 성공 → 전자계약서 작성 여부 다이얼로그
      setContractPromptOpen(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setSubmitting(false);
    }
  };

  const loadContractTemplates = async () => {
    setContractTplLoading(true);
    try {
      const token = await getIdToken();
      if (!token) return;
      const res = await fetch("/api/crm/contracts", {
        headers: { authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      if (res.ok) {
        const data = await res.json();
        setContractTemplates((data.contracts ?? []) as ContractTpl[]);
      }
    } finally {
      setContractTplLoading(false);
    }
  };

  const openContractPicker = async () => {
    setContractPromptOpen(false);
    setContractPickerOpen(true);
    if (contractTemplates.length === 0) await loadContractTemplates();
  };

  const goToContractSign = (tplId: number) => {
    setContractPickerOpen(false);
    // 결제 확정된 상품 정보를 후처리 페이지에서 채우기 어려우므로,
    // 회원 + 템플릿 만으로 sign/new 로 이동 (계약서 폼에서 나머지 상세 편집)
    if (typeof window !== "undefined") {
      window.location.href = `/crm/contracts/sign/new?member_id=${memberId}&template_id=${tplId}`;
    }
  };

  const finishWithoutContract = () => {
    setContractPromptOpen(false);
    setContractPickerOpen(false);
    onSuccess();
  };

  return (
    <CrmModal open={open} onClose={onClose} title="회원권 발급" size="xl">
      {centerAlertNode}
      <div className="grid grid-cols-1 md:grid-cols-[1fr_320px] gap-4">
        <div className="space-y-3">
        <CrmField label="종류" required>
          <div className="grid grid-cols-3 gap-2">
            {USAGE_TABS.map((t) => (
              <button
                key={t.key}
                onClick={() => setType(t.key)}
                className={`px-2 py-2 rounded-lg text-[13px] font-medium
                  ${type === t.key
                    ? "border border-[#6B7B3A] bg-[#6B7B3A]/10 text-[#6B7B3A] dark:text-[#A8B87A]"
                    : "border border-[#E8E0D0] dark:border-zinc-700 bg-white dark:bg-zinc-900 text-[#3A342A] dark:text-zinc-300"
                  }`}
              >
                {t.label}
              </button>
            ))}
          </div>
        </CrmField>

        {/* 상품 검색 (모든 탭 공통) */}
        <CrmField
          label={type === "membership" ? "회원권 상품" : type === "locker" ? "락커 상품" : "대여 상품"}
          required
        >
          <div className="flex gap-2">
          <div className="relative flex-1">
            <input
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setShowProducts(true);
                setPickedProductId(null);
              }}
              onFocus={() => setShowProducts(true)}
              onBlur={() => setTimeout(() => setShowProducts(false), 150)}
              placeholder="상품 관리에 등록된 상품명 검색 (직접 입력 가능)"
              autoComplete="off"
              className={`${crmInputClass} ${pickedProductId ? "border-[#6B7B3A] bg-[#6B7B3A]/5 dark:bg-[#6B7B3A]/15 font-semibold" : ""}`}
            />
            {showProducts &&
              (() => {
                const q = name.trim().toLowerCase();
                const matches = products
                  .filter((p) => !q || p.name.toLowerCase().includes(q))
                  .sort((a, b) => a.name.localeCompare(b.name, "ko"))
                  .slice(0, 50);
                if (matches.length === 0) return null;
                return (
                  <ul className="absolute z-20 left-0 right-0 mt-1 max-h-[360px] overflow-y-auto rounded-lg border border-[#E8E0D0] dark:border-zinc-700 bg-white dark:bg-zinc-900 shadow-lg">
                    {matches.map((p) => (
                      <li key={p.id}>
                        <button
                          type="button"
                          onMouseDown={(e) => {
                            e.preventDefault();
                            applyProduct(p);
                            setShowProducts(false);
                          }}
                          className={`w-full text-left px-3 py-2 border-b border-[#E8E0D0]/50 dark:border-zinc-800 last:border-0 ${
                            pickedProductId === p.id
                              ? "bg-[#6B7B3A]/12 dark:bg-[#6B7B3A]/25"
                              : "hover:bg-[#F5F0E5] dark:hover:bg-zinc-800"
                          }`}
                        >
                          <div className="text-[13px] font-medium text-[#2A251D] dark:text-zinc-100 flex items-center gap-1.5">
                            {pickedProductId === p.id && <span className="text-[#6B7B3A]">✓</span>}
                            {p.name}
                          </div>
                          <div className="text-[11px] text-[#8C8270]">
                            {p.price_won ? `${formatWon(p.price_won)}원` : "금액 미정"}
                            {p.mileage_earn > 0 && ` · 적립 ${p.mileage_earn.toLocaleString()}P`}
                          </div>
                        </button>
                      </li>
                    ))}
                  </ul>
                );
              })()}
          </div>
            {/* 초기화 — 고른 상품·금액·기간·쿠폰 등 이 폼 입력을 모두 처음 상태로 */}
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                resetFormOnly();
                setShowProducts(false);
              }}
              className="shrink-0 px-3.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 text-[13px] font-semibold text-[#6B5D47] dark:text-zinc-300 hover:bg-[#F5F0E5] dark:hover:bg-zinc-800"
            >
              초기화
            </button>
          </div>
          {products.length === 0 && (
            <p className="mt-1 text-[11px] text-[#A89B80]">
              등록된 {type === "membership" ? "회원권" : type === "locker" ? "락커" : "대여"} 상품이
              없어요. 직접 입력하거나 상품 관리에서 추가해 주세요.
            </p>
          )}
        </CrmField>

        {/* 락커: 구역 → 빈 자리 → 비밀번호 */}
        {type === "locker" && (
          <>
            {lockers.length === 0 ? (
              <div className="px-3 py-2.5 rounded-lg border border-dashed border-[#E8E0D0] dark:border-zinc-700 bg-[#FBF7EB]/40 text-[12.5px] text-[#8C8270]">
                비어있는 락커가 없어요. 락커 관리에서 확인해 주세요.
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-2">
                <CrmField label="구역">
                  <select
                    className={crmInputClass}
                    value={lockerZone}
                    onChange={(e) => {
                      setLockerZone(e.target.value ? Number(e.target.value) : "");
                      setLockerId("");
                    }}
                  >
                    <option value="">배정 없이 결제</option>
                    {Array.from(
                      new Map(lockers.map((l) => [l.zone_id, l.zone_name])).entries()
                    ).map(([zid, zname]) => (
                      <option key={zid} value={zid}>
                        {zname} ({lockers.filter((l) => l.zone_id === zid).length}자리)
                      </option>
                    ))}
                  </select>
                </CrmField>
                <CrmField label="빈 자리">
                  <select
                    className={crmInputClass}
                    value={lockerId}
                    disabled={lockerZone === ""}
                    onChange={(e) => {
                      const id = e.target.value ? Number(e.target.value) : "";
                      setLockerId(id);
                      if (!id) return;
                      const slotPw =
                        (existingLocker && id === existingLocker.id
                          ? existingLocker.password
                          : lockers.find((l) => l.id === id)?.password) ?? "";
                      // 🚨 자동 생성하지 않는다 — 그 자리에 지금 설정된 비밀번호를 그대로 보여준다(없으면 비움).
                      //    (락커 상세 '배정하기'와 같은 동작. 비워 두면 배정 시 비밀번호를 바꾸지 않는다)
                      setLockerPassword(slotPw);
                    }}
                  >
                    <option value="">
                      {lockerZone === "" ? "배정 나중에" : "자리 선택"}
                    </option>
                    {lockers
                      .filter((l) => l.zone_id === lockerZone)
                      .map((l) => (
                        <option key={l.id} value={l.id}>
                          {l.number}번{existingLocker && l.id === existingLocker.id ? " (기존·이어서)" : ""}
                        </option>
                      ))}
                  </select>
                </CrmField>
              </div>
            )}
            {existingLocker ? (
              <p className="text-[11.5px] text-[#8B6BB1] dark:text-purple-300 -mt-1">
                회수 전 <strong>{existingLocker.zone_name} {existingLocker.number}번</strong> 락커가 있어 이어서 배정됩니다(비밀번호 유지). 새 자리를 원하면 변경하세요.
              </p>
            ) : (
              <p className="text-[11.5px] text-[#A89B80] -mt-1">
                구역·자리를 지금 지정하지 않으면 결제만 먼저 진행하고, 나중에 <strong>락커 관리</strong> 에서 배정할 수 있어요.
              </p>
            )}
            <CrmField label="락커 비밀번호">
              <div className="flex gap-1.5">
                <input
                  className={crmInputClass}
                  value={lockerPassword}
                  onChange={(e) => setLockerPassword(e.target.value)}
                  placeholder="자리를 고르면 설정된 비밀번호가 표시돼요"
                />
                <button
                  type="button"
                  onClick={() => setLockerPassword(genLockerPassword())}
                  className="shrink-0 px-2.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 text-[12px] text-[#6B5D47] dark:text-zinc-300 hover:border-[#8B6BB1]/50"
                >
                  재생성
                </button>
              </div>
              <p className="mt-1 text-[11.5px] text-[#A89B80]">
                {lockerId === ""
                  ? "자리를 고르면 그 자리에 설정된 비밀번호가 표시돼요."
                  : lockers.find((l) => l.id === lockerId)?.password
                    ? "이 자리에 설정된 비밀번호예요. 그대로 두면 유지되고, 고치면 변경됩니다."
                    : "이 자리에 설정된 비밀번호가 없어요. 비워 두면 비밀번호 없이 배정되고, 직접 적어도 됩니다."}
              </p>
            </CrmField>
          </>
        )}

        <CrmField label="구매일(결제일)" required>
          <input
            type="date"
            className={crmInputClass}
            value={purchaseDate}
            onChange={(e) => setPurchaseDate(e.target.value)}
          />
          <p className="mt-1 text-[11px] text-[#A89B80]">
            실제 결제한 날이에요. 이용 시작일과 다를 수 있어요(기본 오늘).
          </p>
        </CrmField>

        <div className="grid grid-cols-2 gap-2">
          <CrmField label="시작일" required>
            <input
              type="date"
              className={crmInputClass}
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
              placeholder="상품 선택 후 자동 입력"
            />
          </CrmField>
          <CrmField label="이용 기간(일)" required>
            <input
              type="number"
              min={1}
              className={crmInputClass}
              value={durationDays > 0 ? durationDays : ""}
              onChange={(e) => {
                const n = Math.max(0, Number(e.target.value) || 0);
                setDurationDays(n);
                // 일수를 직접 수정하면 일(day) 기준으로 전환
                setDurationUnit("day");
                setDurationValue(n);
              }}
              placeholder="상품 선택 후 자동 입력"
            />
          </CrmField>
        </div>
        <div className="text-[11.5px] text-[#6B5D47] dark:text-zinc-400 -mt-1">
          만료일: <strong className="text-[#6B7B3A] dark:text-[#A8B87A]">{expiresAt || "—"}</strong>
          {(durationUnit === "month" || durationUnit === "year") && durationValue > 0 && (
            <span className="ml-1 text-[#8C8270]">({durationValue}{durationUnit === "year" ? "년" : "개월"} · 달력 기준)</span>
          )}
        </div>

        <CrmField label="판매자" required>
          <select
            className={crmInputClass}
            value={sellerId}
            onChange={(e) => setSellerId(e.target.value ? Number(e.target.value) : "")}
          >
            <option value="">선택해 주세요</option>
            {staffList.map((s) => (
              <option key={s.id} value={s.id}>
                {s.display_name}
              </option>
            ))}
          </select>
          <p className="mt-1 text-[11px] text-[#A89B80]">
            실제로 판매한 직원을 골라 주세요.
          </p>
        </CrmField>

        <CrmField label="결제 수단">
          <div className="grid grid-cols-4 gap-1.5">
            {(["card", "cash", "transfer", "etc"] as const).map((mth) => (
              <button
                key={mth}
                onClick={() => {
                  setPaymentMethod(mth);
                  // 카드 결제는 부가세 포함 강제 (체크 꺼져 있으면 켜면서 금액 ×1.1)
                  if (mth === "card" && !vatIncluded) {
                    setVatIncluded(true);
                    setPriceWon((prev) => (prev ? Math.round(prev * 1.1) : prev));
                  }
                }}
                className={`px-2 py-2 rounded-lg text-[12px] font-medium
                  ${paymentMethod === mth
                    ? "border border-[#6B7B3A] bg-[#6B7B3A]/10 text-[#6B7B3A] dark:text-[#A8B87A]"
                    : "border border-[#E8E0D0] dark:border-zinc-700 bg-white dark:bg-zinc-900 text-[#3A342A] dark:text-zinc-300"
                  }`}
              >
                {PAYMENT_METHOD_LABEL[mth]}
              </button>
            ))}
          </div>
          {paymentMethod === "etc" && (
            <input
              className={`${crmInputClass} mt-2`}
              value={paymentCustom}
              onChange={(e) => setPaymentCustom(e.target.value)}
              placeholder="결제 수단을 직접 입력하세요"
            />
          )}
        </CrmField>
        <div className="grid grid-cols-2 gap-2">
          <CrmField label={type === "locker" ? "대여료 (원)" : "정가 (원)"}>
            <input
              type="text"
              inputMode="numeric"
              className={crmInputClass}
              value={priceWon ? formatWon(priceWon) : ""}
              onChange={(e) => setPriceWon(parseWon(e.target.value))}
              placeholder="0"
            />
          </CrmField>
          <CrmField label="할인 금액 (원)">
            <input
              type="text"
              inputMode="numeric"
              className={crmInputClass}
              value={discountWon ? formatWon(discountWon) : ""}
              onChange={(e) => setDiscountWon(parseWon(e.target.value))}
              placeholder="0"
            />
          </CrmField>
        </div>
        <label className="flex items-center gap-2 cursor-pointer -mt-1">
          <input
            type="checkbox"
            checked={vatIncluded}
            onChange={(e) => {
              const checked = e.target.checked;
              // 카드 결제는 부가세 포함 해제 불가
              if (!checked && paymentMethod === "card") {
                alert("카드 결제는 부가세 포함입니다.");
                return;
              }
              setVatIncluded(checked);
              // 부가세 포함↔별도 토글 시 표시 금액을 환산(체크 해제=÷1.1, 재체크=×1.1).
              setPriceWon((prev) => (prev ? Math.round(checked ? prev * 1.1 : prev / 1.1) : prev));
            }}
            className="w-4 h-4 accent-[#6B7B3A]"
          />
          <span className="text-[12.5px] text-[#6B5D47] dark:text-zinc-400">부가세 포함 금액</span>
        </label>
        <CouponPicker
          memberId={memberId}
          priceWon={priceWon}
          productType={type}
          productId={pickedProductId}
          vatIncluded={vatIncluded}
          applied={coupon}
          excludeIssueIds={cart.map((c) => c.couponIssueId)}
          onApply={(c) => {
            setCoupon(c);
            setDiscountWon(c ? c.discountWon : 0);
          }}
        />
        {discountWon > 0 && (
          <div className="text-[11.5px] text-[#6B5D47] dark:text-zinc-400 -mt-1">
            정가 {formatWon(priceWon)}원 · 할인 {formatWon(discountWon)}원 → 실결제{" "}
            <strong className="text-[#6B7B3A] dark:text-[#A8B87A]">
              {/* money-ok: 발급 폼 priceWon=정가 입력값 */}
              {formatWon(Math.max(0, priceWon - discountWon))}원
            </strong>
          </div>
        )}

        {/* 마일리지 */}
        {(
          <div className="px-3 py-2.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-800 bg-[#FBF7EB]/50 dark:bg-zinc-900/40 space-y-2">
            <div className="flex items-center justify-between text-[12px]">
              <span className="text-[#6B5D47] dark:text-zinc-400">
                적립 예정 <strong className="text-[#6B7B3A] dark:text-[#A8B87A]">{mileageEarn.toLocaleString()}P</strong>
              </span>
              <span className="text-[#A89B80]">보유 {memberMileage.toLocaleString()}P</span>
            </div>
            {mileageUsable && memberMileage > 0 && (
              <div>
                <label className="text-[11.5px] text-[#6B5D47] dark:text-zinc-400">마일리지 사용 (P)</label>
                <div className="flex items-center gap-1.5 mt-1">
                  <input
                    type="text"
                    inputMode="numeric"
                    className={`${crmInputClass} flex-1`}
                    value={mileageUse ? mileageUse.toLocaleString() : ""}
                    onChange={(e) =>
                      setMileageUse(
                        Math.max(
                          0,
                          Math.min(
                            memberMileage,
                            Number(e.target.value.replace(/[^\d]/g, "")) || 0
                          )
                        )
                      )
                    }
                    placeholder="0"
                  />
                  <button
                    type="button"
                    onClick={() => setMileageUse(memberMileage)}
                    className="px-2.5 py-2 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 text-[12px] text-[#6B5D47] dark:text-zinc-400 whitespace-nowrap hover:bg-[#F5F0E5]"
                  >
                    전액
                  </button>
                </div>
                {mileageUse > 0 && (
                  <div className="mt-1 text-[11px] text-[#8C8270]">
                    사용 후 잔여 {(memberMileage - mileageUse + mileageEarn).toLocaleString()}P (적립 반영)
                  </div>
                )}
              </div>
            )}
            {!mileageUsable && (
              <div className="text-[11px] text-[#A89B80]">이 상품은 마일리지 사용이 제한되어 있어요.</div>
            )}
          </div>
        )}

        <CrmField label="메모">
          <textarea
            className={`${crmInputClass} min-h-[56px]`}
            value={memo}
            onChange={(e) => setMemo(e.target.value)}
          />
        </CrmField>

        {error && (
          <div className="px-3 py-2 rounded-lg bg-red-50 dark:bg-red-950/40 text-[13px] text-red-700 dark:text-red-300">
            {error}
          </div>
        )}
        {pickedComponents.length > 0 && (
          <div className="mt-2 px-3 py-2.5 rounded-lg border border-[#B47B2A]/40 bg-[#B47B2A]/5">
            <div className="text-[12px] font-semibold text-[#B47B2A] mb-1">🎁 묶음 구성 (함께 발급)</div>
            <ul className="space-y-0.5">
              {pickedComponents.map((c, i) => (
                <li key={i} className="flex items-baseline justify-between text-[12px] text-[#6B5D47] dark:text-zinc-400">
                  <span className="truncate">+ {c.name || "구성 상품"} {c.billing_mode === "count" ? `${c.total_sessions ?? 0}회` : formatDuration(c.duration_value, c.duration_unit)}</span>
                  <span className="tabular-nums shrink-0 ml-2">{formatWon(c.price_won ?? 0)}원</span>
                </li>
              ))}
            </ul>
          </div>
        )}
        <button
          onClick={() => {
            const err = addToCart();
            if (err) setError(err);
            else setError("");
          }}
          disabled={submitting}
          className="w-full px-4 py-3 rounded-lg bg-[#6B7B3A] disabled:opacity-60 text-white text-[14.5px] font-semibold hover:bg-[#5a6932] mt-2"
        >
          장바구니에 담기
        </button>
        </div>

        {/* 우측: 장바구니 + 총액 + 결제하기 */}
        <aside className="md:sticky md:top-0 md:self-start space-y-3">
          <div className="rounded-xl border border-[#E8E0D0] dark:border-zinc-800 bg-[#FEFCF7] dark:bg-zinc-950 p-3 space-y-2">
            <div className="flex items-baseline justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-[13.5px] font-semibold text-[#2A251D] dark:text-zinc-100">
                  장바구니
                </span>
                {cart.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setBulkStartDate(cart[0]?.startDate || new Date().toISOString().slice(0, 10));
                      setBulkStartOpen(true);
                    }}
                    className="px-2 py-0.5 rounded-md border border-[#6B7B3A]/50 text-[11px] font-semibold text-[#6B7B3A] dark:text-[#A8B87A] hover:bg-[#6B7B3A]/8 whitespace-nowrap"
                  >
                    시작일 일괄변경
                  </button>
                )}
              </div>
              <span className="text-[11.5px] text-[#A89B80] shrink-0">{cart.length}건</span>
            </div>
            {cart.length === 0 ? (
              <div className="py-6 text-center text-[12px] text-[#A89B80]">
                왼쪽에서 상품을 담아주세요
              </div>
            ) : (
              <ul className="space-y-1.5 max-h-[300px] overflow-y-auto">
                {cart.map((c, i) => {
                  const typeLbl =
                    c.type === "membership" ? "회원권" : c.type === "locker" ? "락커" : "운동복";
                  // money-ok: 발급 폼·장바구니의 priceWon=정가 입력값(DB price_won 아님)
                  const net = Math.max(0, c.priceWon - c.discountWon);
                  return (
                    <li
                      key={c.key}
                      className="rounded-lg border border-[#E8E0D0]/70 dark:border-zinc-800 bg-white dark:bg-zinc-900 px-2.5 py-2 text-[12.5px]"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="px-1.5 py-0.5 rounded-full text-[10.5px] font-semibold bg-[#6B7B3A]/10 text-[#6B7B3A] dark:text-[#A8B87A]">
                              {typeLbl}
                            </span>
                            {c.lockerLabel && (
                              <span className="text-[10.5px] text-[#8C8270]">{c.lockerLabel}</span>
                            )}
                          </div>
                          <div className="mt-1 font-semibold text-[#2A251D] dark:text-zinc-100 truncate">
                            {c.name}
                          </div>
                          <div className="mt-0.5 text-[11px] text-[#8C8270]">
                            {c.startDate} · {c.durationDays}일
                          </div>
                          {c.components && c.components.length > 0 && (
                            <div className="mt-0.5 text-[11px] text-[#B47B2A]">
                              🎁 포함: {c.components.map((k) => k.name || "구성 상품").join(", ")}
                            </div>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            const next = cart.filter((_, idx) => idx !== i);
                            setCart(next);
                            // 마일리지를 담고 있던 라인을 빼면 결제 단위 사용액도 다시 계산
                            if (c.mileageUse > 0) syncMileageFromCart(next);
                          }}
                          className="text-[11px] text-red-600 hover:underline shrink-0"
                        >
                          제거
                        </button>
                      </div>
                      <div className="mt-1 flex items-baseline justify-between">
                        <span className="text-[10.5px] text-[#A89B80]">
                          {c.discountWon > 0
                            ? `${formatWon(c.priceWon)}원 - ${formatWon(c.discountWon)}원${c.couponLabel ? ` (🎟 ${c.couponLabel})` : ""}`
                            : ""}
                        </span>
                        <span className="text-[13px] font-bold text-[#2A251D] dark:text-zinc-100 tabular-nums">
                          {formatWon(net)}원
                        </span>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
            {cartDupWarnings.length > 0 && (
              <div className="rounded-lg border border-amber-400/60 bg-amber-50 dark:bg-amber-950/30 px-2.5 py-2 space-y-1">
                <div className="text-[12px] font-semibold text-amber-800 dark:text-amber-300">
                  ⚠️ 이미 포함된 구성품이에요
                </div>
                {cartDupWarnings.map((w, i) => (
                  <p key={i} className="text-[11.5px] leading-snug text-amber-800 dark:text-amber-300">
                    {w}
                  </p>
                ))}
                <p className="text-[11px] text-amber-700/80 dark:text-amber-400/80">
                  실수로 담았다면 따로 담은 상품을 [제거]해 주세요.
                </p>
              </div>
            )}
          </div>

          {/* 시작일 일괄변경 모달 — 장바구니 전체 상품의 시작일을 한 번에 맞추고 종료일은 각 상품 기간대로 자동 반영 */}
          <CrmModal open={bulkStartOpen} onClose={() => setBulkStartOpen(false)} title="시작일 일괄변경" size="sm">
            <div className="space-y-3">
              <p className="text-[12.5px] text-[#6B5D47] dark:text-zinc-400">
                장바구니에 담긴 <strong>{cart.length}건</strong>의 시작일을 아래 날짜로 모두 변경해요.
                종료일은 각 상품의 기간에 맞춰 자동으로 계산됩니다.
              </p>
              <CrmField label="시작일" required>
                <input
                  type="date"
                  className={crmInputClass}
                  value={bulkStartDate}
                  onChange={(e) => setBulkStartDate(e.target.value)}
                />
              </CrmField>
              {/* 변경 미리보기 */}
              {bulkStartDate && (
                <ul className="rounded-lg border border-[#E8E0D0]/70 dark:border-zinc-800 divide-y divide-[#E8E0D0]/60 dark:divide-zinc-800 max-h-40 overflow-y-auto text-[12px]">
                  {cart.map((c) => (
                    <li key={c.key} className="px-2.5 py-1.5 flex items-center justify-between gap-2">
                      <span className="truncate text-[#3A342A] dark:text-zinc-200">{c.name}</span>
                      <span className="text-[#8C8270] shrink-0 tabular-nums">
                        {bulkStartDate} ~ {c.durationValue > 0 ? computeExpiryYmd(bulkStartDate, c.durationValue, c.durationUnit) : addDaysYmd(bulkStartDate, Math.max(1, c.durationDays))}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setBulkStartOpen(false)}
                  className="px-3.5 py-2 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 text-[13px] font-semibold text-[#6B5D47] dark:text-zinc-300"
                >
                  취소
                </button>
                <button
                  type="button"
                  disabled={!bulkStartDate}
                  onClick={() => {
                    if (!bulkStartDate) return;
                    setCart((cur) => cur.map((c) => ({ ...c, startDate: bulkStartDate })));
                    setBulkStartOpen(false);
                  }}
                  className="px-4 py-2 rounded-lg bg-[#6B7B3A] text-white text-[13px] font-semibold disabled:opacity-50"
                >
                  모두 적용
                </button>
              </div>
            </div>
          </CrmModal>

          <div className="rounded-xl border-2 border-[#6B7B3A]/40 bg-[#6B7B3A]/5 p-3 space-y-1">
            <div className="flex items-baseline justify-between">
              <span className="text-[12.5px] text-[#6B5D47] dark:text-zinc-400">
                {appliedOwnedMileage > 0 ? "총 상품 금액" : "총 결제 금액"}
              </span>
              <span
                className={`tabular-nums ${
                  appliedOwnedMileage > 0
                    ? "text-[14px] font-semibold text-[#6B5D47] dark:text-zinc-300"
                    : "text-[18px] font-extrabold text-[#3A342A] dark:text-zinc-100"
                }`}
              >
                {formatWon(checkoutTotal)}원
              </span>
            </div>
            {appliedOwnedMileage > 0 && (
              <div className="flex items-baseline justify-between text-[12px] text-[#B47B2A] font-medium">
                <span>마일리지 사용</span>
                <span className="tabular-nums">-{appliedOwnedMileage.toLocaleString()}P</span>
              </div>
            )}
            {cartTotalMileageEarn > 0 && (
              <div className="flex items-baseline justify-between text-[11px] text-[#6B7B3A]">
                <span>적립 예정</span>
                <span>+{cartTotalMileageEarn.toLocaleString()}P</span>
              </div>
            )}
            {appliedOwnedMileage > 0 && (
              <div className="flex items-baseline justify-between pt-1.5 mt-1 border-t border-[#6B7B3A]/25">
                <span className="text-[12.5px] font-semibold text-[#6B5D47] dark:text-zinc-300">최종 결제 금액</span>
                <span className="text-[18px] font-extrabold text-[#3A342A] dark:text-zinc-100 tabular-nums">
                  {formatWon(finalPayAmount)}원
                </span>
              </div>
            )}
          </div>

          {/* 보유 마일리지 사용 — 체크 시 사용할 마일리지를 직접 입력 */}
          <div
            className={`rounded-lg border ${
              useOwnedMileage
                ? "border-[#B47B2A] bg-[#B47B2A]/5"
                : "border-[#E8E0D0] dark:border-zinc-700 bg-white dark:bg-zinc-900"
            } ${maxApplicableMileage <= 0 ? "opacity-50" : ""}`}
          >
            <label
              className={`flex items-center justify-between gap-3 px-3 py-2.5 ${
                maxApplicableMileage <= 0 ? "cursor-not-allowed" : "cursor-pointer"
              }`}
            >
              <span className="flex flex-col min-w-0">
                <span className="text-[13px] font-semibold text-[#2A251D] dark:text-zinc-100">
                  보유 마일리지 사용
                </span>
                <span className="text-[11px] text-[#A89B80]">
                  보유 {ownedMileage.toLocaleString()}P
                  {maxApplicableMileage > 0 && ` · 최대 ${maxApplicableMileage.toLocaleString()}P 사용 가능`}
                </span>
              </span>
              <input
                type="checkbox"
                checked={useOwnedMileage}
                disabled={maxApplicableMileage <= 0}
                onChange={(e) => {
                  const on = e.target.checked;
                  setUseOwnedMileage(on);
                  // 체크 켤 때 최대치로 프리필(이후 사용자가 조정), 끄면 0.
                  setMileageUseInput(on ? maxApplicableMileage : 0);
                }}
                className="w-5 h-5 accent-[#B47B2A] shrink-0 disabled:opacity-40"
              />
            </label>
            {useOwnedMileage && (
              <div className="px-3 pb-3 -mt-0.5">
                <div className="flex items-stretch gap-2">
                  <div className="flex-1 flex items-center gap-1.5 px-3 py-2 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 bg-white dark:bg-zinc-950">
                    <input
                      type="number"
                      min={0}
                      max={maxApplicableMileage}
                      value={mileageUseInput === 0 ? "" : mileageUseInput}
                      placeholder="0"
                      onChange={(e) => {
                        const v = Math.floor(Number(e.target.value) || 0);
                        setMileageUseInput(Math.max(0, Math.min(v, maxApplicableMileage)));
                      }}
                      className="flex-1 min-w-0 bg-transparent text-right text-[15px] font-bold text-[#2A251D] dark:text-zinc-100 tabular-nums focus:outline-none"
                    />
                    <span className="text-[13px] font-semibold text-[#8C8270] shrink-0">P</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setMileageUseInput(maxApplicableMileage)}
                    className="px-3 rounded-lg border border-[#B47B2A] text-[#B47B2A] text-[12.5px] font-semibold hover:bg-[#B47B2A]/10 shrink-0"
                  >
                    전액
                  </button>
                </div>
                {mileageUseInput > maxApplicableMileage && (
                  <p className="mt-1 text-[11px] text-red-600 dark:text-red-400">
                    최대 {maxApplicableMileage.toLocaleString()}P 까지 사용할 수 있어요.
                  </p>
                )}
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={submit}
            disabled={submitting || (cart.length === 0 && !name.trim())}
            className="w-full px-4 py-3 rounded-lg bg-[#B47B2A] disabled:opacity-60 text-white text-[14.5px] font-bold hover:bg-[#9c682a]"
          >
            {submitting
              ? "결제 중…"
              : cart.length === 0
                ? `${appliedOwnedMileage > 0 ? `${formatWon(finalPayAmount)}원 ` : "폼 항목 "}결제하기`
                : `${cart.length}건 ${appliedOwnedMileage > 0 ? `· ${formatWon(finalPayAmount)}원 ` : ""}결제하기`}
          </button>
          <p className="text-[10.5px] text-[#A89B80] leading-relaxed">
            &lsquo;장바구니에 담기&rsquo; 로 여러 상품을 추가한 뒤 한 번에 결제하세요. 담긴 상품이 없으면 왼쪽 폼의 항목을 바로 결제합니다.
          </p>
        </aside>
      </div>

      {/* 결제 성공 → 전자계약서 여부 다이얼로그 */}
      {contractPromptOpen && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center px-4">
          <div className="absolute inset-0 bg-black/50" onClick={finishWithoutContract} />
          <div className="relative w-full max-w-sm rounded-2xl border border-[#E8E0D0] dark:border-zinc-800 bg-[#FEFCF7] dark:bg-zinc-950 shadow-xl p-5">
            <h3 className="text-[15px] font-bold text-[#2A251D] dark:text-zinc-100">결제 완료</h3>
            <p className="mt-1.5 text-[13px] text-[#6B5D47] dark:text-zinc-400">
              지금 회원과 함께 있는 자리라면 전자 계약서를 바로 작성하시겠어요?
            </p>
            <div className="mt-4 space-y-2">
              <button
                type="button"
                onClick={openContractPicker}
                className="w-full px-4 py-2.5 rounded-lg bg-[#6B7B3A] text-white text-[13.5px] font-semibold hover:bg-[#5a6932]"
              >
                전자 계약서 작성하기
              </button>
              <button
                type="button"
                onClick={finishWithoutContract}
                className="w-full px-4 py-2.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 text-[13.5px] font-semibold text-[#3A342A] dark:text-zinc-300 hover:bg-[#F5F0E5]"
              >
                미작성하기
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 전자계약서 선택 다이얼로그 */}
      {contractPickerOpen && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center px-4">
          <div className="absolute inset-0 bg-black/50" onClick={() => setContractPickerOpen(false)} />
          <div className="relative w-full max-w-md rounded-2xl border border-[#E8E0D0] dark:border-zinc-800 bg-[#FEFCF7] dark:bg-zinc-950 shadow-xl flex flex-col max-h-[80vh]">
            <div className="flex items-center justify-between px-5 py-3.5 border-b border-[#E8E0D0]/70 dark:border-zinc-800">
              <h3 className="text-[15px] font-bold text-[#2A251D] dark:text-zinc-100">
                전자 계약서 선택
              </h3>
              <button
                onClick={() => setContractPickerOpen(false)}
                className="p-1 -m-1 text-[#A89B80] hover:text-[#3A342A]"
                aria-label="닫기"
              >
                <svg className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-4">
              {contractTplLoading ? (
                <div className="py-10 text-center text-[13px] text-[#8C8270]">불러오는 중…</div>
              ) : contractTemplates.length === 0 ? (
                <div className="py-10 text-center">
                  <div className="text-[13px] text-[#8C8270]">등록된 계약서 템플릿이 없어요.</div>
                  <a
                    href="/crm/settings?tab=contracts"
                    className="mt-2 inline-block text-[12.5px] text-[#6B7B3A] dark:text-[#A8B87A] hover:underline"
                  >
                    계약서 관리로 이동 →
                  </a>
                </div>
              ) : (
                <ul className="space-y-1.5">
                  {contractTemplates.map((t) => (
                    <li key={t.id}>
                      <button
                        type="button"
                        onClick={() => goToContractSign(t.id)}
                        className="w-full text-left px-3 py-2.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:border-[#6B7B3A]/40 hover:bg-[#F5F0E5] dark:hover:bg-zinc-800"
                      >
                        <div className="text-[13.5px] font-semibold text-[#2A251D] dark:text-zinc-100">
                          {t.title}
                        </div>
                        <div className="text-[11.5px] text-[#8C8270] mt-0.5">
                          유형 · {t.category}
                        </div>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className="flex gap-2 px-4 py-3 border-t border-[#E8E0D0]/70 dark:border-zinc-800">
              <button
                type="button"
                onClick={finishWithoutContract}
                className="flex-1 px-3 py-2 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 text-[13px] font-medium text-[#6B5D47] dark:text-zinc-400 hover:bg-[#F5F0E5]"
              >
                작성하지 않고 닫기
              </button>
            </div>
          </div>
        </div>
      )}
    </CrmModal>
  );
}

function PassIssueModal({
  open,
  onClose,
  memberId,
  memberMileage,
  staffList,
  onSuccess,
}: {
  open: boolean;
  onClose: () => void;
  memberId: number;
  /** 회원 보유 마일리지 — '보유 마일리지 사용' 한도 */
  memberMileage: number;
  staffList: { id: number; display_name: string; role: string; status: string }[];
  myMemberId?: number | null;
  onSuccess: (passId: number) => void;
}) {
  const { getIdToken } = useAuth();
  const [issueType, setIssueType] = useState<"new" | "renewal" | "trial" | "service">("new");
  const [lessonKind, setLessonKind] = useState("");
  const [passProducts, setPassProducts] = useState<PassProduct[]>([]);
  const [pickedProductId, setPickedProductId] = useState<number | null>(null);
  // 선택한 수강권 상품의 묶음 구성 (예: 회원권) — 발급 성공 후 함께 발급
  const [pickedComponents, setPickedComponents] = useState<BundleComp[]>([]);
  const [showKindList, setShowKindList] = useState(false);
  const [totalSessions, setTotalSessions] = useState(10);
  const [serviceSessions, setServiceSessions] = useState(0);
  const [showServiceSessions, setShowServiceSessions] = useState(false);
  const [sessionMinutes, setSessionMinutes] = useState(50);
  const [priceWon, setPriceWon] = useState(0);
  const [discountWon, setDiscountWon] = useState(0);
  // 적용한 쿠폰 — 할인 금액 칸을 채우고, 발급 시 서버가 사용 처리
  const [coupon, setCoupon] = useState<AppliedCoupon | null>(null);
  const [vatIncluded, setVatIncluded] = useState(true);
  const [paymentMethod, setPaymentMethod] = useState<"cash" | "card" | "transfer" | "etc">("card");
  const [paymentCustom, setPaymentCustom] = useState("");
  const [issuedAt, setIssuedAt] = useState(() => new Date().toISOString().slice(0, 10));
  const [startDate, setStartDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [durationDays, setDurationDays] = useState(40);
  // 개월/년 수강권은 달력 기준 만료. 일수 직접입력/service_days 는 unit=day.
  const [durationUnit, setDurationUnit] = useState<string>("day");
  const [durationValue, setDurationValue] = useState<number>(40);
  const [unlimited, setUnlimited] = useState(false);
  const expiresAt = (() => {
    if (unlimited) return "9999-12-31";
    if (!startDate) return "";
    if (durationValue > 0) return computeExpiryYmd(startDate, durationValue, durationUnit);
    return computeExpiryYmd(startDate, Math.max(0, durationDays), "day");
  })();
  const [memo, setMemo] = useState("");
  const [trainerId, setTrainerId] = useState<number | "">("");
  const [coTrainerIds, setCoTrainerIds] = useState<number[]>([]);
  const [sellerId, setSellerId] = useState<number | "">("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  // 판매자·담당 강사 미선택 → 발급 창 가운데에 잠깐 안내
  const [centerAlertNode, showCenterAlert] = useCrmCenterAlert();

  // 보유 마일리지로 결제 — 상품관리에서 '마일리지 사용 허용'이 켜진 상품만(상품 없이 직접 입력은 허용)
  const [useMileage, setUseMileage] = useState(false);
  const [mileageUse, setMileageUse] = useState(0);
  const pickedPassProduct = passProducts.find((pp) => pp.id === pickedProductId) ?? null;
  const mileageAllowed = pickedPassProduct ? pickedPassProduct.mileage_usable !== false : true;
  const ownedMileage = Math.max(0, Math.floor(memberMileage || 0));
  // 마일리지는 수강권 금액(할인 후)에만 쓴다 — 묶음 구성품은 따로 결제된다
  // money-ok: 발급 폼의 priceWon=정가 입력값(DB price_won 아님), 할인 1회만 뺌
  const maxPassMileage = mileageAllowed ? Math.min(ownedMileage, Math.max(0, priceWon - discountWon)) : 0;
  const appliedPassMileage = useMileage ? Math.min(mileageUse, maxPassMileage) : 0;

  // 🚨 담당 강사·판매자는 자동으로 채우지 않는다 — 열 때마다 비우고 직접 고르게 한다.
  //    (공용 '스페셜바디' 계정으로 발급하면 담당 강사가 그 계정으로 자동 지정돼
  //     강사 매출이 엉뚱한 줄로 간 사고, 2026-11-09)
  useEffect(() => {
    if (open) {
      setTrainerId("");
      setCoTrainerIds([]);
      setSellerId("");
      setUseMileage(false);
      setMileageUse(0);
    }
  }, [open]);

  // 열릴 때 수강권 상품(개인/그룹/클래스) 로드.
  // 옛 '수업 종류'(crm_lesson_kinds: 개인 PT·2:1 PT) 목록은 상품관리로 대체돼 2026-11-06 발급 목록에서 뺐다
  // (관리 화면이 없고, 고르면 상품과 연결 안 된 수강권이 돼 상품별 통계에서 빠졌다).
  useEffect(() => {
    if (!open) return;
    (async () => {
      const token = await getIdToken();
      if (!token) return;
      const headers = { authorization: `Bearer ${token}` };
      const [pRes, gRes, cRes] = await Promise.all([
        fetch("/api/crm/products?type=personal&sellable=1", { headers, cache: "no-store" }),
        fetch("/api/crm/products?type=group&sellable=1", { headers, cache: "no-store" }),
        fetch("/api/crm/products?type=class&sellable=1", { headers, cache: "no-store" }),
      ]);
      const merged: PassProduct[] = [];
      if (pRes.ok) merged.push(...((await pRes.json()).products ?? []));
      if (gRes.ok) merged.push(...((await gRes.json()).products ?? []));
      if (cRes.ok) merged.push(...((await cRes.json()).products ?? []));
      setPassProducts(merged);
    })();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // 발급 유형 기본값: 이전에 '수강권 또는 회원권' 구매 이력이 있으면 '재등록', 처음이면 '신규'.
  useEffect(() => {
    if (!open) return;
    (async () => {
      const token = await getIdToken();
      if (!token) return;
      const headers = { authorization: `Bearer ${token}` };
      const [pRes, mRes] = await Promise.all([
        fetch(`/api/crm/members/${memberId}`, { headers, cache: "no-store" }),
        fetch(`/api/crm/memberships?member_id=${memberId}`, { headers, cache: "no-store" }),
      ]);
      let hasPrior = false;
      if (pRes.ok) {
        const d = await pRes.json();
        if (Array.isArray(d.passes) && d.passes.length > 0) hasPrior = true;
      }
      if (!hasPrior && mRes.ok) {
        const d = await mRes.json();
        if (Array.isArray(d.memberships) && d.memberships.length > 0) hasPrior = true;
      }
      setIssueType(hasPrior ? "renewal" : "new");
    })();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, memberId]);

  // 수강권 상품 선택 → 금액·세션·기간 자동 적용
  const applyPassProduct = (p: PassProduct) => {
    setPickedProductId(p.id);
    setPickedComponents(p.components ?? []);
    setLessonKind(p.name);
    if (p.total_sessions && p.total_sessions > 0) setTotalSessions(p.total_sessions);
    if (p.session_minutes && p.session_minutes > 0) setSessionMinutes(p.session_minutes);
    setPriceWon(p.price_won ?? 0);
    setDiscountWon(0);
    setCoupon(null);
    // 상품을 바꾸면 마일리지 사용도 처음부터 (허용 여부·한도가 상품마다 다르다)
    setUseMileage(false);
    setMileageUse(0);
    if (p.service_days && p.service_days > 0) {
      // service_days = 일수 기준 유효기간 → 달력계산 제외(unit=day)
      setDurationDays(p.service_days);
      setDurationUnit("day");
      setDurationValue(p.service_days);
      setUnlimited(false);
    } else if (p.duration_value && p.duration_value > 0 && p.duration_unit) {
      // 개월/년 상품은 원본 value+unit 유지(달력 만료). 일수 표시는 unitToDays 로.
      setDurationDays(Math.max(1, unitToDays(p.duration_value, p.duration_unit)));
      setDurationUnit(p.duration_unit);
      setDurationValue(p.duration_value);
      setUnlimited(false);
    } else {
      // 유효기간 미설정(0) = 무기한
      setUnlimited(true);
    }
  };

  const submit = async () => {
    setError("");
    if (!lessonKind.trim()) return setError("수업 종류를 입력해주세요");
    if (!trainerId) {
      showCenterAlert("담당 강사를 선택해 주세요");
      return setError("담당 강사를 선택해 주세요");
    }
    if (!sellerId) {
      showCenterAlert("판매자를 선택해 주세요");
      return setError("판매자를 선택해 주세요");
    }
    if (totalSessions < 1) return setError("총 세션 수는 1 이상이어야 합니다");
    setSubmitting(true);
    try {
      const token = await getIdToken();
      const res = await fetch("/api/crm/passes", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          member_id: memberId,
          trainer_member_id: Number(trainerId),
          co_trainer_ids: coTrainerIds,
          seller_member_id: Number(sellerId),
          issue_type: issueType,
          // 본 수강권은 원래 회차만. 서비스 회차는 서버가 '서비스 수강권'으로 0원 별도 발급.
          lesson_kind: `${lessonKind}(${totalSessions}회)`,
          total_sessions: totalSessions,
          service_sessions: serviceSessions || 0,
          session_minutes: sessionMinutes,
          // price_won = 할인 적용 후 실결제가, discount_won = 할인액(기록용)
          // money-ok: 발급 폼·장바구니의 priceWon=정가 입력값(DB price_won 아님)
          price_won: Math.max(0, priceWon - discountWon),
          discount_won: discountWon,
          // 보유 마일리지 사용액 — 서버가 잔고 차감·마일리지 내역 기록, 실결제 = price_won − 이 값
          mileage_used: appliedPassMileage > 0 ? appliedPassMileage : undefined,
          coupon_issue_id: coupon?.issueId,
          coupon_product_type: passProducts.find((pp) => pp.id === pickedProductId)?.type ?? "personal",
          vat_included: vatIncluded,
          payment_method: paymentMethod,
          payment_method_custom: paymentMethod === "etc" ? paymentCustom : undefined,
          issued_at: issuedAt,
          start_date: startDate,
          expires_at: expiresAt,
          memo: memo || undefined,
          product_id: pickedProductId || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "발급 실패");

      // 묶음 구성 상품(예: 회원권) 함께 발급
      if (pickedComponents.length > 0) {
        const seller = Number(sellerId) || Number(trainerId);
        for (const comp of pickedComponents) {
          const r = await postBundleComponent(comp, {
            memberId,
            sellerId: seller,
            trainerId: Number(trainerId),
            startDate,
            purchaseDate: issuedAt,
            paymentMethod,
            paymentCustom: paymentMethod === "etc" ? paymentCustom : undefined,
            token: token || "",
          });
          if (!r.ok) throw new Error(`[구성] ${r.error}`);
        }
      }
      onSuccess(data.passId);
    } catch (e) {
      setError(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <CrmModal open={open} onClose={onClose} title="수강권 발급" size="lg">
      {centerAlertNode}
      <div className="space-y-3">
        <CrmField label="수강권 상품" required>
          <div className="relative">
            <input
              value={lessonKind}
              onChange={(e) => {
                setLessonKind(e.target.value);
                setShowKindList(true);
                setPickedProductId(null);
                setPickedComponents([]);
              }}
              onFocus={() => setShowKindList(true)}
              onBlur={() => setTimeout(() => setShowKindList(false), 150)}
              placeholder="상품 관리에 등록된 수강권 검색 (직접 입력 가능)"
              autoComplete="off"
              className={`${crmInputClass} ${pickedProductId ? "border-[#6B7B3A] bg-[#6B7B3A]/5 dark:bg-[#6B7B3A]/15 font-semibold" : ""}`}
            />
            {showKindList &&
              (() => {
                const q = lessonKind.trim().toLowerCase();
                const prods = passProducts
                  .filter((p) => !q || p.name.toLowerCase().includes(q))
                  .sort((a, b) => a.name.localeCompare(b.name, "ko"));
                if (prods.length === 0) return null;
                return (
                  <ul className="absolute z-20 left-0 right-0 mt-1 max-h-[360px] overflow-y-auto rounded-lg border border-[#E8E0D0] dark:border-zinc-700 bg-white dark:bg-zinc-900 shadow-lg">
                    {prods.map((p) => (
                      <li key={`p${p.id}`}>
                        <button
                          type="button"
                          onMouseDown={(e) => {
                            e.preventDefault();
                            applyPassProduct(p);
                            setShowKindList(false);
                          }}
                          className={`w-full text-left px-3 py-2 border-b border-[#E8E0D0]/50 dark:border-zinc-800 ${
                            pickedProductId === p.id
                              ? "bg-[#6B7B3A]/12 dark:bg-[#6B7B3A]/25"
                              : "hover:bg-[#F5F0E5] dark:hover:bg-zinc-800"
                          }`}
                        >
                          <div className="text-[13px] font-medium text-[#2A251D] dark:text-zinc-100 flex items-center gap-1.5">
                            {pickedProductId === p.id && <span className="text-[#6B7B3A]">✓</span>}
                            {p.name}
                          </div>
                          <div className="text-[11px] text-[#8C8270]">
                            {p.price_won ? `${formatWon(p.price_won)}원` : "금액 미정"}
                            {p.total_sessions ? ` · ${p.total_sessions}회` : ""}
                            {p.session_minutes ? ` · ${p.session_minutes}분` : ""}
                          </div>
                        </button>
                      </li>
                    ))}
                  </ul>
                );
              })()}
          </div>
          <p className="mt-1 text-[11px] text-[#A89B80]">
            수강권을 선택하면 금액·세션·기간이 자동 채워져요. 미선택 시 직접 입력하면 됩니다.
          </p>
        </CrmField>
        <CrmField label="담당 강사" required>
          <select
            className={crmInputClass}
            value={trainerId}
            onChange={(e) => setTrainerId(e.target.value ? Number(e.target.value) : "")}
          >
            <option value="">선택해 주세요</option>
            {staffList.map((s) => (
              <option key={s.id} value={s.id}>
                {s.display_name}
              </option>
            ))}
          </select>
        </CrmField>
        <CoTrainerPicker
          staffList={staffList}
          primaryId={trainerId}
          value={coTrainerIds}
          onChange={setCoTrainerIds}
        />
        <CrmField label="판매자" required>
          <select
            className={crmInputClass}
            value={sellerId}
            onChange={(e) => setSellerId(e.target.value ? Number(e.target.value) : "")}
          >
            <option value="">선택해 주세요</option>
            {staffList.map((s) => (
              <option key={s.id} value={s.id}>
                {s.display_name}
              </option>
            ))}
          </select>
          <p className="mt-1 text-[11px] text-[#A89B80]">
            실제로 판매한 직원을 골라 주세요. 담당 강사와 달라도 됩니다.
          </p>
        </CrmField>
        <CrmField label="발급 유형">
          <div className="grid grid-cols-4 gap-2">
            {(["new", "renewal", "trial", "service"] as const).map((t) => (
              <button
                key={t}
                onClick={() => setIssueType(t)}
                className={`px-2 py-2 rounded-lg text-[12.5px] font-medium
                  ${issueType === t
                    ? "border border-[#6B7B3A] bg-[#6B7B3A]/10 text-[#6B7B3A] dark:text-[#A8B87A]"
                    : "border border-[#E8E0D0] dark:border-zinc-700 bg-white dark:bg-zinc-900 text-[#3A342A] dark:text-zinc-300"
                  }`}
              >
                {ISSUE_TYPE_LABEL[t]}
              </button>
            ))}
          </div>
        </CrmField>
        <div className="grid grid-cols-2 gap-2">
          <CrmField label="총 세션 수" required>
            <input
              type="number"
              min={1}
              className={crmInputClass}
              value={totalSessions}
              onChange={(e) => setTotalSessions(Number(e.target.value) || 0)}
            />
          </CrmField>
          <CrmField label="수업 시간 (분)" required>
            <input
              type="number"
              min={10}
              step={5}
              className={crmInputClass}
              value={sessionMinutes}
              onChange={(e) => setSessionMinutes(Number(e.target.value) || 0)}
            />
          </CrmField>
        </div>

        {!showServiceSessions ? (
          <button
            type="button"
            onClick={() => setShowServiceSessions(true)}
            className="text-[12.5px] text-[#6B7B3A] dark:text-[#A8B87A] hover:underline font-medium"
          >
            + 서비스 섹션 수 추가하기
          </button>
        ) : (
          <CrmField label="서비스 섹션 수">
            <div className="flex items-center gap-2">
              <div className="relative flex-1">
                <input
                  type="number"
                  min={0}
                  className={`${crmInputClass} pr-9`}
                  value={serviceSessions}
                  onChange={(e) => setServiceSessions(Math.max(0, Number(e.target.value) || 0))}
                  placeholder="0"
                />
                <span className="absolute right-3 top-1/2 -translate-y-1/2 text-[12.5px] text-[#A89B80]">
                  회
                </span>
              </div>
              <button
                type="button"
                onClick={() => {
                  setShowServiceSessions(false);
                  setServiceSessions(0);
                }}
                className="text-[12px] text-[#8C8270] hover:underline"
              >
                제거
              </button>
            </div>
            <p className="mt-1.5 text-[11.5px] text-[#A89B80]">
              서비스 회차는 별도 &lsquo;서비스 수강권&rsquo;(0원)으로 따로 발급돼요. 담당·추가강사, 시작·만료일은 본 수강권과 동일합니다.
            </p>
          </CrmField>
        )}

        <CrmField label="결제 수단">
          <div className="grid grid-cols-4 gap-1.5">
            {(["card", "cash", "transfer", "etc"] as const).map((m) => (
              <button
                key={m}
                onClick={() => {
                  setPaymentMethod(m);
                  // 카드 결제는 부가세 포함 강제 (체크 꺼져 있으면 켜면서 금액 ×1.1)
                  if (m === "card" && !vatIncluded) {
                    setVatIncluded(true);
                    setPriceWon((prev) => (prev ? Math.round(prev * 1.1) : prev));
                  }
                }}
                className={`px-2 py-2 rounded-lg text-[12px] font-medium
                  ${paymentMethod === m
                    ? "border border-[#6B7B3A] bg-[#6B7B3A]/10 text-[#6B7B3A] dark:text-[#A8B87A]"
                    : "border border-[#E8E0D0] dark:border-zinc-700 bg-white dark:bg-zinc-900 text-[#3A342A] dark:text-zinc-300"
                  }`}
              >
                {PAYMENT_METHOD_LABEL[m]}
              </button>
            ))}
          </div>
          {paymentMethod === "etc" && (
            <input
              className={`${crmInputClass} mt-2`}
              value={paymentCustom}
              onChange={(e) => setPaymentCustom(e.target.value)}
              placeholder="결제 수단을 직접 입력하세요"
            />
          )}
        </CrmField>
        <CrmField label="결제 금액 (원)">
          <input
            type="text"
            inputMode="numeric"
            className={crmInputClass}
            value={priceWon ? formatWon(priceWon) : ""}
            onChange={(e) => setPriceWon(parseWon(e.target.value))}
            placeholder="0"
          />
          <label className="mt-2 flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={vatIncluded}
              onChange={(e) => {
                const checked = e.target.checked;
                // 카드 결제는 부가세 포함 해제 불가
                if (!checked && paymentMethod === "card") {
                  alert("카드 결제는 부가세 포함입니다.");
                  return;
                }
                setVatIncluded(checked);
                // 부가세 포함↔별도 토글 시 표시 금액을 환산(체크 해제=÷1.1, 재체크=×1.1).
                setPriceWon((prev) => (prev ? Math.round(checked ? prev * 1.1 : prev / 1.1) : prev));
              }}
              className="w-4 h-4 accent-[#6B7B3A]"
            />
            <span className="text-[12.5px] text-[#6B5D47] dark:text-zinc-400">
              부가세 포함 금액
            </span>
          </label>
        </CrmField>
        <CrmField label="할인 금액 (원)">
          <input
            type="text"
            inputMode="numeric"
            className={crmInputClass}
            value={discountWon ? formatWon(discountWon) : ""}
            onChange={(e) => setDiscountWon(parseWon(e.target.value))}
            placeholder="0"
          />
        </CrmField>
        <CouponPicker
          memberId={memberId}
          priceWon={priceWon}
          productType={passProducts.find((pp) => pp.id === pickedProductId)?.type ?? "personal"}
          productId={pickedProductId}
          vatIncluded={vatIncluded}
          applied={coupon}
          onApply={(c) => {
            setCoupon(c);
            setDiscountWon(c ? c.discountWon : 0);
          }}
        />
        {/* 보유 마일리지 사용 — 회원권 발급 창과 같은 모양 */}
        <div
          className={`rounded-lg border ${
            useMileage
              ? "border-[#B47B2A] bg-[#B47B2A]/5"
              : "border-[#E8E0D0] dark:border-zinc-700 bg-white dark:bg-zinc-900"
          } ${maxPassMileage <= 0 ? "opacity-50" : ""}`}
        >
          <label
            className={`flex items-center justify-between gap-3 px-3 py-2.5 ${
              maxPassMileage <= 0 ? "cursor-not-allowed" : "cursor-pointer"
            }`}
          >
            <span className="flex flex-col min-w-0">
              <span className="text-[13px] font-semibold text-[#2A251D] dark:text-zinc-100">
                보유 마일리지 사용
              </span>
              <span className="text-[11px] text-[#A89B80]">
                {!mileageAllowed
                  ? "이 상품은 마일리지로 구매할 수 없어요"
                  : `보유 ${ownedMileage.toLocaleString()}P${
                      maxPassMileage > 0 ? ` · 최대 ${maxPassMileage.toLocaleString()}P 사용 가능` : ""
                    }`}
              </span>
            </span>
            <input
              type="checkbox"
              checked={useMileage}
              disabled={maxPassMileage <= 0}
              onChange={(e) => {
                const on = e.target.checked;
                setUseMileage(on);
                // 켜면 최대치로 채우고(직원이 조정), 끄면 0
                setMileageUse(on ? maxPassMileage : 0);
              }}
              className="w-5 h-5 accent-[#B47B2A] shrink-0 disabled:opacity-40"
            />
          </label>
          {useMileage && (
            <div className="px-3 pb-3 -mt-0.5">
              <div className="flex items-stretch gap-2">
                <div className="flex-1 flex items-center gap-1.5 px-3 py-2 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 bg-white dark:bg-zinc-950">
                  <input
                    type="number"
                    min={0}
                    max={maxPassMileage}
                    value={mileageUse === 0 ? "" : mileageUse}
                    placeholder="0"
                    onChange={(e) => {
                      const v = Math.floor(Number(e.target.value) || 0);
                      setMileageUse(Math.max(0, Math.min(v, maxPassMileage)));
                    }}
                    className="flex-1 min-w-0 bg-transparent text-right text-[15px] font-bold text-[#2A251D] dark:text-zinc-100 tabular-nums focus:outline-none"
                  />
                  <span className="text-[13px] font-semibold text-[#8C8270] shrink-0">P</span>
                </div>
                <button
                  type="button"
                  onClick={() => setMileageUse(maxPassMileage)}
                  className="px-3 rounded-lg border border-[#B47B2A] text-[#B47B2A] text-[12.5px] font-semibold hover:bg-[#B47B2A]/10 shrink-0"
                >
                  전액
                </button>
              </div>
            </div>
          )}
        </div>
        <div className="grid grid-cols-2 gap-2">
          <CrmField label="결제일" required>
            <input
              type="date"
              className={crmInputClass}
              value={issuedAt}
              onChange={(e) => setIssuedAt(e.target.value)}
            />
          </CrmField>
          <CrmField label="시작일" required>
            <input
              type="date"
              className={crmInputClass}
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
            />
          </CrmField>
        </div>

        <CrmField label="유효 기간" required>
          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <input
                type="number"
                min={0}
                disabled={unlimited}
                className={`${crmInputClass} pr-9 disabled:opacity-50`}
                value={durationDays}
                onChange={(e) => {
                  const n = Math.max(0, Number(e.target.value) || 0);
                  setDurationDays(n);
                  setDurationUnit("day");
                  setDurationValue(n);
                }}
              />
              <span className="absolute right-3 top-1/2 -translate-y-1/2 text-[12.5px] text-[#A89B80]">
                일
              </span>
            </div>
            <label className="inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap">
              <input
                type="checkbox"
                checked={unlimited}
                onChange={(e) => setUnlimited(e.target.checked)}
                className="w-4 h-4 accent-[#6B7B3A]"
              />
              <span className="text-[12.5px] text-[#3A342A] dark:text-zinc-300">
                무기한
              </span>
            </label>
          </div>
          <div className="mt-1.5 text-[11.5px] text-[#6B5D47] dark:text-zinc-400">
            {unlimited ? (
              <>
                만료일: <strong className="text-[#B47B2A] dark:text-amber-300">무기한</strong>
              </>
            ) : (
              <>
                만료일:{" "}
                <strong className="text-[#6B7B3A] dark:text-[#A8B87A]">
                  {expiresAt || "—"}
                </strong>{" "}
                (시작일 {startDate || "—"} + {durationDays}일)
              </>
            )}
          </div>
        </CrmField>
        <CrmField label="메모">
          <textarea
            className={`${crmInputClass} min-h-[60px]`}
            value={memo}
            onChange={(e) => setMemo(e.target.value)}
          />
        </CrmField>
        {pickedComponents.length > 0 && (
          <div className="px-3 py-2.5 rounded-lg border border-[#B47B2A]/40 bg-[#B47B2A]/5">
            <div className="text-[12px] font-semibold text-[#B47B2A] mb-1">🎁 묶음 구성 (함께 발급)</div>
            <ul className="space-y-0.5">
              {pickedComponents.map((c, i) => (
                <li key={i} className="flex items-baseline justify-between text-[12px] text-[#6B5D47] dark:text-zinc-400">
                  <span className="truncate">+ {c.name || "구성 상품"} {c.billing_mode === "count" ? `${c.total_sessions ?? 0}회` : formatDuration(c.duration_value, c.duration_unit)}</span>
                  <span className="tabular-nums shrink-0 ml-2">{formatWon(c.price_won ?? 0)}원</span>
                </li>
              ))}
            </ul>
            <div className="mt-1.5 pt-1.5 border-t border-[#B47B2A]/20 flex items-baseline justify-between text-[12.5px] font-semibold text-[#3A342A] dark:text-zinc-200">
              <span>묶음 합계</span>
              <span className="tabular-nums">
                {formatWon(priceWon + pickedComponents.reduce((s, c) => s + Math.max(0, Math.floor(c.price_won ?? 0)), 0))}원
              </span>
            </div>
          </div>
        )}
        {error && (
          <div className="px-3 py-2 rounded-lg bg-red-50 dark:bg-red-950/40 text-[13px] text-red-700 dark:text-red-300">
            {error}
          </div>
        )}
        {/* 최종 결제 금액 = (결제금액 − 할인 − 마일리지) + 묶음 구성 합 */}
        {appliedPassMileage > 0 && (
          <div className="flex items-baseline justify-between px-1 mt-1.5 text-[12.5px] text-[#B47B2A] dark:text-amber-300">
            <span>마일리지 사용</span>
            <span className="tabular-nums font-semibold">−{appliedPassMileage.toLocaleString()}P</span>
          </div>
        )}
        <div className="flex items-baseline justify-between px-1 mt-1.5">
          <span className="text-[13.5px] font-semibold text-[#3A342A] dark:text-zinc-200">최종 결제 금액</span>
          <span className="text-[17px] font-bold text-[#6B7B3A] dark:text-[#A8B87A] tabular-nums">
            {formatWon(
              // money-ok: 발급 폼·장바구니의 priceWon=정가 입력값(DB price_won 아님)
              Math.max(0, priceWon - discountWon - appliedPassMileage) +
                pickedComponents.reduce((s, c) => s + Math.max(0, Math.floor(c.price_won ?? 0)), 0)
            )}
            원
          </span>
        </div>
        <button
          onClick={submit}
          disabled={submitting}
          className="w-full px-4 py-3 rounded-lg bg-[#6B7B3A] disabled:opacity-60 text-white text-[14.5px] font-semibold hover:bg-[#5a6932] mt-2"
        >
          {submitting ? "발급 중…" : pickedComponents.length > 0 ? "묶음 상품 발급" : "수강권 발급"}
        </button>
      </div>
    </CrmModal>
  );
}

/** 전자 계약서 작성 요청 — 어떤 계약서 양식으로 보낼지 고른 뒤 회원 앱으로 전송. 수강권/회원권 공용. */
function ContractRequestPickerModal({
  open,
  memberId,
  passId,
  membershipId,
  onClose,
}: {
  open: boolean;
  memberId: number;
  passId?: number;
  membershipId?: number;
  onClose: () => void;
}) {
  const { getIdToken } = useAuth();
  const [templates, setTemplates] = useState<{ id: number; title: string; category: string }[]>([]);
  const [loading, setLoading] = useState(false);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");

  // 계약자(직원) 서명 패드
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drawingRef = useRef(false);
  const [signatureEmpty, setSignatureEmpty] = useState(true);

  useEffect(() => {
    if (!open) return;
    setError("");
    setSelectedId(null);
    setSignatureEmpty(true);
    (async () => {
      setLoading(true);
      try {
        const token = await getIdToken();
        const res = await fetch("/api/crm/contracts", {
          headers: { authorization: `Bearer ${token}` },
          cache: "no-store",
        });
        const data = await res.json();
        const list = (data.contracts ?? []) as { id: number; title: string; category: string }[];
        setTemplates(list);
        // 양식이 1개여도 자동 선택하지 않고, 직원이 직접 계약서를 고르도록 함
      } catch {
        setError("계약서 양식을 불러오지 못했어요.");
      } finally {
        setLoading(false);
      }
    })();
  }, [open, getIdToken]);

  // 템플릿 선택 시 서명 캔버스 초기화 (선택 바뀌면 서명도 리셋)
  useEffect(() => {
    if (!open || selectedId === null) return;
    setSignatureEmpty(true);
    const c = canvasRef.current;
    if (!c) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = c.clientWidth * dpr;
    c.height = c.clientHeight * dpr;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.scale(dpr, dpr);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.lineWidth = 2;
    ctx.strokeStyle = "#2A251D";
  }, [open, selectedId]);

  const sigPos = (e: React.MouseEvent | React.TouchEvent) => {
    const c = canvasRef.current;
    if (!c) return { x: 0, y: 0 };
    const r = c.getBoundingClientRect();
    if ("touches" in e) {
      const t = e.touches[0];
      return { x: t.clientX - r.left, y: t.clientY - r.top };
    }
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const sigStart = (e: React.MouseEvent | React.TouchEvent) => {
    e.preventDefault();
    const ctx = canvasRef.current?.getContext("2d");
    if (!ctx) return;
    drawingRef.current = true;
    const { x, y } = sigPos(e);
    ctx.beginPath();
    ctx.moveTo(x, y);
  };
  const sigDraw = (e: React.MouseEvent | React.TouchEvent) => {
    if (!drawingRef.current) return;
    e.preventDefault();
    const ctx = canvasRef.current?.getContext("2d");
    if (!ctx) return;
    const { x, y } = sigPos(e);
    ctx.lineTo(x, y);
    ctx.stroke();
    setSignatureEmpty(false);
  };
  const sigEnd = () => {
    drawingRef.current = false;
  };
  const clearSig = () => {
    const c = canvasRef.current;
    const ctx = c?.getContext("2d");
    if (!c || !ctx) return;
    ctx.clearRect(0, 0, c.width, c.height);
    setSignatureEmpty(true);
  };

  const send = async (force = false) => {
    if (!selectedId || sending) return;
    if (signatureEmpty) {
      setError("계약자(직원) 서명을 먼저 완료해 주세요.");
      return;
    }
    const trainerSig = canvasRef.current?.toDataURL("image/png") ?? "";
    setSending(true);
    setError("");
    try {
      const token = await getIdToken();
      const res = await fetch("/api/crm/contracts/sign/request", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          member_id: memberId,
          ...(passId ? { pass_id: passId } : {}),
          ...(membershipId ? { membership_id: membershipId } : {}),
          template_id: selectedId,
          notify_app: true,
          trainer_signature_data_url: trainerSig,
          force,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "요청 실패");
      // 같은 계약서로 이미 요청한 pending 이 있으면 중복 전송 대신 물어본다.
      if (data.duplicate && data.existing) {
        setSending(false);
        const again = window.confirm(
          "이미 이 계약서로 작성을 요청한 내역이 있어요.\n\n[확인] 기존 요청을 유지(중복 전송 안 함)\n[취소] 새 계약서로 다시 요청(기존 요청은 대체)"
        );
        if (again) {
          onClose();
        } else {
          await send(true);
        }
        return;
      }
      alert(
        data.notified
          ? "회원 앱으로 전자 계약서 작성 요청을 보냈어요. 회원이 앱에서 약관 동의와 서명을 완료하면 계약이 등록돼요."
          : "회원이 앱을 열면 알림함에서 확인할 수 있어요. 앱 알림이 꺼져 있으면 폰 알림음은 안 울릴 수 있어요."
      );
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setSending(false);
    }
  };

  return (
    <CrmModal open={open} onClose={onClose} title="전자 계약서 작성 요청">
      <div className="space-y-3">
        <p className="text-[12.5px] text-[#6B5D47] dark:text-zinc-400">
          어떤 계약서로 작성을 요청할지 선택하고, 계약자(직원) 서명을 완료하면 회원용 앱으로 서명 요청이 전송됩니다.
        </p>
        {!loading && templates.length > 0 && (
          <div className="text-[12.5px] font-semibold text-[#2A251D] dark:text-zinc-100">
            ① 계약서 선택
          </div>
        )}
        {loading ? (
          <div className="py-8 text-center text-[13px] text-[#8C8270]">불러오는 중…</div>
        ) : templates.length === 0 ? (
          <div className="px-4 py-6 text-center text-[13px] text-[#8C8270] border border-dashed border-[#E8E0D0] dark:border-zinc-700 rounded-xl">
            등록된 계약서 양식이 없어요. 설정 → 계약서 관리에서 먼저 양식을 등록해 주세요.
          </div>
        ) : (
          <ul className={`space-y-2 overflow-y-auto ${selectedId !== null ? "max-h-[24vh]" : "max-h-[46vh]"}`}>
            {templates.map((t) => {
              const sel = selectedId === t.id;
              return (
                <li key={t.id}>
                  <button
                    type="button"
                    onClick={() => setSelectedId(t.id)}
                    className={`w-full text-left px-3.5 py-2.5 rounded-xl border transition-colors ${
                      sel
                        ? "border-[#6B7B3A] bg-[#6B7B3A]/8 dark:bg-[#6B7B3A]/20"
                        : "border-[#E8E0D0] dark:border-zinc-700 hover:bg-[#F5F0E5] dark:hover:bg-zinc-800/60"
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      <span
                        className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${
                          sel ? "border-[#6B7B3A] bg-[#6B7B3A] text-white" : "border-[#C7B89B]"
                        }`}
                      >
                        {sel && (
                          <svg className="h-2.5 w-2.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={4}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                          </svg>
                        )}
                      </span>
                      <span className="text-[13.5px] font-semibold text-[#2A251D] dark:text-zinc-100">{t.title}</span>
                      {t.category && (
                        <span className="ml-auto text-[11px] text-[#A89B80]">{t.category}</span>
                      )}
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {selectedId !== null && (
          <div>
            <div className="mb-1.5 text-[12.5px] font-semibold text-[#2A251D] dark:text-zinc-100">
              ② 계약자(직원) 서명
            </div>
            <div className="rounded-lg border border-[#E8E0D0] dark:border-zinc-700 bg-white overflow-hidden">
              <canvas
                ref={canvasRef}
                className="block w-full h-36 touch-none cursor-crosshair"
                onMouseDown={sigStart}
                onMouseMove={sigDraw}
                onMouseUp={sigEnd}
                onMouseLeave={sigEnd}
                onTouchStart={sigStart}
                onTouchMove={sigDraw}
                onTouchEnd={sigEnd}
              />
            </div>
            <div className="mt-1.5 flex items-center justify-between">
              <span className="text-[12px] text-[#A89B80]">
                {signatureEmpty ? "여기에 직원 서명을 해주세요" : "서명 완료"}
              </span>
              <button
                type="button"
                onClick={clearSig}
                className="text-[12px] text-[#6B5D47] dark:text-zinc-400 hover:underline"
              >
                서명 지우기
              </button>
            </div>
          </div>
        )}
        {error && (
          <div className="px-3 py-2 rounded-lg bg-red-50 dark:bg-red-950/40 text-[12.5px] text-red-700 dark:text-red-300">{error}</div>
        )}
        {templates.length > 0 && (
          <button
            type="button"
            onClick={() => send()}
            disabled={!selectedId || signatureEmpty || sending}
            className="w-full px-4 py-2.5 rounded-lg bg-[#B47B2A] text-white text-[13.5px] font-semibold hover:bg-[#9c682a] disabled:opacity-50"
          >
            {sending
              ? "요청 보내는 중…"
              : !selectedId
                ? "계약서를 선택하세요"
                : signatureEmpty
                  ? "직원 서명 후 요청 보내기"
                  : "서명 완료 · 작성 요청 보내기"}
          </button>
        )}
      </div>
    </CrmModal>
  );
}

/** 추가 강사(공동 진행) 다중 선택 — 칩 + 드롭다운으로 추가/삭제 */
function CoTrainerPicker({
  staffList,
  primaryId,
  value,
  onChange,
}: {
  staffList: { id: number; display_name: string; role: string; status: string }[];
  primaryId: number | "";
  value: number[];
  onChange: (ids: number[]) => void;
}) {
  const nameOf = (id: number) => staffList.find((s) => s.id === id)?.display_name ?? `#${id}`;
  const selectable = staffList.filter(
    (s) => s.status === "active" && s.id !== primaryId && !value.includes(s.id)
  );
  return (
    <div>
      <div className="text-[12px] text-[#8C8270] dark:text-zinc-500 mb-1">추가 강사 (공동 진행)</div>
      {value.length > 0 && (
        <div className="flex flex-wrap gap-1.5 mb-2">
          {value.map((id) => (
            <span
              key={id}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-full bg-[#6B7B3A]/12 text-[#4d5a28] dark:text-[#A8B87A] text-[12px]"
            >
              {nameOf(id)}
              <button
                type="button"
                onClick={() => onChange(value.filter((v) => v !== id))}
                className="text-[#8C8270] hover:text-red-600"
                title="제거"
              >
                ✕
              </button>
            </span>
          ))}
        </div>
      )}
      <select
        value=""
        onChange={(e) => {
          const id = Number(e.target.value);
          if (id) onChange([...value, id]);
        }}
        className={crmInputClass}
        disabled={selectable.length === 0}
      >
        <option value="">
          {selectable.length === 0 ? "추가할 강사 없음" : "+ 추가 강사 선택"}
        </option>
        {selectable.map((s) => (
          <option key={s.id} value={s.id}>
            {s.display_name} ({s.role})
          </option>
        ))}
      </select>
    </div>
  );
}

function PassDetailModal({
  passId,
  staffList,
  startInEdit,
  onClose,
  onRefunded,
}: {
  passId: number | null;
  staffList: { id: number; display_name: string; role: string; status: string }[];
  startInEdit?: boolean;
  onClose: () => void;
  onRefunded: () => void;
}) {
  const { getIdToken } = useAuth();
  const [detail, setDetail] = useState<{
    pass: Pass & {
      seller_member_id: number;
      vat_included: boolean;
      memo: string | null;
      created_at: string;
    };
    member: { id: number; name: string; phone: string } | null;
    reservations: {
      id: number;
      starts_at: string;
      ends_at: string;
      status: string;
      consumed: boolean;
    }[];
    co_trainers?: { id: number; name: string }[];
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [refunding, setRefunding] = useState(false);
  const [refundOpen, setRefundOpen] = useState(false);
  const [holdOpen, setHoldOpen] = useState(false);
  // 이 수강권의 진행 중(active) 홀딩 기록 — is_paused 플래그가 아니라 crm_pauses 로 판정.
  const [activePause, setActivePause] = useState<{ id: number; start_date: string; end_date: string } | null>(null);
  const [unholding, setUnholding] = useState(false);
  const [editing, setEditing] = useState(false);
  const [canEdit, setCanEdit] = useState(false);
  const [canRefund, setCanRefund] = useState(false);
  const [contractPickerOpen, setContractPickerOpen] = useState(false);
  // 수정 폼 값 (편집 시작 시 detail 로부터 초기화)
  const [editTrainerId, setEditTrainerId] = useState<number | "">("");
  const [editCoTrainerIds, setEditCoTrainerIds] = useState<number[]>([]);
  const [editSellerId, setEditSellerId] = useState<number | "">("");
  const [editLessonKind, setEditLessonKind] = useState("");
  const [editSessionMinutes, setEditSessionMinutes] = useState(60);
  const [editTotal, setEditTotal] = useState(0);
  const [editRemaining, setEditRemaining] = useState(0);
  const [editService, setEditService] = useState(0);
  const [editIssuedAt, setEditIssuedAt] = useState("");
  const [editStartDate, setEditStartDate] = useState("");
  const [editExpires, setEditExpires] = useState("");
  const [editPriceWon, setEditPriceWon] = useState(0);
  const [editVatIncluded, setEditVatIncluded] = useState(false);
  const [editPaymentMethod, setEditPaymentMethod] = useState<string>("card");
  const [editPaymentCustom, setEditPaymentCustom] = useState("");
  const [editMemo, setEditMemo] = useState("");
  const [editAttendanceMileageEnabled, setEditAttendanceMileageEnabled] = useState(false);
  const [editAttendanceMileageEarn, setEditAttendanceMileageEarn] = useState(0);
  const [saving, setSaving] = useState(false);

  // 수강권 수정 권한 조회
  useEffect(() => {
    (async () => {
      try {
        const token = await getIdToken();
        if (!token) return;
        const res = await fetch("/api/crm/bootstrap", {
          headers: { authorization: `Bearer ${token}` },
          cache: "no-store",
        });
        if (res.ok) {
          const data = await res.json();
          setCanEdit(!!data?.permissions?.["passes.edit"]);
          setCanRefund(!!data?.permissions?.["passes.refund"]);
        }
      } catch {
        /* ignore */
      }
    })();
  }, [getIdToken]);

  useEffect(() => {
    setEditing(false); // 열 때마다 보기 모드로 초기화 (startInEdit 이면 아래 이펙트가 편집으로 전환)
    setUnholding(false);
    setActivePause(null);
    if (passId === null) {
      setDetail(null);
      setError("");
      return;
    }
    (async () => {
      setLoading(true);
      setError("");
      try {
        const token = await getIdToken();
        if (!token) throw new Error("로그인 정보를 확인할 수 없습니다");
        const res = await fetch(`/api/crm/passes/${passId}`, {
          headers: { authorization: `Bearer ${token}` },
          cache: "no-store",
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data?.error || "조회 실패");
        setDetail(data);
        // 이 수강권의 진행 중 홀딩 기록 조회 (홀딩/홀딩 해제 버튼 분기용)
        const mid = data?.member?.id;
        if (mid) {
          const pRes = await fetch(`/api/crm/pauses?member_id=${mid}`, {
            headers: { authorization: `Bearer ${token}` },
            cache: "no-store",
          });
          if (pRes.ok) {
            const ps = ((await pRes.json()).pauses ?? []) as {
              id: number; pass_id: number | null; status: string; start_date: string; end_date: string;
            }[];
            const act = ps.find((p) => p.pass_id === passId && p.status === "active") ?? null;
            setActivePause(act ? { id: act.id, start_date: act.start_date, end_date: act.end_date } : null);
          }
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : "네트워크 오류");
      } finally {
        setLoading(false);
      }
    })();
  }, [passId, getIdToken]);

  // 수강권 단독 홀딩 해제 (진행중 홀딩=연장분 원복). crm_pauses 기준.
  const doUnhold = async () => {
    if (!detail || unholding) return;
    if (!window.confirm("이 수강권의 홀딩을 해제할까요?\n진행 중인 홀딩이면 연장했던 만료일이 원복됩니다.")) return;
    setUnholding(true);
    setError("");
    try {
      const token = await getIdToken();
      const res = await fetch("/api/crm/pauses/unhold-item", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ kind: "pass", id: detail.pass.id }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "홀딩 해제 실패");
      onRefunded();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "네트워크 오류");
      setUnholding(false);
    }
  };

  const refund = async (refundWon: number, reason: string, restoreMileage: boolean) => {
    if (!detail || refunding) return;
    setRefunding(true);
    setError("");
    try {
      const token = await getIdToken();
      const qs = `?refund_won=${refundWon}&reason=${encodeURIComponent(reason)}${restoreMileage ? "&restore_mileage=1" : ""}`;
      const res = await fetch(`/api/crm/passes/${detail.pass.id}${qs}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ refund_won: refundWon, reason, restore_mileage: restoreMileage }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "환불 실패");
      setRefundOpen(false);
      onRefunded();
    } catch (e) {
      setError(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setRefunding(false);
    }
  };

  const startEdit = () => {
    if (!detail?.pass) return;
    const p = detail.pass;
    setEditTrainerId(p.trainer_member_id);
    setEditCoTrainerIds((detail.co_trainers ?? []).map((c) => c.id));
    setEditSellerId(p.seller_member_id);
    setEditLessonKind(p.lesson_kind ?? "");
    setEditSessionMinutes(p.session_minutes ?? 50);
    setEditTotal(p.total_sessions ?? 0);
    setEditRemaining(p.remaining_sessions ?? 0);
    setEditService(p.service_sessions ?? 0);
    setEditIssuedAt(p.issued_at ?? "");
    setEditStartDate((p as Pass & { start_date?: string | null }).start_date ?? "");
    setEditExpires(p.expires_at ?? ""); // 9999-12-31(무기한)도 그대로 유지 → 체크박스로 표시
    setEditPriceWon(p.price_won ?? 0);
    setEditVatIncluded(!!p.vat_included);
    setEditPaymentMethod(p.payment_method || "card");
    setEditPaymentCustom(p.payment_method_custom ?? "");
    setEditMemo(p.memo ?? "");
    setEditAttendanceMileageEarn(p.attendance_mileage_earn ?? 0);
    setEditAttendanceMileageEnabled((p.attendance_mileage_earn ?? 0) > 0);
    setEditing(true);
    setError("");
  };

  // 결제내역 '수정' 진입 시(startInEdit) 권한 확인 후 바로 편집 폼으로 시작
  useEffect(() => {
    if (startInEdit && detail?.pass && canEdit && !editing) startEdit();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [startInEdit, detail, canEdit]);

  const saveEdit = async () => {
    if (!detail?.pass || saving) return;
    setSaving(true);
    setError("");
    try {
      const token = await getIdToken();
      const res = await fetch(`/api/crm/passes/${detail.pass.id}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          trainer_member_id: editTrainerId || undefined,
          co_trainer_ids: editCoTrainerIds,
          seller_member_id: editSellerId || undefined,
          lesson_kind: editLessonKind || undefined,
          session_minutes: editSessionMinutes,
          total_sessions: editTotal,
          remaining_sessions: Math.min(editRemaining, editTotal),
          service_sessions: editService,
          issued_at: editIssuedAt || undefined,
          // 결제일을 바꾸면 결제내역의 결제일(paid_at)도 같은 날로 맞춘다(단일 결제 건).
          paid_at: editIssuedAt || undefined,
          start_date: editStartDate || undefined,
          expires_at: editExpires || undefined,
          price_won: editPriceWon,
          vat_included: editVatIncluded,
          payment_method: editPaymentMethod,
          payment_method_custom: editPaymentMethod === "etc" ? editPaymentCustom : undefined,
          memo: editMemo,
          attendance_mileage_earn: editAttendanceMileageEnabled
            ? Math.max(0, editAttendanceMileageEarn)
            : 0,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "수정 실패");
      setEditing(false);
      onRefunded();
    } catch (e) {
      setError(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setSaving(false);
    }
  };

  const open = passId !== null;
  const staffMap = new Map(staffList.map((s) => [s.id, s.display_name]));
  const pass = detail?.pass;
  const trainerName = pass
    ? pass.trainer_member_id
      ? staffMap.get(pass.trainer_member_id) ?? "—"
      : "미배정"
    : "—";
  const coTrainerNames = (detail?.co_trainers ?? [])
    .map((c) => c.name || staffMap.get(c.id) || "")
    .filter(Boolean)
    .join(", ");
  const sellerName = pass ? staffMap.get(pass.seller_member_id) ?? "—" : "—";
  const paymentLabel = pass
    ? pass.payment_method === "etc" && pass.payment_method_custom
      ? `${pass.payment_method_custom} (기타)`
      : PAYMENT_METHOD_LABEL[pass.payment_method] ?? pass.payment_method
    : "";

  // 헤더 칩: 홀딩 기간 내=hold(홀딩중) / 홀딩 시작 전=hold_scheduled(홀딩예정) / 수강권 미시작=scheduled(예정).
  const passHoldTodayKst = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  const passStartYmd = (pass as { start_date?: string | null } | undefined)?.start_date ?? null;
  const passHoldState: "hold" | "hold_scheduled" | "scheduled" | null =
    activePause && activePause.start_date <= passHoldTodayKst && passHoldTodayKst <= activePause.end_date
      ? "hold"
      : activePause && activePause.start_date > passHoldTodayKst
        ? "hold_scheduled"
        : passStartYmd && passStartYmd > passHoldTodayKst
          ? "scheduled"
          : null;

  return (
    <>
    <CrmModal open={open} onClose={onClose} title="수강권 상세" size="lg">
      {loading ? (
        <div className="text-[13px] text-[#8C8270] py-6 text-center">불러오는 중…</div>
      ) : !detail || !pass ? (
        <div className="text-[13px] text-red-700 py-6 text-center">{error || "정보를 불러올 수 없습니다."}</div>
      ) : (
        <div className="space-y-4">
          <div className="px-4 py-3 rounded-xl border border-[#E8E0D0] dark:border-zinc-800 bg-[#FBF7EB] dark:bg-zinc-900/60">
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-[15px] font-bold text-[#2A251D] dark:text-zinc-100">
                {pass.lesson_kind}
              </span>
              <span className="flex items-center gap-1.5">
                {passHoldState === "hold" && (
                  <span className="px-2 py-0.5 rounded-full bg-red-500/15 text-red-600 dark:text-red-400 text-[11px] font-bold">
                    홀딩중
                  </span>
                )}
                {passHoldState === "hold_scheduled" && (
                  <span className="px-2 py-0.5 rounded-full bg-[#B47B2A]/15 text-[#B47B2A] dark:text-amber-300 text-[11px] font-bold">
                    홀딩예정
                  </span>
                )}
                {passHoldState === "scheduled" && (
                  <span className="px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-600 dark:text-sky-400 text-[11px] font-bold">
                    예정
                  </span>
                )}
                <PassStatusChip
                  status={pass.status}
                  totalSessions={pass.total_sessions}
                  remainingSessions={pass.remaining_sessions}
                />
              </span>
            </div>
            <div className="mt-1.5 text-[12.5px] text-[#6B5D47] dark:text-zinc-400">
              {ISSUE_TYPE_LABEL[pass.issue_type] ?? pass.issue_type} ·{" "}
              잔여 <strong className="text-[#6B7B3A] dark:text-[#A8B87A]">{pass.remaining_sessions}</strong>/{pass.total_sessions}회 ·{" "}
              {pass.session_minutes}분 수업
            </div>
            {activePause && (
              <div className="mt-0.5 text-[12px] font-medium text-[#B47B2A] dark:text-amber-300">
                홀딩 {activePause.start_date} ~ {activePause.end_date}
                {passHoldState === "hold_scheduled" ? " (예정)" : ""}
              </div>
            )}
            {(() => {
              // 예약가능 = 잔여(출석·노쇼로 차감된 것 제외) − 예약대기(booked/requested)
              const upcoming = (detail.reservations ?? []).filter(
                (r) => r.status === "booked" || r.status === "requested"
              ).length;
              if (upcoming <= 0) return null;
              const available = Math.max(0, (pass.remaining_sessions ?? 0) - upcoming);
              return (
                <div className="mt-0.5 text-[12px] text-[#6B5D47] dark:text-zinc-400">
                  예약 대기 <strong>{upcoming}</strong>건 · 예약 가능{" "}
                  <strong className="text-[#6B7B3A] dark:text-[#A8B87A]">{available}</strong>회
                </div>
              );
            })()}
          </div>

          <DetailGrid
            rows={[
              ["회원", detail.member?.name ?? "—"],
              ["담당 강사", trainerName],
              ...(coTrainerNames ? [["추가 강사", coTrainerNames] as [string, string]] : []),
              ["판매 직원", sellerName],
              ["결제일", pass.issued_at],
              [
                "시작일",
                (pass as Pass & { start_date?: string }).start_date ?? pass.issued_at,
              ],
              ["만료일", pass.expires_at === "9999-12-31" ? "무기한" : pass.expires_at],
              // 라벨을 '상품 금액' 으로 — 마일리지를 쓰면 실제 결제액과 다르다(실결제는 결제내역)
              ["상품 금액", `${formatWon(pass.price_won)}원${pass.vat_included ? " (부가세 포함)" : ""}`],
              ["결제 수단", paymentLabel],
            ]}
          />

          {!editing && pass.status === "valid" && detail.member && (
            <div className="flex flex-wrap items-center gap-2">
              <Link
                href={`/crm/contracts/sign/new?member_id=${detail.member.id}&pass_id=${pass.id}`}
                className="inline-flex px-3 py-1.5 rounded-lg border border-[#B47B2A] text-[#B47B2A] dark:border-amber-300 dark:text-amber-300 text-[12.5px] font-semibold hover:bg-amber-50/60"
              >
                전자 계약서
              </Link>
              <button
                type="button"
                onClick={() => setContractPickerOpen(true)}
                className="inline-flex px-3 py-1.5 rounded-lg bg-[#B47B2A] text-white text-[12.5px] font-semibold hover:bg-[#9c682a]"
              >
                전자 계약서 작성 요청
              </button>
            </div>
          )}

          {editing && (
            <div className="rounded-2xl border-2 border-[#6B7B3A]/40 bg-[#FBF7EB]/40 dark:bg-zinc-900/40 p-4 space-y-3">
              <div className="text-[13px] font-semibold text-[#2A251D] dark:text-zinc-100">
                수강권 수정
              </div>
              <div className="grid grid-cols-2 gap-3">
                <CrmField label="담당 강사">
                  <select
                    value={editTrainerId}
                    onChange={(e) =>
                      setEditTrainerId(e.target.value ? Number(e.target.value) : "")
                    }
                    className={crmInputClass}
                  >
                    <option value="">미배정 (나중에 배정)</option>
                    {staffList
                      .filter((s) => s.status === "active")
                      .map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.display_name} ({s.role})
                        </option>
                      ))}
                  </select>
                </CrmField>
                <div className="col-span-2">
                  <CoTrainerPicker
                    staffList={staffList}
                    primaryId={editTrainerId}
                    value={editCoTrainerIds}
                    onChange={setEditCoTrainerIds}
                  />
                </div>
                <CrmField label="판매 직원">
                  <select
                    value={editSellerId}
                    onChange={(e) =>
                      setEditSellerId(e.target.value ? Number(e.target.value) : "")
                    }
                    className={crmInputClass}
                  >
                    <option value="">선택</option>
                    {staffList
                      .filter((s) => s.status === "active")
                      .map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.display_name} ({s.role})
                        </option>
                      ))}
                  </select>
                </CrmField>
                <CrmField label="수업 종류">
                  <input
                    type="text"
                    value={editLessonKind}
                    onChange={(e) => setEditLessonKind(e.target.value)}
                    className={crmInputClass}
                    placeholder="예: PT 개인 레슨"
                  />
                </CrmField>
                <CrmField label="회당 수업 시간(분)">
                  <input
                    type="number"
                    min={0}
                    value={editSessionMinutes}
                    onChange={(e) =>
                      setEditSessionMinutes(Math.max(0, Number(e.target.value) || 0))
                    }
                    className={crmInputClass}
                  />
                </CrmField>
                <CrmField label="총 세션">
                  <input
                    type="number"
                    min={0}
                    value={editTotal}
                    onChange={(e) => setEditTotal(Math.max(0, Number(e.target.value) || 0))}
                    className={crmInputClass}
                  />
                </CrmField>
                <CrmField label="잔여 세션">
                  <input
                    type="number"
                    min={0}
                    max={editTotal}
                    value={editRemaining}
                    onChange={(e) =>
                      setEditRemaining(Math.max(0, Number(e.target.value) || 0))
                    }
                    className={crmInputClass}
                  />
                </CrmField>
                <CrmField label="서비스 세션">
                  <input
                    type="number"
                    min={0}
                    value={editService}
                    onChange={(e) => setEditService(Math.max(0, Number(e.target.value) || 0))}
                    className={crmInputClass}
                  />
                  <p className="mt-1 text-[11.5px] text-[#A89B80]">무료 보너스 세션 · 수업료 미포함</p>
                </CrmField>
                <CrmField label="결제일">
                  <input
                    type="date"
                    value={editIssuedAt}
                    onChange={(e) => setEditIssuedAt(e.target.value)}
                    className={crmInputClass}
                  />
                </CrmField>
                <CrmField label="시작일">
                  <input
                    type="date"
                    value={editStartDate}
                    onChange={(e) => setEditStartDate(e.target.value)}
                    className={crmInputClass}
                  />
                </CrmField>
                <CrmField label="만료일">
                  <div className="space-y-1.5">
                    <input
                      type="date"
                      value={editExpires === "9999-12-31" ? "" : editExpires}
                      disabled={editExpires === "9999-12-31"}
                      onChange={(e) => setEditExpires(e.target.value)}
                      className={`${crmInputClass} disabled:opacity-50`}
                    />
                    <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={editExpires === "9999-12-31"}
                        onChange={(e) => setEditExpires(e.target.checked ? "9999-12-31" : "")}
                        className="w-4 h-4 accent-[#6B7B3A]"
                      />
                      <span className="text-[12.5px] text-[#3A342A] dark:text-zinc-300">무기한</span>
                    </label>
                  </div>
                </CrmField>
                <CrmField label="결제 금액(원)">
                  <input
                    className={`${crmInputClass} text-right`}
                    value={editPriceWon ? formatWon(editPriceWon) : ""}
                    onChange={(e) => setEditPriceWon(parseWon(e.target.value))}
                    inputMode="numeric"
                  />
                </CrmField>
                <CrmField label="결제 수단">
                  <select
                    value={editPaymentMethod}
                    onChange={(e) => setEditPaymentMethod(e.target.value)}
                    className={crmInputClass}
                  >
                    {(["card", "cash", "transfer", "etc"] as const).map((m) => (
                      <option key={m} value={m}>
                        {PAYMENT_METHOD_LABEL[m]}
                      </option>
                    ))}
                  </select>
                </CrmField>
                {editPaymentMethod === "etc" && (
                  <CrmField label="결제 수단 직접 입력">
                    <input
                      className={crmInputClass}
                      value={editPaymentCustom}
                      onChange={(e) => setEditPaymentCustom(e.target.value)}
                      placeholder="예: 상품권"
                    />
                  </CrmField>
                )}
              </div>
              <label className="flex items-center gap-2 text-[13px] text-[#3A342A] dark:text-zinc-300">
                <input
                  type="checkbox"
                  checked={editVatIncluded}
                  onChange={(e) => setEditVatIncluded(e.target.checked)}
                />
                부가세 포함 금액
              </label>
              <CrmField label="메모">
                <textarea
                  value={editMemo}
                  onChange={(e) => setEditMemo(e.target.value)}
                  className={`${crmInputClass} min-h-[60px]`}
                />
              </CrmField>

              <div className="rounded-lg border border-[#E8E0D0]/70 dark:border-zinc-800 bg-[#FBF7EB]/40 dark:bg-zinc-900/40 px-3 py-2.5">
                <label className="flex items-center gap-2 text-[13px] font-semibold text-[#3A342A] dark:text-zinc-200">
                  <input
                    type="checkbox"
                    checked={editAttendanceMileageEnabled}
                    onChange={(e) => setEditAttendanceMileageEnabled(e.target.checked)}
                    className="w-4 h-4 accent-[#6B7B3A]"
                  />
                  출석 시 마일리지 적립
                </label>
                {editAttendanceMileageEnabled && (
                  <div className="mt-2 relative max-w-[200px]">
                    <input
                      type="number"
                      min={0}
                      value={editAttendanceMileageEarn}
                      onChange={(e) =>
                        setEditAttendanceMileageEarn(Math.max(0, Number(e.target.value) || 0))
                      }
                      className={`${crmInputClass} pr-9`}
                    />
                    <span className="absolute right-3 top-1/2 -translate-y-1/2 text-[12.5px] text-[#A89B80]">
                      P
                    </span>
                  </div>
                )}
                <p className="mt-1.5 text-[11.5px] text-[#A89B80]">
                  이 수강권으로 체크인할 때마다 자동 적립 (하루 1회)
                </p>
              </div>

              <div className="flex gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setEditing(false)}
                  disabled={saving}
                  className="flex-1 px-4 py-2 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 text-[13px] font-semibold text-[#3A342A] dark:text-zinc-300 hover:bg-[#F5F0E5] disabled:opacity-50"
                >
                  취소
                </button>
                <button
                  type="button"
                  onClick={saveEdit}
                  disabled={saving}
                  className="flex-1 px-4 py-2 rounded-lg bg-[#6B7B3A] text-white text-[13px] font-semibold hover:bg-[#5a6932] disabled:opacity-50"
                >
                  {saving ? "저장 중…" : "저장"}
                </button>
              </div>
            </div>
          )}

          {!editing && pass.memo && (
            <div className="px-3.5 py-2.5 rounded-lg bg-[#FBF7EB] dark:bg-zinc-900/60 border border-[#E8E0D0]/70 dark:border-zinc-800 text-[12.5px] text-[#6B5D47] dark:text-zinc-400 whitespace-pre-wrap leading-relaxed">
              <strong className="text-[#3A342A] dark:text-zinc-300">메모 ·</strong> {pass.memo}
            </div>
          )}

          <section>
            <div className="mb-2 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[12.5px]">
              <h3 className="text-[13.5px] font-semibold text-[#2A251D] dark:text-zinc-100">
                예약 전체 내역 ({detail.reservations.length})
              </h3>
              <span className="text-[#D8CDB6] dark:text-zinc-600">|</span>
              <span className="font-medium text-[#487596] dark:text-[#8FB7D4]">
                예약중 ({detail.reservations.filter((r) => r.status === "booked").length})
              </span>
              <span className="font-medium text-[#6B7B3A] dark:text-[#A8B87A]">
                수업 완료 ({detail.reservations.filter((r) => r.status === "attended").length})
              </span>
              <span className="font-medium text-red-600 dark:text-red-400">
                노쇼 ({detail.reservations.filter((r) => r.status === "noshow").length})
              </span>
              <span className="font-medium text-[#A89B80] dark:text-zinc-500">
                예약 취소 ({detail.reservations.filter((r) => r.status === "cancelled").length})
              </span>
            </div>
            {detail.reservations.length === 0 ? (
              <div className="px-4 py-6 text-center text-[12.5px] text-[#8C8270] border border-dashed border-[#E8E0D0] dark:border-zinc-700 rounded-lg">
                아직 예약·수업 기록이 없습니다.
              </div>
            ) : (
              <ul className="space-y-1.5 max-h-[200px] overflow-y-auto">
                {detail.reservations.map((r, i) => (
                  <li
                    key={r.id}
                    className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg border border-[#E8E0D0]/60 dark:border-zinc-800 bg-[#FEFCF7] dark:bg-zinc-900 text-[12.5px]"
                  >
                    <span className="text-[#3A342A] dark:text-zinc-300">
                      <span className="mr-1.5 font-bold text-[#6B7B3A] dark:text-[#A8B87A] tabular-nums">
                        [{i + 1}]
                      </span>
                      {formatDateRange(r.starts_at, r.ends_at)}
                    </span>
                    <span className="flex items-center gap-1.5 text-[#8C8270] dark:text-zinc-500">
                      <PassReservationChip status={r.status} />
                      <span className={r.consumed ? "text-[#B47B2A]" : "text-[#A89B80]"}>
                        {r.consumed ? "차감" : "미차감"}
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {error && (
            <div className="px-3 py-2 rounded-lg bg-red-50 dark:bg-red-950/40 text-[13px] text-red-700 dark:text-red-300">
              {error}
            </div>
          )}

          <div className="flex flex-wrap gap-2 pt-1">
            {canEdit && !editing && pass.status === "valid" && (
              <button
                onClick={startEdit}
                disabled={refunding}
                className="flex-1 min-w-[100px] px-4 py-2.5 rounded-lg border border-[#6B7B3A] text-[#6B7B3A] dark:border-[#A8B87A] dark:text-[#A8B87A] text-[13.5px] font-semibold hover:bg-[#6B7B3A]/8 disabled:opacity-50"
              >
                수강권 수정
              </button>
            )}
            {pass.status === "valid" &&
              (activePause ? (
                <button
                  onClick={doUnhold}
                  disabled={refunding || unholding}
                  className="flex-1 min-w-[100px] px-4 py-2.5 rounded-lg border border-[#B47B2A]/60 bg-[#B47B2A]/10 text-[#B47B2A] dark:text-amber-300 text-[13.5px] font-semibold hover:bg-[#B47B2A]/20 disabled:opacity-60"
                  title="홀딩 중 · 눌러서 해제"
                >
                  {unholding ? "해제 중…" : "▶ 홀딩 해제"}
                </button>
              ) : (
                <button
                  onClick={() => setHoldOpen(true)}
                  disabled={refunding}
                  className="flex-1 min-w-[100px] px-4 py-2.5 rounded-lg border border-[#B47B2A] text-[#B47B2A] dark:border-amber-300 dark:text-amber-300 text-[13.5px] font-semibold hover:bg-amber-50/60 disabled:opacity-60"
                >
                  ⏸ 홀딩 (일시정지)
                </button>
              ))}
            {pass.status === "valid" && canRefund && (
              <button
                onClick={() => setRefundOpen(true)}
                disabled={refunding}
                className="flex-1 min-w-[100px] px-4 py-2.5 rounded-lg border border-red-200 dark:border-red-900 text-red-700 dark:text-red-300 text-[13.5px] font-semibold hover:bg-red-50 disabled:opacity-60"
              >
                {refunding ? "처리 중…" : "환불 처리"}
              </button>
            )}
            {/* 닫기: 항상 맨 오른쪽 */}
            <button
              onClick={onClose}
              disabled={refunding}
              className="flex-1 min-w-[100px] px-4 py-2.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 text-[13.5px] font-semibold text-[#3A342A] dark:text-zinc-300 hover:bg-[#F5F0E5] dark:hover:bg-zinc-800 disabled:opacity-50"
            >
              닫기
            </button>
          </div>
        </div>
      )}

      <RefundDialog
        open={refundOpen}
        productName={pass ? stripPassCountSuffix(pass.lesson_kind) : "수강권"}
        paidWon={Math.max(0, (pass?.price_won ?? 0) - (pass?.mileage_used ?? 0))}
        mileageUsed={pass?.mileage_used ?? 0}
        busy={refunding}
        error={error}
        notice={[
          "결제내역에 환불 이력이 남고, 누적 결제에서 환불액만큼 빠집니다",
          "환불 시점 이후의 예약은 자동 취소됩니다 (지나간 수업 이력은 그대로 남습니다)",
          "⚠️ 카드 대금은 자동으로 돌아가지 않습니다 — PG(토스)에서 따로 취소해 주세요",
        ]}
        onClose={() => setRefundOpen(false)}
        onSubmit={(won, reason, restoreMileage) => void refund(won, reason, restoreMileage)}
      />

      <HoldModal
        open={holdOpen}
        passId={pass?.id ?? null}
        membershipId={null}
        onClose={() => setHoldOpen(false)}
        onDone={() => {
          setHoldOpen(false);
          onRefunded(); // 모달 닫고 부모 갱신 (이름은 refund지만 그냥 reload 트리거)
        }}
      />
    </CrmModal>
    <ContractRequestPickerModal
      open={contractPickerOpen}
      memberId={detail?.member?.id ?? 0}
      passId={pass?.id}
      onClose={() => setContractPickerOpen(false)}
    />
    </>
  );
}

function DetailGrid({ rows }: { rows: [string, React.ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[88px_1fr] gap-x-3 gap-y-1.5 text-[13px]">
      {rows.map(([k, v], i) => (
        <div key={i} className="contents">
          <dt className="text-[#A89B80] dark:text-zinc-500">{k}</dt>
          <dd className="text-[#2A251D] dark:text-zinc-100 font-medium">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function PassReservationChip({ status }: { status: string }) {
  const map: Record<string, { label: string; cls: string }> = {
    booked: { label: "예약완료", cls: "bg-[#F5E4C8] text-[#B47B2A]" },
    attended: { label: "출석완료", cls: "bg-[#EFE7D5] text-[#6B7B3A]" },
    cancelled: { label: "예약취소", cls: "bg-[#F5F0E5] text-[#A89B80]" },
    noshow: { label: "노쇼", cls: "bg-red-50 text-red-700" },
  };
  const v = map[status] ?? { label: status, cls: "bg-[#F5F0E5] text-[#A89B80]" };
  return (
    <span className={`px-1.5 py-0.5 rounded text-[11px] font-semibold ${v.cls}`}>
      {v.label}
    </span>
  );
}

function formatDateRange(startIso: string, endIso: string) {
  try {
    const s = new Date(startIso);
    const e = new Date(endIso);
    const sk = new Date(s.getTime() + 9 * 3600 * 1000);
    const ek = new Date(e.getTime() + 9 * 3600 * 1000);
    const date = `${sk.getUTCFullYear()}-${String(sk.getUTCMonth() + 1).padStart(2, "0")}-${String(sk.getUTCDate()).padStart(2, "0")}`;
    const st = `${String(sk.getUTCHours()).padStart(2, "0")}:${String(sk.getUTCMinutes()).padStart(2, "0")}`;
    const et = `${String(ek.getUTCHours()).padStart(2, "0")}:${String(ek.getUTCMinutes()).padStart(2, "0")}`;
    return `${date} ${st}~${et}`;
  } catch {
    return startIso;
  }
}

/* ─── 신체 측정 (인바디) 섹션 ────────────────────────────── */

interface Measurement {
  id: number;
  measured_at: string;
  weight_kg: number | null;
  muscle_kg: number | null;
  body_fat_kg: number | null;
  body_fat_pct: number | null;
  bmi: number | null;
  height_cm: number | null;
  memo: string | null;
}

function BodyMeasurementSection({
  memberId,
  onOpen,
  reloadKey = 0,
}: {
  memberId: number;
  onOpen: () => void;
  reloadKey?: number;
}) {
  const { getIdToken } = useAuth();
  const [list, setList] = useState<Measurement[]>([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const token = await getIdToken();
      if (!token) return;
      const res = await fetch(`/api/crm/members/${memberId}/measurements`, {
        headers: { authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      if (res.ok) {
        const data = await res.json();
        setList(data.measurements ?? []);
      }
    } finally {
      setLoading(false);
    }
  }, [getIdToken, memberId]);

  // 최초 로드 + 저장(reloadKey 변경) 시에만 갱신. (5초 폴링 제거 — 계속 새로고침되던 원인)
  useEffect(() => {
    load();
  }, [load, reloadKey]);

  // 잘못 넣은 측정 기록 삭제 (서버: DELETE /measurements/[mid], members.records 권한)
  const [deletingId, setDeletingId] = useState<number | null>(null);
  const remove = async (m: Measurement) => {
    if (deletingId != null) return;
    if (!window.confirm(`${m.measured_at} 측정 기록을 삭제할까요?\n되돌릴 수 없습니다.`)) return;
    setDeletingId(m.id);
    try {
      const token = await getIdToken();
      const res = await fetch(`/api/crm/members/${memberId}/measurements/${m.id}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${token}` },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || "삭제 실패");
      await load();
    } catch (e) {
      alert(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setDeletingId(null);
    }
  };

  // 최신 → 오래된 순. 차트는 오래된 → 최신 순.
  const chronological = [...list].reverse();
  const latest = list[0];

  const weightPoints = chronological
    .filter((m) => m.weight_kg !== null)
    .map((m) => ({ label: m.measured_at.slice(5), value: Number(m.weight_kg) }));
  const fatPctPoints = chronological
    .filter((m) => m.body_fat_pct !== null)
    .map((m) => ({ label: m.measured_at.slice(5), value: Number(m.body_fat_pct) }));
  const musclePoints = chronological
    .filter((m) => m.muscle_kg !== null)
    .map((m) => ({ label: m.measured_at.slice(5), value: Number(m.muscle_kg) }));

  return (
    <section className="mt-6">
      <div className="flex items-center justify-between mb-3">
        <h2 className="text-[14.5px] font-semibold text-[#2A251D] dark:text-zinc-100">
          신체 측정 (인바디) {list.length > 0 && <span className="ml-1 text-[12px] text-[#A89B80] font-normal">{list.length}건</span>}
        </h2>
        <button
          onClick={onOpen}
          className="px-3 py-1.5 rounded-lg bg-[#6B7B3A] text-white text-[12.5px] font-semibold hover:bg-[#5a6932]"
        >
          + 측정 기록
        </button>
      </div>

      {loading && list.length === 0 ? (
        <div className="text-[13px] text-[#8C8270]">불러오는 중…</div>
      ) : list.length === 0 ? (
        <div className="px-4 py-8 text-center text-[12.5px] text-[#8C8270] border border-dashed border-[#E8E0D0] dark:border-zinc-700 rounded-xl">
          신체 측정 기록이 없어요. &quot;+ 측정 기록&quot;으로 추가해 주세요.
        </div>
      ) : (
        <>
          {/* 최신 KPI */}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-2 mb-4">
            {latest.weight_kg !== null && (
              <BodyKpi label="체중" value={`${latest.weight_kg} kg`} />
            )}
            {latest.muscle_kg !== null && (
              <BodyKpi label="골격근량" value={`${latest.muscle_kg} kg`} />
            )}
            {latest.body_fat_kg !== null && (
              <BodyKpi label="체지방량" value={`${latest.body_fat_kg} kg`} />
            )}
            {latest.body_fat_pct !== null && (
              <BodyKpi label="체지방률" value={`${latest.body_fat_pct} %`} />
            )}
          </div>

          {/* 차트 */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3 mb-3">
            {weightPoints.length > 1 && (
              <div className="px-4 py-3 rounded-2xl border border-[#E8E0D0] dark:border-zinc-800 bg-[#FEFCF7] dark:bg-zinc-900">
                <h3 className="text-[12.5px] font-semibold text-[#3A342A] dark:text-zinc-200 mb-1.5">체중 추이</h3>
                <CrmLineChart points={weightPoints} unit="kg" height={140} />
              </div>
            )}
            {fatPctPoints.length > 1 && (
              <div className="px-4 py-3 rounded-2xl border border-[#E8E0D0] dark:border-zinc-800 bg-[#FEFCF7] dark:bg-zinc-900">
                <h3 className="text-[12.5px] font-semibold text-[#3A342A] dark:text-zinc-200 mb-1.5">체지방률 추이</h3>
                <CrmLineChart points={fatPctPoints} unit="%" color="#B47B2A" height={140} />
              </div>
            )}
            {musclePoints.length > 1 && (
              <div className="px-4 py-3 rounded-2xl border border-[#E8E0D0] dark:border-zinc-800 bg-[#FEFCF7] dark:bg-zinc-900">
                <h3 className="text-[12.5px] font-semibold text-[#3A342A] dark:text-zinc-200 mb-1.5">골격근량 추이</h3>
                <CrmLineChart points={musclePoints} unit="kg" color="#6B7B3A" height={140} />
              </div>
            )}
          </div>

          {/* 측정 기록 테이블 */}
          <div className="overflow-x-auto rounded-2xl border border-[#E8E0D0] dark:border-zinc-800">
            <table className="w-full text-[13px]">
              <thead className="bg-[#FBF7EB] dark:bg-zinc-900/80 text-[#6B5D47] dark:text-zinc-400">
                <tr>
                  <Th>측정일</Th>
                  <Th>체중(kg)</Th>
                  <Th>골격근(kg)</Th>
                  <Th>체지방(kg)</Th>
                  <Th>체지방률(%)</Th>
                  <Th>BMI</Th>
                  <Th>메모</Th>
                  <Th>{""}</Th>
                </tr>
              </thead>
              <tbody>
                {list.map((m) => (
                  <tr key={m.id} className="border-t border-[#E8E0D0]/70 dark:border-zinc-800 bg-[#FEFCF7] dark:bg-zinc-900">
                    <Td className="font-medium">{m.measured_at}</Td>
                    <Td>{m.weight_kg ?? "—"}</Td>
                    <Td>{m.muscle_kg ?? "—"}</Td>
                    <Td>{m.body_fat_kg ?? "—"}</Td>
                    <Td>{m.body_fat_pct ?? "—"}</Td>
                    <Td>{m.bmi ?? "—"}</Td>
                    <Td className="text-[#8C8270] max-w-[200px] truncate" title={m.memo || ""}>
                      <span className="block truncate" title={m.memo || ""}>{m.memo || "—"}</span>
                    </Td>
                    <Td className="text-right">
                      <button
                        onClick={() => remove(m)}
                        disabled={deletingId != null}
                        className="px-2 py-0.5 rounded-md border border-red-200 dark:border-red-900/60 text-[11.5px] font-semibold text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 disabled:opacity-50"
                      >
                        {deletingId === m.id ? "삭제 중…" : "삭제"}
                      </button>
                    </Td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}

function BodyKpi({ label, value }: { label: string; value: string }) {
  return (
    <div className="px-3 py-2 rounded-xl border border-[#E8E0D0] dark:border-zinc-800 bg-[#FEFCF7] dark:bg-zinc-900">
      <div className="text-[11.5px] text-[#A89B80] dark:text-zinc-500">{label}</div>
      <div className="mt-0.5 text-[16px] font-bold text-[#2A251D] dark:text-zinc-100">{value}</div>
    </div>
  );
}

function Th({ children }: { children: React.ReactNode }) {
  return <th className="text-left font-medium px-3 py-2.5 whitespace-nowrap">{children}</th>;
}
function Td({ children, className, title }: { children: React.ReactNode; className?: string; title?: string }) {
  return <td className={`px-3 py-2 whitespace-nowrap ${className || ""}`} title={title}>{children}</td>;
}

function BodyMeasurementModal({
  memberId,
  open,
  onClose,
  onDone,
}: {
  memberId: number;
  open: boolean;
  onClose: () => void;
  onDone: () => void;
}) {
  const { getIdToken } = useAuth();
  // 측정일 기본값 = 한국 오늘 (UTC 로 잡으면 0~9시에 어제 날짜가 들어간다)
  const [measuredAt, setMeasuredAt] = useState(() => new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10));
  const [weight, setWeight] = useState("");
  const [muscle, setMuscle] = useState("");
  const [fatKg, setFatKg] = useState("");
  const [fatPct, setFatPct] = useState("");
  const [bmi, setBmi] = useState("");
  const [height, setHeight] = useState("");
  const [visceral, setVisceral] = useState("");
  const [basal, setBasal] = useState("");
  const [memo, setMemo] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) {
      setMeasuredAt(new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10));
      setWeight("");
      setMuscle("");
      setFatKg("");
      setFatPct("");
      setBmi("");
      setHeight("");
      setVisceral("");
      setBasal("");
      setMemo("");
      setError("");
    }
  }, [open]);

  const submit = async () => {
    setError("");
    if (!measuredAt) return setError("측정일을 입력해 주세요");
    setSubmitting(true);
    try {
      const token = await getIdToken();
      const res = await fetch(`/api/crm/members/${memberId}/measurements`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          measured_at: measuredAt,
          weight_kg: weight ? Number(weight) : undefined,
          muscle_kg: muscle ? Number(muscle) : undefined,
          body_fat_kg: fatKg ? Number(fatKg) : undefined,
          body_fat_pct: fatPct ? Number(fatPct) : undefined,
          bmi: bmi ? Number(bmi) : undefined,
          height_cm: height ? Number(height) : undefined,
          visceral_fat: visceral ? Number(visceral) : undefined,
          basal_metabolism: basal ? Number(basal) : undefined,
          memo: memo || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "저장 실패");
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <CrmModal open={open} onClose={onClose} title="신체 측정 기록" size="lg">
      <div className="space-y-3">
        <CrmField label="측정일" required>
          <input
            type="date"
            className={crmInputClass}
            value={measuredAt}
            onChange={(e) => setMeasuredAt(e.target.value)}
          />
        </CrmField>
        <div className="grid grid-cols-2 md:grid-cols-3 gap-2">
          <CrmField label="체중 (kg)">
            <input className={crmInputClass} inputMode="decimal" value={weight} onChange={(e) => setWeight(e.target.value)} />
          </CrmField>
          <CrmField label="골격근량 (kg)">
            <input className={crmInputClass} inputMode="decimal" value={muscle} onChange={(e) => setMuscle(e.target.value)} />
          </CrmField>
          <CrmField label="체지방량 (kg)">
            <input className={crmInputClass} inputMode="decimal" value={fatKg} onChange={(e) => setFatKg(e.target.value)} />
          </CrmField>
          <CrmField label="체지방률 (%)">
            <input className={crmInputClass} inputMode="decimal" value={fatPct} onChange={(e) => setFatPct(e.target.value)} />
          </CrmField>
          <CrmField label="BMI">
            <input className={crmInputClass} inputMode="decimal" value={bmi} onChange={(e) => setBmi(e.target.value)} />
          </CrmField>
          <CrmField label="키 (cm)">
            <input className={crmInputClass} inputMode="decimal" value={height} onChange={(e) => setHeight(e.target.value)} />
          </CrmField>
          <CrmField label="내장지방 레벨">
            <input className={crmInputClass} inputMode="decimal" value={visceral} onChange={(e) => setVisceral(e.target.value)} />
          </CrmField>
          <CrmField label="기초대사량 (kcal)">
            <input className={crmInputClass} inputMode="decimal" value={basal} onChange={(e) => setBasal(e.target.value)} />
          </CrmField>
        </div>
        <CrmField label="메모">
          <textarea className={`${crmInputClass} min-h-[60px]`} value={memo} onChange={(e) => setMemo(e.target.value)} />
        </CrmField>

        {error && (
          <div className="px-3 py-2 rounded-lg bg-red-50 text-[13px] text-red-700">{error}</div>
        )}

        <button
          onClick={submit}
          disabled={submitting}
          className="w-full px-4 py-3 rounded-lg bg-[#6B7B3A] disabled:opacity-60 text-white text-[14.5px] font-semibold hover:bg-[#5a6932] mt-2"
        >
          {submitting ? "저장 중…" : "저장"}
        </button>
      </div>
    </CrmModal>
  );
}

interface SignedContractRow {
  id: number;
  title: string;
  signed_at: string;
  status: string;
  signing_token: string | null;
  requested_at: string | null;
}

/** '+ 전자 계약서 작성' — 센터가 등록한 양식 중에서 고른 뒤 sign/new(현장 작성)로 이동. */
function WriteContractPickerModal({
  open,
  memberId,
  onClose,
}: {
  open: boolean;
  memberId: number;
  onClose: () => void;
}) {
  const { getIdToken } = useAuth();
  const [templates, setTemplates] = useState<{ id: number; title: string; category: string }[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    setError("");
    (async () => {
      setLoading(true);
      try {
        const token = await getIdToken();
        const res = await fetch("/api/crm/contracts?sort=name_asc", {
          headers: { authorization: `Bearer ${token}` },
          cache: "no-store",
        });
        const data = await res.json();
        // 회원 계약 흐름에는 직원(근로) 계약서 양식 제외
        const list = ((data.contracts ?? []) as { id: number; title: string; category: string }[]).filter(
          (t) => t.category !== "employment"
        );
        setTemplates(list);
      } catch {
        setError("계약서 양식을 불러오지 못했어요.");
      } finally {
        setLoading(false);
      }
    })();
  }, [open, getIdToken]);

  const pick = (tplId: number) => {
    if (typeof window !== "undefined") {
      window.location.href = `/crm/contracts/sign/new?member_id=${memberId}&template_id=${tplId}`;
    }
  };

  return (
    <CrmModal open={open} onClose={onClose} title="전자 계약서 작성">
      <div className="space-y-3">
        <p className="text-[12.5px] text-[#6B5D47] dark:text-zinc-400">
          어떤 계약서로 작성할지 선택하세요. 이 센터에 등록된 양식만 사용할 수 있어요.
        </p>
        {loading ? (
          <div className="py-8 text-center text-[13px] text-[#8C8270]">불러오는 중…</div>
        ) : templates.length === 0 ? (
          <div className="px-4 py-6 text-center text-[13px] text-[#8C8270] border border-dashed border-[#E8E0D0] dark:border-zinc-700 rounded-xl">
            등록된 계약서 양식이 없어요.{" "}
            <a
              href="/crm/settings?tab=contracts"
              className="text-[#6B7B3A] dark:text-[#A8B87A] font-semibold hover:underline"
            >
              설정 → 계약서 관리에서 먼저 양식을 등록해 주세요.
            </a>
          </div>
        ) : (
          <ul className="space-y-2 max-h-[52vh] overflow-y-auto">
            {templates.map((t) => (
              <li key={t.id}>
                <button
                  type="button"
                  onClick={() => pick(t.id)}
                  className="w-full text-left px-3.5 py-2.5 rounded-xl border border-[#E8E0D0] dark:border-zinc-700 hover:bg-[#F5F0E5] dark:hover:bg-zinc-800/60 transition-colors"
                >
                  <span className="text-[13.5px] font-semibold text-[#2A251D] dark:text-zinc-100">{t.title}</span>
                  {t.category && <span className="ml-2 text-[11px] text-[#A89B80]">{t.category}</span>}
                </button>
              </li>
            ))}
          </ul>
        )}
        {error && (
          <div className="px-3 py-2 rounded-lg bg-red-50 dark:bg-red-950/40 text-[12.5px] text-red-700 dark:text-red-300">{error}</div>
        )}
      </div>
    </CrmModal>
  );
}

function SignedContractsSection({ memberId }: { memberId: number }) {
  const { getIdToken } = useAuth();
  const [list, setList] = useState<SignedContractRow[]>([]);
  const [denied, setDenied] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [requestOpen, setRequestOpen] = useState(false);
  const [writeOpen, setWriteOpen] = useState(false);
  const [managePending, setManagePending] = useState<SignedContractRow | null>(null);

  const reload = async () => {
    try {
      const token = await getIdToken();
      if (!token) return;
      const res = await fetch(`/api/crm/contracts/sign?member_id=${memberId}`, {
        headers: { authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      const data = await res.json().catch(() => null);
      if (res.ok) {
        setList(data?.contracts ?? []);
        setDenied(null);
      } else {
        // 🚨 권한 없음을 '계약서 없음' 으로 보여주면 실제로 있는 계약서를 없다고 판단한다
        setList([]);
        setDenied(data?.error || "계약서를 볼 권한이 없어요");
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [memberId]);

  return (
    <section className="mb-8">
      <div className="flex items-center justify-between mb-3 gap-2 flex-wrap">
        <h2 className="text-[15px] md:text-[16px] font-bold text-[#2A251D] dark:text-zinc-100">
          체결 계약서 ({list.length})
        </h2>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setRequestOpen(true)}
            className="px-3 py-1.5 rounded-lg border border-[#6B7B3A] text-[12.5px] font-semibold text-[#6B7B3A] dark:text-[#A8B87A] hover:bg-[#6B7B3A]/5"
          >
            요청 링크 생성
          </button>
          <button
            type="button"
            onClick={() => setWriteOpen(true)}
            className="px-3 py-1.5 rounded-lg border border-[#B47B2A] text-[12.5px] font-semibold text-[#B47B2A] dark:border-amber-300 dark:text-amber-300 hover:bg-amber-50/60"
          >
            + 전자 계약서 작성
          </button>
        </div>
      </div>

      <WriteContractPickerModal
        open={writeOpen}
        memberId={memberId}
        onClose={() => setWriteOpen(false)}
      />

      <RequestLinkModal
        open={requestOpen}
        memberId={memberId}
        onClose={() => setRequestOpen(false)}
        onCreated={async (createdId) => {
          setRequestOpen(false);
          // 리스트 리로드 후 방금 만든 요청의 row 를 찾아 요청 관리 모달을 바로 오픈
          try {
            const token = await getIdToken();
            if (!token) return;
            const res = await fetch(`/api/crm/contracts/sign?member_id=${memberId}`, {
              headers: { authorization: `Bearer ${token}` },
              cache: "no-store",
            });
            const data = await res.json();
            const next: SignedContractRow[] = data.contracts ?? [];
            setList(next);
            const created = next.find((c) => c.id === createdId);
            if (created) setManagePending(created);
          } finally {
            setLoading(false);
          }
        }}
      />
      {loading ? (
        <div className="text-[13px] text-[#8C8270]">불러오는 중…</div>
      ) : denied ? (
        <CrmDeniedNotice message={denied} what="계약서" />
      ) : list.length === 0 ? (
        <div className="px-4 py-8 text-center text-[13px] text-[#8C8270] border border-dashed border-[#E8E0D0] dark:border-zinc-700 rounded-xl">
          이 회원의 체결된 계약서가 없어요.
        </div>
      ) : (
        <ul className="grid grid-cols-1 md:grid-cols-2 gap-2">
          {list.map((c) => {
            const isPending = c.status === "pending_signature";
            const badgeAndSub = isPending ? (
              <>
                <span className="shrink-0 px-1.5 py-0.5 rounded text-[10.5px] font-semibold bg-[#F5E4C8]/70 text-[#B47B2A] dark:bg-amber-950/40 dark:text-amber-300">
                  요청됨
                </span>
              </>
            ) : c.status === "voided" ? (
              <span className="shrink-0 px-1.5 py-0.5 rounded text-[10.5px] font-semibold bg-red-50 text-red-700">
                무효
              </span>
            ) : null;
            const inner = (
              <>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[13.5px] font-semibold text-[#2A251D] dark:text-zinc-100 truncate">
                    {c.title}
                  </span>
                  {badgeAndSub}
                </div>
                <div className="mt-1 text-[11.5px] text-[#A89B80]">
                  {isPending
                    ? "회원 서명 대기 중 · 클릭해 링크 다시 보기 / 취소"
                    : `서명일: ${new Date(c.signed_at).toISOString().slice(0, 10)}`}
                </div>
              </>
            );
            const cls =
              "block px-4 py-3 rounded-xl border border-[#E8E0D0] dark:border-zinc-800 bg-[#FEFCF7] dark:bg-zinc-900 hover:border-[#6B7B3A]/50 transition-colors w-full text-left";
            return (
              <li key={c.id}>
                {isPending ? (
                  <button
                    type="button"
                    onClick={() => setManagePending(c)}
                    className={cls}
                  >
                    {inner}
                  </button>
                ) : (
                  <Link href={`/crm/contracts/signed/${c.id}`} className={cls}>
                    {inner}
                  </Link>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <ManagePendingModal
        pending={managePending}
        onClose={() => setManagePending(null)}
        onCancelled={() => {
          setManagePending(null);
          reload();
        }}
      />
    </section>
  );
}

function ManagePendingModal({
  pending,
  onClose,
  onCancelled,
}: {
  pending: SignedContractRow | null;
  onClose: () => void;
  onCancelled: () => void;
}) {
  const { getIdToken } = useAuth();
  const [copied, setCopied] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!pending) {
      setCopied(false);
      setError("");
    }
  }, [pending]);

  if (!pending) return null;

  const link = pending.signing_token
    ? `${window.location.origin}/contract/sign/${pending.signing_token}`
    : null;

  const copy = async () => {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // ignore
    }
  };

  const cancel = async () => {
    if (!window.confirm("이 요청을 취소할까요? 링크는 즉시 무효화됩니다.")) return;
    setCancelling(true);
    setError("");
    try {
      const token = await getIdToken();
      const res = await fetch(`/api/crm/contracts/sign/${pending.id}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${token}` },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "취소 실패");
      onCancelled();
    } catch (e) {
      setError(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setCancelling(false);
    }
  };

  return (
    <CrmModal open={true} onClose={onClose} title="요청 관리">
      <div className="space-y-3">
        <div>
          <div className="text-[12px] text-[#A89B80] mb-1">계약서</div>
          <div className="text-[14px] font-semibold text-[#2A251D] dark:text-zinc-100">
            {pending.title}
          </div>
          {pending.requested_at && (
            <div className="mt-0.5 text-[11.5px] text-[#8C8270]">
              요청일: {new Date(pending.requested_at).toISOString().slice(0, 10)}
            </div>
          )}
        </div>

        {link ? (
          <>
            <p className="text-[12.5px] text-[#6B5D47] dark:text-zinc-400">
              아래 링크를 회원에게 다시 전달하거나 요청을 취소할 수 있어요.
            </p>
            <div className="px-3 py-2.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 bg-[#FBF7EB] dark:bg-zinc-900 break-all text-[12.5px] text-[#3A342A] dark:text-zinc-200 font-mono">
              {link}
            </div>
          </>
        ) : (
          <div className="px-3 py-2.5 rounded-lg border border-dashed border-[#E8E0D0] dark:border-zinc-700 bg-[#FBF7EB]/40 text-[12.5px] text-[#8C8270]">
            링크 정보가 없어요. 취소하고 다시 요청해 주세요.
          </div>
        )}

        {error && (
          <div className="px-3 py-2 rounded-lg bg-red-50 dark:bg-red-950/40 text-[13px] text-red-700 dark:text-red-300">
            {error}
          </div>
        )}

        <div className="flex flex-wrap gap-2 pt-1">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 text-[13.5px] font-semibold text-[#3A342A] dark:text-zinc-300 hover:bg-[#F5F0E5]"
          >
            닫기
          </button>
          {link && (
            <button
              type="button"
              onClick={copy}
              className="flex-1 min-w-[120px] px-4 py-2.5 rounded-lg bg-[#6B7B3A] text-white text-[13.5px] font-semibold hover:bg-[#5a6932]"
            >
              {copied ? "복사됨!" : "링크 복사"}
            </button>
          )}
          <button
            type="button"
            onClick={cancel}
            disabled={cancelling}
            className="flex-1 min-w-[100px] px-4 py-2.5 rounded-lg border border-red-200 text-red-700 text-[13.5px] font-semibold hover:bg-red-50 disabled:opacity-60"
          >
            {cancelling ? "취소 중…" : "요청 취소"}
          </button>
        </div>
      </div>
    </CrmModal>
  );
}

function RequestLinkModal({
  open,
  memberId,
  onClose,
  onCreated,
}: {
  open: boolean;
  memberId: number;
  onClose: () => void;
  onCreated: (createdId: number) => void;
}) {
  const { getIdToken } = useAuth();
  const [templates, setTemplates] = useState<
    { id: number; title: string; category: string }[]
  >([]);
  const [templateId, setTemplateId] = useState<number | "">("");
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [link, setLink] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");

  // 계약자(직원) 서명 — 링크 생성 전 우선 서명
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drawingRef = useRef(false);
  const [signatureEmpty, setSignatureEmpty] = useState(true);

  useEffect(() => {
    if (!open) {
      setTemplateId("");
      setLink(null);
      setCopied(false);
      setError("");
      setSignatureEmpty(true);
      return;
    }
    (async () => {
      setLoading(true);
      try {
        const token = await getIdToken();
        if (!token) return;
        const res = await fetch("/api/crm/contracts?sort=name_asc", {
          headers: { authorization: `Bearer ${token}` },
          cache: "no-store",
        });
        if (res.ok) {
          const data = await res.json();
          // 회원 계약 흐름에는 직원(근로) 계약서 양식 제외
          setTemplates(
            (data.contracts ?? []).filter(
              (t: { category: string }) => t.category !== "employment"
            )
          );
        }
      } finally {
        setLoading(false);
      }
    })();
  }, [open, getIdToken]);

  // 양식 선택 시 서명 캔버스 초기화
  useEffect(() => {
    if (!open || link || !templateId) return;
    setSignatureEmpty(true);
    const c = canvasRef.current;
    if (!c) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = c.clientWidth * dpr;
    c.height = c.clientHeight * dpr;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.scale(dpr, dpr);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.lineWidth = 2;
    ctx.strokeStyle = "#2A251D";
  }, [open, link, templateId]);

  const sigPos = (e: React.MouseEvent | React.TouchEvent) => {
    const c = canvasRef.current;
    if (!c) return { x: 0, y: 0 };
    const r = c.getBoundingClientRect();
    if ("touches" in e) {
      const t = e.touches[0];
      return { x: t.clientX - r.left, y: t.clientY - r.top };
    }
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const sigStart = (e: React.MouseEvent | React.TouchEvent) => {
    e.preventDefault();
    const ctx = canvasRef.current?.getContext("2d");
    if (!ctx) return;
    drawingRef.current = true;
    const { x, y } = sigPos(e);
    ctx.beginPath();
    ctx.moveTo(x, y);
  };
  const sigDraw = (e: React.MouseEvent | React.TouchEvent) => {
    if (!drawingRef.current) return;
    e.preventDefault();
    const ctx = canvasRef.current?.getContext("2d");
    if (!ctx) return;
    const { x, y } = sigPos(e);
    ctx.lineTo(x, y);
    ctx.stroke();
    setSignatureEmpty(false);
  };
  const sigEnd = () => {
    drawingRef.current = false;
  };
  const clearSig = () => {
    const c = canvasRef.current;
    const ctx = c?.getContext("2d");
    if (!c || !ctx) return;
    ctx.clearRect(0, 0, c.width, c.height);
    setSignatureEmpty(true);
  };

  const generate = async (force = false) => {
    setError("");
    if (!templateId) {
      return setError("계약서 양식을 선택해 주세요");
    }
    if (signatureEmpty) {
      return setError("계약자(직원) 서명을 먼저 완료해 주세요.");
    }
    const trainerSig = canvasRef.current?.toDataURL("image/png") ?? "";
    setCreating(true);
    try {
      const token = await getIdToken();
      const res = await fetch("/api/crm/contracts/sign/request", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          member_id: memberId,
          template_id: templateId,
          trainer_signature_data_url: trainerSig,
          force,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "요청 생성 실패");
      // 같은 계약서로 이미 요청한 pending 이 있으면 중복 생성 대신 물어본다.
      if (data.duplicate && data.existing) {
        setCreating(false);
        const reuse = window.confirm(
          "이미 이 계약서로 작성을 요청한 내역이 있어요.\n\n[확인] 기존 요청 링크를 다시 사용\n[취소] 새 계약서로 다시 요청(기존 요청은 대체)"
        );
        if (reuse) {
          if (data.existing.url) setLink(data.existing.url);
          onCreated(data.existing.id as number);
        } else {
          await generate(true);
        }
        return;
      }
      setLink(data.url);
      // 생성 성공 시 부모가 요청 관리 모달을 바로 열도록 id 전달
      onCreated(data.id as number);
    } catch (e) {
      setError(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setCreating(false);
    }
  };

  const copy = async () => {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // 클립보드 실패 시 사용자가 직접 선택 복사
    }
  };

  return (
    <CrmModal open={open} onClose={onClose} title="전자 계약서 요청 링크 생성">
      <div className="space-y-3">
        {link ? (
          <>
            <p className="text-[13px] text-[#3A342A] dark:text-zinc-300">
              아래 링크를 회원에게 전달해 주세요. 회원이 링크로 접속해 서명하면 자동으로 체결됩니다.
            </p>
            <div className="px-3 py-2.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 bg-[#FBF7EB] dark:bg-zinc-900 break-all text-[12.5px] text-[#3A342A] dark:text-zinc-200 font-mono">
              {link}
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={copy}
                className="flex-1 px-4 py-2.5 rounded-lg bg-[#6B7B3A] text-white text-[13.5px] font-semibold hover:bg-[#5a6932]"
              >
                {copied ? "복사됨!" : "링크 복사"}
              </button>
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 text-[13.5px] font-semibold text-[#3A342A] dark:text-zinc-300 hover:bg-[#F5F0E5]"
              >
                닫기
              </button>
            </div>
            <p className="text-[11.5px] text-[#A89B80]">
              추후 회원 전용 앱이 출시되면 이 링크는 앱 푸시/인앱 메시지로 자동 전송됩니다.
            </p>
          </>
        ) : (
          <>
            <p className="text-[12.5px] text-[#6B5D47] dark:text-zinc-400">
              회원이 서명 화면에서 계약서 내용을 반드시 볼 수 있어야 하므로 양식은 필수입니다.
            </p>

            <CrmField label="계약서 양식" required>
              {loading ? (
                <div className="text-[12.5px] text-[#8C8270]">불러오는 중…</div>
              ) : templates.length === 0 ? (
                <div className="px-3 py-2.5 rounded-lg border border-dashed border-[#E8E0D0] dark:border-zinc-700 bg-[#FBF7EB]/40 dark:bg-zinc-900/40 text-[12.5px] text-[#8C8270]">
                  등록된 양식이 없어요.{" "}
                  <Link href="/crm/settings?tab=contracts" className="text-[#6B7B3A] hover:underline font-medium">
                    양식 만들러 가기 →
                  </Link>
                </div>
              ) : (
                <select
                  className={crmInputClass}
                  value={templateId}
                  onChange={(e) =>
                    setTemplateId(e.target.value ? Number(e.target.value) : "")
                  }
                >
                  <option value="">— 양식을 선택해 주세요 —</option>
                  {templates.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.title}
                    </option>
                  ))}
                </select>
              )}
            </CrmField>

            {templateId !== "" && (
              <CrmField label="계약자(직원) 서명" required>
                <div className="rounded-lg border border-[#E8E0D0] dark:border-zinc-700 bg-white overflow-hidden">
                  <canvas
                    ref={canvasRef}
                    className="block w-full h-36 touch-none cursor-crosshair"
                    onMouseDown={sigStart}
                    onMouseMove={sigDraw}
                    onMouseUp={sigEnd}
                    onMouseLeave={sigEnd}
                    onTouchStart={sigStart}
                    onTouchMove={sigDraw}
                    onTouchEnd={sigEnd}
                  />
                </div>
                <div className="mt-1.5 flex items-center justify-between">
                  <span className="text-[12px] text-[#A89B80]">
                    {signatureEmpty ? "여기에 직원 서명을 해주세요" : "서명 완료"}
                  </span>
                  <button
                    type="button"
                    onClick={clearSig}
                    className="text-[12px] text-[#6B5D47] dark:text-zinc-400 hover:underline"
                  >
                    서명 지우기
                  </button>
                </div>
              </CrmField>
            )}

            {error && (
              <div className="px-3 py-2 rounded-lg bg-red-50 dark:bg-red-950/40 text-[13px] text-red-700 dark:text-red-300">
                {error}
              </div>
            )}

            <div className="flex gap-2 pt-1">
              <button
                type="button"
                onClick={onClose}
                className="flex-1 px-4 py-2.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 text-[13.5px] font-semibold text-[#3A342A] dark:text-zinc-300 hover:bg-[#F5F0E5]"
              >
                취소
              </button>
              <button
                type="button"
                onClick={() => generate()}
                disabled={creating || !templateId || signatureEmpty}
                className="flex-1 px-4 py-2.5 rounded-lg bg-[#6B7B3A] text-white text-[13.5px] font-semibold hover:bg-[#5a6932] disabled:opacity-60"
              >
                {creating
                  ? "생성 중…"
                  : !templateId
                    ? "양식을 선택하세요"
                    : signatureEmpty
                      ? "직원 서명 후 생성"
                      : "서명 완료 · 요청 링크 생성"}
              </button>
            </div>
          </>
        )}
      </div>
    </CrmModal>
  );
}

function BackLink() {
  const router = useRouter();
  const goBack = () => {
    // 이전 페이지(목록)로 진짜 뒤로가기 → 페이지 번호·스크롤 위치 그대로 복원
    if (typeof window !== "undefined" && window.history.length > 1) router.back();
    else router.push("/crm/members");
  };
  return (
    <button
      type="button"
      onClick={goBack}
      className="inline-flex items-center gap-1 text-[13px] text-[#6B5D47] dark:text-zinc-400 hover:text-[#3A342A]"
    >
      <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" />
      </svg>
      회원 목록
    </button>
  );
}

function PostIssueChoiceModal({
  open,
  onClose,
  onSign,
  onSkip,
}: {
  open: boolean;
  onClose: () => void;
  onSign: () => void;
  onSkip: () => void;
}) {
  return (
    <CrmModal open={open} onClose={onClose} title="결제 완료">
      <p className="text-[13.5px] text-[#3A342A] dark:text-zinc-300 mb-1">
        결제가 완료되었어요. 전자 계약서를 작성할까요?
      </p>
      <p className="text-[12px] text-[#8C8270] dark:text-zinc-500 mb-4">
        지금 작성하지 않아도 추후 회원 상세에서 발급한 수강권을 통해 작성할 수 있어요.
      </p>
      <div className="flex gap-2">
        <button
          type="button"
          onClick={onSkip}
          className="flex-1 px-4 py-2.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 text-[13.5px] font-semibold text-[#3A342A] dark:text-zinc-300 hover:bg-[#F5F0E5] dark:hover:bg-zinc-800"
        >
          계약서 미작성
        </button>
        <button
          type="button"
          onClick={onSign}
          className="flex-1 px-4 py-2.5 rounded-lg bg-[#B47B2A] hover:bg-[#9c6722] text-white text-[13.5px] font-semibold"
        >
          계약서 작성
        </button>
      </div>
    </CrmModal>
  );
}

interface TemplateRow {
  id: number;
  category: string;
  title: string;
}

function TemplatePickerModal({
  open,
  onClose,
  memberId,
  passId,
}: {
  open: boolean;
  onClose: () => void;
  memberId: number;
  passId: number | null;
}) {
  const router = useRouter();
  const { getIdToken } = useAuth();
  const [list, setList] = useState<TemplateRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    setError("");
    (async () => {
      setLoading(true);
      try {
        const token = await getIdToken();
        const res = await fetch("/api/crm/contracts?sort=name_asc", {
          headers: { authorization: `Bearer ${token}` },
          cache: "no-store",
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data?.error || "조회 실패");
        setList(data.contracts ?? []);
      } catch (e) {
        setError(e instanceof Error ? e.message : "네트워크 오류");
      } finally {
        setLoading(false);
      }
    })();
  }, [open, getIdToken]);

  const pick = (templateId: number) => {
    const params = new URLSearchParams();
    params.set("member_id", String(memberId));
    if (passId) params.set("pass_id", String(passId));
    params.set("template_id", String(templateId));
    router.push(`/crm/contracts/sign/new?${params}`);
  };

  return (
    <CrmModal open={open} onClose={onClose} title="계약서 양식 선택">
      <p className="text-[12.5px] text-[#6B5D47] dark:text-zinc-400 mb-3">
        상품에 맞는 계약서 양식을 선택해 주세요.
      </p>

      {error && (
        <div className="mb-3 px-3 py-2 rounded-lg bg-red-50 dark:bg-red-950/40 text-[13px] text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      {loading ? (
        <div className="px-4 py-8 text-center text-[13px] text-[#8C8270]">불러오는 중…</div>
      ) : list.length === 0 ? (
        <div className="px-4 py-8 text-center text-[13px] text-[#8C8270] border border-dashed border-[#E8E0D0] dark:border-zinc-700 rounded-xl space-y-3">
          <div>등록된 계약서 양식이 없어요.</div>
          <Link
            href="/crm/settings?tab=contracts"
            className="inline-block px-3 py-1.5 rounded-md text-[12px] font-medium bg-[#6B7B3A] text-white hover:bg-[#5a6932]"
          >
            계약서 페이지로 이동해 양식 만들기
          </Link>
        </div>
      ) : (
        <ul className="space-y-1.5 max-h-[300px] overflow-y-auto">
          {list.map((t) => (
            <li key={t.id}>
              <button
                onClick={() => pick(t.id)}
                className="w-full text-left px-3.5 py-3 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 bg-[#FEFCF7] dark:bg-zinc-900 hover:border-[#6B7B3A]/50"
              >
                <div className="text-[13.5px] font-semibold text-[#2A251D] dark:text-zinc-100">
                  {t.title}
                </div>
                <div className="mt-0.5 text-[11.5px] text-[#A89B80]">
                  카테고리: {t.category}
                </div>
              </button>
            </li>
          ))}
        </ul>
      )}
    </CrmModal>
  );
}

function PurchaseDoneBanner({ open, onClose }: { open: boolean; onClose: () => void }) {
  useEffect(() => {
    if (!open) return;
    const t = setTimeout(onClose, 4000);
    return () => clearTimeout(t);
  }, [open, onClose]);

  if (!open) return null;
  return (
    <div className="fixed inset-x-0 top-20 z-40 flex justify-center px-4 pointer-events-none">
      <div className="pointer-events-auto px-5 py-3 rounded-2xl bg-[#6B7B3A] text-white shadow-lg text-[13.5px] font-semibold flex items-center gap-3">
        <svg className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth={2.5} viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
        </svg>
        상품 구매가 완료되었습니다.
        <button onClick={onClose} className="ml-2 text-white/70 hover:text-white">
          ✕
        </button>
      </div>
    </div>
  );
}

/** 홀딩 모달에서 '함께 홀딩' 후보로 보여줄 보유 상품 */
interface HoldCandidate {
  kind: "membership" | "pass" | "rental";
  id: number;
  name: string;
  expiresAt: string;
  createdAt: string | null;
  isPaused: boolean;
  /** 화면 표기용 태그 (락커/운동복 등) */
  tag?: string;
}

function HoldModal({
  open,
  passId,
  membershipId,
  rentalId = null,
  companions = [],
  onClose,
  onDone,
}: {
  open: boolean;
  passId: number | null;
  membershipId: number | null;
  rentalId?: number | null;
  /** 같은 회원의 다른 보유 상품 — 체크하면 같은 기간으로 함께 홀딩된다. */
  companions?: HoldCandidate[];
  onClose: () => void;
  onDone: () => void;
}) {
  const { getIdToken } = useAuth();
  const todayStr = new Date().toISOString().slice(0, 10);
  const [startDate, setStartDate] = useState(todayStr);
  const [endDate, setEndDate] = useState(todayStr);
  const [reason, setReason] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  /** 함께 홀딩할 상품 선택 (키: "kind:id") */
  const [picked, setPicked] = useState<Set<string>>(new Set());

  const targetKind: HoldCandidate["kind"] | null = passId
    ? "pass"
    : membershipId
      ? "membership"
      : rentalId
        ? "rental"
        : null;
  const targetId = passId ?? membershipId ?? rentalId ?? null;
  const targetCand = companions.find((c) => c.kind === targetKind && c.id === targetId) ?? null;
  // 묶음(같은 결제 ±3초로 함께 발급) 형제는 서버에서도 자동 포함 → 기본 체크 + 해제 불가
  const isBundleSibling = (c: HoldCandidate) =>
    !!targetCand &&
    !!targetCand.createdAt &&
    !!c.createdAt &&
    Math.abs(Date.parse(c.createdAt) - Date.parse(targetCand.createdAt)) <= 3000;
  const others = companions.filter(
    (c) => !(c.kind === targetKind && c.id === targetId) && !c.isPaused
  );

  useEffect(() => {
    if (!open) {
      setStartDate(todayStr);
      setEndDate(todayStr);
      setReason("");
      setError("");
      setPicked(new Set());
    }
  }, [open, todayStr]);

  // 열릴 때 묶음 형제는 자동 체크 (해제 불가 — 서버도 자동 포함)
  useEffect(() => {
    if (!open) return;
    setPicked(new Set(others.filter(isBundleSibling).map((c) => `${c.kind}:${c.id}`)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, targetKind, targetId, companions.length]);

  const days = (() => {
    if (!startDate || !endDate || endDate < startDate) return 0;
    const a = new Date(`${startDate}T00:00:00Z`).getTime();
    const b = new Date(`${endDate}T00:00:00Z`).getTime();
    return Math.round((b - a) / (24 * 3600 * 1000)) + 1;
  })();

  const submit = async () => {
    setError("");
    if (!passId && !membershipId && !rentalId) return setError("대상이 없습니다");
    if (!startDate || !endDate) return setError("시작일과 종료일을 입력해 주세요");
    if (endDate < startDate) return setError("종료일이 시작일보다 빠를 수 없어요");
    setSubmitting(true);
    try {
      const token = await getIdToken();
      const res = await fetch("/api/crm/pauses", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          pass_id: passId,
          membership_id: membershipId,
          rental_id: rentalId,
          // 체크한 다른 보유 상품도 같은 기간으로 함께 홀딩
          items: [...picked].map((k) => {
            const [kind, id] = k.split(":");
            return { kind, id: Number(id) };
          }),
          start_date: startDate,
          end_date: endDate,
          reason: reason.trim() || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "홀딩 실패");
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <CrmModal open={open} onClose={onClose} title="회원 홀딩">
      <div className="space-y-3">
        <div className="grid grid-cols-2 gap-2">
          <CrmField label="시작일" required>
            <input
              type="date"
              className={crmInputClass}
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
            />
          </CrmField>
          <CrmField label="종료일" required>
            <input
              type="date"
              className={crmInputClass}
              value={endDate}
              min={startDate}
              onChange={(e) => setEndDate(e.target.value)}
            />
          </CrmField>
        </div>
        {days > 0 && (
          <div className="px-3 py-2 rounded-lg bg-[#FBF7EB] dark:bg-zinc-900/60 border border-[#E8E0D0]/70 dark:border-zinc-800 text-[12.5px] text-[#6B5D47] dark:text-zinc-400">
            홀딩 기간 <strong className="text-[#6B7B3A] dark:text-[#A8B87A]">{days}일</strong> ·
            만료일이 자동으로 {days}일 늘어납니다.
          </div>
        )}
        {/* 함께 홀딩할 상품 — 묶음(같은 결제) 형제는 자동 포함(체크 해제 불가) */}
        {others.length > 0 && (
          <div className="rounded-lg border border-[#E8E0D0] dark:border-zinc-800 p-3 space-y-2">
            <div>
              <div className="text-[12.5px] font-semibold text-[#3A342A] dark:text-zinc-200">
                함께 홀딩할 상품
              </div>
              <div className="text-[11px] text-[#8C8270] dark:text-zinc-500">
                체크한 상품도 같은 기간으로 홀딩되고 만료일이 함께 밀려요.
              </div>
            </div>
            <ul className="space-y-1">
              {others.map((c) => {
                const key = `${c.kind}:${c.id}`;
                const bundled = isBundleSibling(c);
                const on = picked.has(key);
                return (
                  <li key={key}>
                    <label
                      className={`flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg border text-[12.5px] ${
                        on
                          ? "border-[#B47B2A]/50 bg-[#B47B2A]/5"
                          : "border-[#E8E0D0]/70 dark:border-zinc-800"
                      } ${bundled ? "cursor-default" : "cursor-pointer"}`}
                    >
                      <span className="min-w-0">
                        <span className="px-1.5 py-0.5 mr-1.5 rounded text-[10.5px] font-semibold bg-[#6B7B3A]/10 text-[#6B7B3A] dark:text-[#A8B87A]">
                          {c.kind === "membership" ? "회원권" : c.kind === "pass" ? "수강권" : c.tag ?? "대여권"}
                        </span>
                        <strong className="text-[#2A251D] dark:text-zinc-100">{c.name}</strong>
                        {bundled && (
                          <span className="ml-1.5 text-[10.5px] font-semibold text-[#B47B2A]">
                            묶음
                          </span>
                        )}
                        <span className="block mt-0.5 text-[11px] text-[#8C8270] dark:text-zinc-500">
                          만료 {c.expiresAt}
                        </span>
                      </span>
                      <input
                        type="checkbox"
                        checked={on}
                        disabled={bundled}
                        onChange={(e) => {
                          const next = new Set(picked);
                          if (e.target.checked) next.add(key);
                          else next.delete(key);
                          setPicked(next);
                        }}
                        className="w-4 h-4 accent-[#B47B2A] shrink-0 disabled:opacity-60"
                      />
                    </label>
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        <CrmField label="홀딩 사유">
          <textarea
            className={`${crmInputClass} min-h-[72px]`}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="예: 부상, 해외 출장, 개인 사정 등"
            maxLength={300}
          />
        </CrmField>

        {error && (
          <div className="px-3 py-2 rounded-lg bg-red-50 dark:bg-red-950/40 text-[13px] text-red-700 dark:text-red-300">
            {error}
          </div>
        )}

        <div className="flex gap-2 pt-1">
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="flex-1 px-4 py-2.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 text-[13.5px] font-semibold text-[#3A342A] dark:text-zinc-300 hover:bg-[#F5F0E5] dark:hover:bg-zinc-800 disabled:opacity-50"
          >
            취소
          </button>
          <button
            type="button"
            onClick={submit}
            disabled={submitting}
            className="flex-1 px-4 py-2.5 rounded-lg bg-[#B47B2A] disabled:opacity-60 text-white text-[13.5px] font-semibold hover:bg-[#9c6722]"
          >
            {submitting ? "처리 중…" : "홀딩 적용"}
          </button>
        </div>
      </div>
    </CrmModal>
  );
}
