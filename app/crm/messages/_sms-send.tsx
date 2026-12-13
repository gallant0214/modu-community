"use client";

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { useAuth } from "@/app/components/auth-provider";
import { CrmModal } from "../_components/crm-modal";
import { parsePhoneList as parseNumbers } from "@/app/lib/phone-list";
import { applySmsOptout, willAppendSmsOptout } from "@/app/lib/sms-optout";
import { LMS_MAX_BYTES, SMS_MAX_BYTES, smsByteLength, smsTypeFor } from "@/app/lib/sms-length";

/** 입력한 문자 내용이 단문(SMS)인지 장문(LMS)인지 — 글자 수에 따라 바로 바뀐다. 서버 발송 유형과 같은 기준 */
export function SmsLengthBadge({ text }: { text: string }) {
  const bytes = smsByteLength(text);
  const type = smsTypeFor(text);
  const over = bytes > LMS_MAX_BYTES;
  const limit = type === "SMS" ? SMS_MAX_BYTES : LMS_MAX_BYTES;
  return (
    <span
      className={`inline-flex items-center rounded-full px-2.5 py-1 text-[12px] font-bold ${
        over
          ? "bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-300"
          : type === "LMS"
            ? "bg-[#B47B2A]/12 text-[#B47B2A] dark:bg-amber-900/30 dark:text-amber-300"
            : "bg-[#6B7B3A]/12 text-[#6B7B3A] dark:bg-[#6B7B3A]/25 dark:text-[#A8B87A]"
      }`}
    >
      {type === "SMS" ? "SMS 단문" : "LMS 장문"} · {bytes.toLocaleString()}/{limit.toLocaleString()}byte
    </span>
  );
}

/** 배지 아래 한 줄 안내 — 지금 내용이 어떤 유형으로 나가는지 */
export function smsLengthHint(text: string): string {
  const bytes = smsByteLength(text);
  if (bytes > LMS_MAX_BYTES) return "문자는 2,000byte(한글 약 1,000자)까지 보낼 수 있어요. 내용을 줄여 주세요.";
  if (smsTypeFor(text) === "SMS")
    return `단문(SMS)으로 보내요. ${SMS_MAX_BYTES - bytes}byte 더 쓰면 장문(LMS)으로 바뀌어요. (한글 45자까지 단문)`;
  return "장문(LMS)으로 보내요. 단문보다 건당 요금이 높아요.";
}

function formatPhone(raw: string): string {
  const d = (raw ?? "").replace(/\D/g, "");
  if (!d) return "";
  if (d.startsWith("02")) {
    if (d.length === 9) return `${d.slice(0, 2)}-${d.slice(2, 5)}-${d.slice(5)}`;
    if (d.length === 10) return `${d.slice(0, 2)}-${d.slice(2, 6)}-${d.slice(6)}`;
  }
  if (d.length === 10) return `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}`;
  if (d.length === 11) return `${d.slice(0, 3)}-${d.slice(3, 7)}-${d.slice(7)}`;
  return d;
}

function onlyDigits(s: string): string {
  return (s ?? "").replace(/\D/g, "");
}

interface Recipient {
  id?: number; // 회원에서 선택한 경우
  name?: string;
  phone: string; // 숫자만
}

const TEST_PHONE_KEY = "crm.sms.testPhone";

/**
 * 문자 캐시 충전 화면 — 솔라피 콘솔 '결제 및 잔액'.
 * (솔라피 안내 문서 /guides/recharge-faq-balance-transfer 가 이 주소를 '결제 및 잔액' 페이지로 연결한다)
 */
const SMS_CHARGE_URL = "https://console.solapi.com/balance";

/** 예약 발송 — 서버와 같은 범위. 최소 리드는 사업자마다 달라 서버(/sms/remain)가 알려준다(솔라피 5분·SENS 10분) */
const SCHEDULE_MAX_DAYS = 90;
const WEEKDAY = ["일", "월", "화", "수", "목", "금", "토"];

/** 한국 날짜 YYYY-MM-DD (오늘 + addDays) */
function kstDate(addDays = 0): string {
  return new Date(Date.now() + 9 * 3600_000 + addDays * 86400_000).toISOString().slice(0, 10);
}
/** 고른 날짜·시각(한국 시간) → 실제 시각 */
function scheduleTime(date: string, hour: string, minute: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const d = new Date(`${date}T${hour.padStart(2, "0")}:${minute.padStart(2, "0")}:00+09:00`);
  return Number.isNaN(d.getTime()) ? null : d;
}
/** 12월 10일(수) 오전 10:00 */
function scheduleLabel(d: Date): string {
  const k = new Date(d.getTime() + 9 * 3600_000);
  const h = k.getUTCHours();
  const m = String(k.getUTCMinutes()).padStart(2, "0");
  const ampm = h < 12 ? "오전" : "오후";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${k.getUTCMonth() + 1}월 ${k.getUTCDate()}일(${WEEKDAY[k.getUTCDay()]}) ${ampm} ${h12}:${m}`;
}

const SEGMENTS: { key: string; label: string }[] = [
  { key: "active", label: "활성 회원 전체" },
  { key: "expiring", label: "만료 임박" },
  { key: "expired", label: "만료 회원" },
  { key: "locker_expired", label: "락커 만료 회원" },
];

function StepBadge({ children }: { children: ReactNode }) {
  return (
    <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-[#2F3A2B] px-1.5 text-[11px] font-bold text-white dark:bg-[#A8B87A] dark:text-zinc-950">
      {children}
    </span>
  );
}

function Panel({
  title,
  step,
  action,
  children,
}: {
  title: string;
  step?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="rounded-xl border border-[#E8E0D0] bg-[#FEFCF7] p-4 dark:border-zinc-800 dark:bg-zinc-900">
      <div className="mb-3 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          {step && <StepBadge>{step}</StepBadge>}
          <h2 className="text-[14px] font-bold text-[#2A251D] dark:text-zinc-100">{title}</h2>
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

/**
 * 문자 1건 단가 — /api/crm/sms/remain 을 enabled 가 처음 true 가 될 때 한 번 부른다.
 * 쿠폰 발송·회원 상세·메세지 전송 화면이 같이 쓴다. 못 불러오면 pricing=null(금액 칸 '—').
 */
export function useSmsPricing(enabled: boolean): {
  pricing: { sms: number; lms: number } | null;
  prepaid: boolean;
  /** 센터의 무료수신거부 번호 — 광고 문자에 자동으로 붙는다 */
  optoutNumber: string | null;
  unitFor: (type: "SMS" | "LMS") => number | null;
} {
  const { getIdToken } = useAuth();
  const [pricing, setPricing] = useState<{ sms: number; lms: number } | null>(null);
  const [prepaid, setPrepaid] = useState(false);
  const [optoutNumber, setOptoutNumber] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    if (!enabled || loaded) return;
    let alive = true;
    (async () => {
      try {
        const token = await getIdToken();
        if (!token) return;
        const res = await fetch("/api/crm/sms/remain", {
          headers: { authorization: `Bearer ${token}` },
          cache: "no-store",
        });
        const data = await res.json().catch(() => null);
        if (!alive) return;
        if (data?.pricing) setPricing({ sms: Number(data.pricing.sms), lms: Number(data.pricing.lms) });
        setPrepaid(data?.prepaid === true);
        setOptoutNumber(typeof data?.optout_number === "string" && data.optout_number ? data.optout_number : null);
        setLoaded(true);
      } catch {
        /* 단가를 못 불러오면 금액 칸만 '—' */
      }
    })();
    return () => {
      alive = false;
    };
  }, [enabled, loaded, getIdToken]);
  const unitFor = useCallback(
    (type: "SMS" | "LMS") => (pricing ? (type === "SMS" ? pricing.sms : pricing.lms) : null),
    [pricing]
  );
  return { pricing, prepaid, optoutNumber, unitFor };
}

/**
 * 전송 버튼 바로 위에 두는 '예상 문자 요금' — 문자가 나갈 번호 수 × 유형별 1건 단가.
 * unitPrice 가 없으면(단가 미등록) 인원·유형만 보여준다.
 */
export function SmsCostEstimate({
  count,
  msgType,
  unitPrice,
  prepaid,
  note,
}: {
  /** 문자가 실제로 나갈 번호 수(null = 세는 중) */
  count: number | null;
  msgType: "SMS" | "LMS";
  unitPrice: number | null;
  prepaid: boolean;
  /** 인원 옆에 붙일 설명(예: 연락처 있는 회원만) */
  note?: string;
}) {
  const total = unitPrice != null && count != null ? unitPrice * count : null;
  return (
    <div className="rounded-lg border border-[#E5C07B]/60 bg-[#FBF3DE] px-3 py-2 dark:border-amber-700/50 dark:bg-amber-950/25">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-[12.5px] font-semibold text-[#6B5D47] dark:text-zinc-300">예상 문자 요금</span>
        <span className="text-[16px] font-bold text-[#B4472A] dark:text-amber-300">
          {count == null ? "계산 중…" : total != null ? `${Math.round(total).toLocaleString()}원` : "—"}
        </span>
      </div>
      <div className="mt-0.5 text-right text-[11px] text-[#A89B80]">
        {msgType === "SMS" ? "단문(SMS)" : "장문(LMS)"}
        {unitPrice != null ? ` ${unitPrice.toLocaleString()}원` : ""} × {count ?? "…"}명
        {note ? ` · ${note}` : ""}
        {unitPrice != null ? (prepaid ? " · 캐시 차감" : " · 월 후불") : " · 단가 정보 없음"}
      </div>
    </div>
  );
}

export function SmsSendTab() {
  const { getIdToken } = useAuth();
  const [remain, setRemain] = useState<{ balance: number; point: number } | null>(null);
  // 솔라피 계정의 실제 발송 단가(원/건) — 예상 지출 금액 계산용
  const [pricing, setPricing] = useState<{
    sms: number;
    lms: number;
    mms: number;
    source?: "env" | "api";
  } | null>(null);
  const [sender, setSender] = useState<string>("");
  const [remainMsg, setRemainMsg] = useState<string>("");
  // 문자 사업자 — SENS 는 월 후불이라 잔액·충전 개념이 없다(prepaid=false)
  const [prepaid, setPrepaid] = useState(true);
  const [providerLabel, setProviderLabel] = useState("");
  const [minLeadMin, setMinLeadMin] = useState(5);
  const [numbersRaw, setNumbersRaw] = useState("");
  const [msg, setMsg] = useState("");
  const [title, setTitle] = useState("");
  // 누른 버튼 — 실제 발송 / 테스트 발송(테스트 번호 1곳에만 실제로 보냄)
  const [sending, setSending] = useState<null | "real" | "test">(null);
  // 테스트 문자를 받을 번호 — 수신자(1·2번)와 별개. 다음에도 쓰도록 이 브라우저에 기억
  //  (이 탭은 눌러야 열리므로 서버 렌더에 포함되지 않는다 → 첫 값에서 바로 읽어도 된다)
  const [testPhone, setTestPhone] = useState(() => {
    try {
      return window.localStorage.getItem(TEST_PHONE_KEY) ?? "";
    } catch {
      return "";
    }
  });
  const testNumber = useMemo(() => {
    const list = parseNumbers(testPhone);
    return list.length === 1 ? list[0] : "";
  }, [testPhone]);
  const [result, setResult] = useState<string>("");

  // 즉시 전송 / 예약 전송 — 예약은 한국 시간 날짜 + 시·분(5분 단위)
  const [sendMode, setSendMode] = useState<"now" | "schedule">("now");
  const [schedDate, setSchedDate] = useState(() => kstDate(1));
  const [schedHour, setSchedHour] = useState("10");
  const [schedMinute, setSchedMinute] = useState("00");
  const schedAt = useMemo(
    () => (sendMode === "schedule" ? scheduleTime(schedDate, schedHour, schedMinute) : null),
    [sendMode, schedDate, schedHour, schedMinute]
  );
  // 지금 시각 기준 판정은 버튼을 누를 때 다시 한다 — 여기선 날짜 범위만
  const schedError =
    sendMode !== "schedule"
      ? ""
      : !schedAt
        ? "날짜와 시간을 골라 주세요."
        : schedDate < kstDate(0)
          ? "지난 날짜는 고를 수 없어요."
          : schedDate > kstDate(SCHEDULE_MAX_DAYS)
            ? `예약은 ${SCHEDULE_MAX_DAYS}일 이내로만 할 수 있어요.`
            : "";

  // 회원 선택 수신자
  const [recipients, setRecipients] = useState<Recipient[]>([]);
  const [memberQuery, setMemberQuery] = useState("");
  const [memberResults, setMemberResults] = useState<{ id: number; name: string; phone: string | null }[]>([]);
  const [searching, setSearching] = useState(false);
  const [segBusy, setSegBusy] = useState<string | null>(null);

  // 회원 선택 + 직접 입력을 합쳐 최종 수신번호(숫자만, 중복 제거)
  const directNumbers = useMemo(() => parseNumbers(numbersRaw), [numbersRaw]);
  const allNumbers = useMemo(() => {
    const set = new Set<string>();
    for (const r of recipients) if (r.phone) set.add(r.phone);
    for (const n of directNumbers) set.add(n);
    return Array.from(set);
  }, [recipients, directNumbers]);

  // 센터의 무료수신거부 번호(080-…) — [+ 무료수신거부 번호] 버튼이 붙이는 값. 수정은 직급권한 '무료수신거부 번호 수정'
  const [optoutNumber, setOptoutNumber] = useState<string | null>(null);
  const [canEditOptout, setCanEditOptout] = useState(false);
  /** 수정 창에 입력 중인 값(null = 창 닫힘) */
  const [optoutDraft, setOptoutDraft] = useState<string | null>(null);
  const [optoutSaving, setOptoutSaving] = useState(false);
  const [optoutError, setOptoutError] = useState("");

  // 서버는 앞뒤 공백을 지우고 보낸다 — 같은 내용으로 길이를 센다.
  // 광고 문자((광고) 표기)면 무료수신거부 번호가 자동으로 붙으므로 붙은 내용 기준으로 길이·요금을 센다
  const optoutAuto = willAppendSmsOptout(msg.trim(), optoutNumber);
  const sendText = applySmsOptout(msg.trim(), optoutNumber);
  const tooLong = smsByteLength(sendText) > LMS_MAX_BYTES;
  const msgType = smsTypeFor(sendText);

  // 실제 발송 시 총 예상 지출 = 수신자 수 × 문자 유형별 단가 (테스트 발송은 무료)
  const unitPrice = pricing ? (msgType === "SMS" ? pricing.sms : pricing.lms) : null;
  const estimatedCost = unitPrice != null ? unitPrice * allNumbers.length : null;
  const notEnoughCash =
    prepaid && estimatedCost != null && remain != null && estimatedCost > remain.balance;

  // 캐시 부족 안내 창 — 필요 금액·현재 잔액
  const [cashShort, setCashShort] = useState<null | { need: number; balance: number; scheduled: boolean }>(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const token = await getIdToken();
        if (!token) return;
        const res = await fetch("/api/crm/sms/optout", {
          headers: { authorization: `Bearer ${token}` },
          cache: "no-store",
        });
        if (!res.ok || !alive) return;
        const data = await res.json();
        setOptoutNumber(typeof data?.number === "string" && data.number ? data.number : null);
        setCanEditOptout(data?.can_edit === true);
      } catch {
        /* 못 불러오면 버튼은 발신번호로 대신한다 */
      }
    })();
    return () => {
      alive = false;
    };
  }, [getIdToken]);

  const saveOptout = async () => {
    if (optoutDraft === null || optoutSaving) return;
    setOptoutSaving(true);
    setOptoutError("");
    try {
      const token = await getIdToken();
      const res = await fetch("/api/crm/sms/optout", {
        method: "PATCH",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ number: optoutDraft }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || "저장하지 못했어요");
      setOptoutNumber(typeof data?.number === "string" && data.number ? data.number : null);
      setOptoutDraft(null);
    } catch (e) {
      setOptoutError(e instanceof Error ? e.message : "네트워크 오류");
    } finally {
      setOptoutSaving(false);
    }
  };

  /** 잔액을 새로 불러온다. 캐시 잔액(원)을 돌려준다 — 못 불러오면 null */
  const loadRemain = useCallback(async (): Promise<number | null> => {
    try {
      const token = await getIdToken();
      if (!token) return null;
      const res = await fetch("/api/crm/sms/remain", {
        headers: { authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      const data = await res.json();
      if (data?.configured === false) {
        setRemainMsg("문자 발송 설정(API 키)이 아직 등록되지 않았어요.");
        return null;
      }
      if (data?.sender) setSender(data.sender);
      if (data?.provider_label) setProviderLabel(String(data.provider_label));
      if (data?.min_schedule_lead_min) setMinLeadMin(Number(data.min_schedule_lead_min));
      if (data?.ok && data?.prepaid === false) {
        // 후불(SENS) — 잔액이 없으니 캐시 부족 확인도 하지 않는다
        setPrepaid(false);
        setRemain(null);
        setPricing(data?.pricing ?? null);
        return null;
      }
      if (data?.ok) {
        setPrepaid(true);
        setRemain({ balance: data.balance, point: data.point });
        if (data?.pricing) setPricing(data.pricing);
        return Number(data.balance);
      }
      setRemainMsg(data?.message || "잔액을 불러오지 못했어요.");
      return null;
    } catch {
      setRemainMsg("잔액 조회 중 오류가 발생했어요.");
      return null;
    }
  }, [getIdToken]);

  // 충전하고 이 화면으로 돌아오면 잔액을 다시 읽는다
  useEffect(() => {
    const onFocus = () => {
      loadRemain();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [loadRemain]);

  useEffect(() => {
    loadRemain();
  }, [loadRemain]);

  // 회원 검색 (이름/연락처, 디바운스 300ms)
  const searchMembers = useCallback(
    async (q: string) => {
      setSearching(true);
      try {
        const token = await getIdToken();
        const res = await fetch(`/api/crm/members?q=${encodeURIComponent(q)}&limit=30`, {
          headers: { authorization: `Bearer ${token}` },
        });
        if (res.ok) {
          const data = await res.json();
          setMemberResults(data.members ?? []);
        }
      } finally {
        setSearching(false);
      }
    },
    [getIdToken]
  );
  useEffect(() => {
    const q = memberQuery.trim();
    if (!q) {
      setMemberResults([]);
      return;
    }
    const t = setTimeout(() => searchMembers(q), 300);
    return () => clearTimeout(t);
  }, [memberQuery, searchMembers]);

  const addRecipient = (r: Recipient) => {
    const phone = onlyDigits(r.phone);
    if (phone.length < 9) return;
    setRecipients((prev) => (prev.some((x) => x.phone === phone) ? prev : [...prev, { ...r, phone }]));
  };
  const removeRecipient = (phone: string) =>
    setRecipients((prev) => prev.filter((r) => r.phone !== phone));
  const clearRecipients = () => setRecipients([]);

  // 세그먼트 일괄 선택
  const addSegment = async (segment: string) => {
    setSegBusy(segment);
    try {
      const token = await getIdToken();
      const res = await fetch(`/api/crm/sms/recipients?segment=${segment}`, {
        headers: { authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      const data = await res.json();
      if (!res.ok) {
        alert(data?.error || "대상을 불러오지 못했어요.");
        return;
      }
      const members: { id: number; name: string; phone: string }[] = data.members ?? [];
      if (members.length === 0) {
        alert("해당 조건의 연락처 보유 회원이 없어요.");
        return;
      }
      setRecipients((prev) => {
        const map = new Map(prev.map((r) => [r.phone, r]));
        for (const m of members) {
          const phone = onlyDigits(m.phone);
          if (phone.length >= 9 && !map.has(phone)) map.set(phone, { id: m.id, name: m.name, phone });
        }
        return Array.from(map.values());
      });
    } catch {
      alert("대상 조회 중 오류가 발생했어요.");
    } finally {
      setSegBusy(null);
    }
  };

  /**
   * 실제 발송 = 1번(회원 선택) + 2번(직접 입력) 번호 전부.
   * 테스트 발송 = 테스트 번호 한 곳에만 같은 내용을 실제로 보낸다(1건 과금). 작성한 내용·수신자는 그대로 둔다.
   */
  const send = async (mode: "real" | "test") => {
    const isTest = mode === "test";
    if (isTest ? !testNumber : allNumbers.length === 0) {
      alert(isTest ? "테스트 문자를 받을 번호를 확인해 주세요." : "수신번호를 선택하거나 입력해 주세요.");
      return;
    }
    if (!sendText) {
      alert("내용을 입력해 주세요.");
      return;
    }
    if (tooLong) {
      alert(smsLengthHint(sendText));
      return;
    }
    // 예약 전송 — 테스트 발송은 언제나 즉시
    const scheduled = !isTest && sendMode === "schedule" ? schedAt : null;
    if (!isTest && sendMode === "schedule") {
      if (!scheduled || schedError) {
        alert(schedError || "예약 날짜와 시간을 골라 주세요.");
        return;
      }
      if (scheduled.getTime() < Date.now() + minLeadMin * 60_000) {
        alert(`예약 시각은 지금부터 ${minLeadMin}분 이후로 골라 주세요.`);
        return;
      }
    }
    // 캐시가 모자라면 보내기 전에 막고 충전 안내 — 누르는 순간의 잔액으로 다시 확인한다
    const need = isTest ? unitPrice : estimatedCost;
    if (need != null && need > 0) {
      const fresh = await loadRemain();
      const balance = fresh ?? remain?.balance ?? null;
      if (balance != null && need > balance) {
        setCashShort({ need, balance, scheduled: !!scheduled });
        return;
      }
    }
    const typeLabel = msgType === "SMS" ? "SMS(단문)" : "LMS(장문)";
    const label = isTest
      ? `테스트 문자를 ${formatPhone(testNumber)} 로 1건 보냅니다.\n${typeLabel}${
          unitPrice != null ? ` · 요금 ${unitPrice.toLocaleString()}원` : ""
        }`
      : scheduled
        ? `${scheduleLabel(scheduled)}에 예약 발송됩니다.\n${allNumbers.length}명에게 ${typeLabel} 발송(과금).${
            estimatedCost != null ? `\n예상 지출 ${estimatedCost.toLocaleString()}원${prepaid ? " (발송 시각에 캐시에서 빠져요)" : ""}` : ""
          }\n발송 시각 전까지 '전송 로그'에서 취소할 수 있어요.`
        : `실제로 문자가 발송됩니다.\n${allNumbers.length}명에게 ${typeLabel} 발송(과금).${
            estimatedCost != null ? `\n예상 지출 ${estimatedCost.toLocaleString()}원` : ""
          }`;
    if (!window.confirm(`${label}\n\n계속할까요?`)) return;

    setSending(mode);
    setResult("");
    try {
      const token = await getIdToken();
      const res = await fetch("/api/crm/sms/send", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          receivers: isTest ? [testNumber] : allNumbers,
          msg,
          title: msgType === "LMS" ? title || undefined : undefined,
          testmode: false,
          test_send: isTest,
          scheduled_at: scheduled ? scheduled.toISOString() : undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setResult(`${isTest ? "테스트 발송 " : ""}실패: ${data?.error || "발송 실패"}`);
      } else {
        setResult(
          isTest
            ? `테스트 문자를 ${formatPhone(testNumber)} 로 보냈어요 · ${data.msg_type}`
            : scheduled
              ? `예약 완료 · ${scheduleLabel(scheduled)} 발송 · ${data.msg_type} ${data.success_cnt}건${
                  data.error_cnt ? ` · 접수 실패 ${data.error_cnt}건` : ""
                } (전송 로그에서 취소 가능)`
              : `발송 완료 · ${data.msg_type} · 성공 ${data.success_cnt}건${
                  data.error_cnt ? ` · 실패 ${data.error_cnt}건` : ""
                }`
        );
        if (!isTest) {
          setNumbersRaw("");
          setMsg("");
          setTitle("");
          setRecipients([]);
        }
        loadRemain();
      }
    } catch (e) {
      setResult(`실패: ${e instanceof Error ? e.message : "네트워크 오류"}`);
    } finally {
      setSending(null);
    }
  };

  // 무료수신거부 번호를 내용 맨 아래에 자동 추가(중복 방지). 센터에 080 번호가 없으면 발신번호 사용.
  const appendOptout = () => {
    const optout = optoutNumber || formatPhone(sender) || "발신번호로 문의";
    setMsg((prev) => {
      if (prev.includes("무료수신거부")) return prev;
      const base = prev.replace(/\s+$/, "");
      return base ? `${base}\n무료수신거부 ${optout}` : `무료수신거부 ${optout}`;
    });
  };

  const canSubmit = allNumbers.length > 0 && sendText.length > 0 && !tooLong;
  const inputCls =
    "w-full px-3 py-2.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 bg-white dark:bg-zinc-950 text-[13.5px] text-[#2A251D] dark:text-zinc-100 placeholder:text-[#A89B80] focus:outline-none focus:border-[#6B7B3A]";

  return (
    <div className="max-w-5xl space-y-4">
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_280px]">
        <div className="space-y-4">
          <Panel title="수신자" step="1">

        {/* 세그먼트 일괄 선택 */}
        <div className="mb-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
          {SEGMENTS.map((s) => (
            <button
              key={s.key}
              type="button"
              onClick={() => addSegment(s.key)}
              disabled={segBusy !== null}
              className="min-h-10 rounded-lg border border-[#D8CDB7] bg-white px-3 py-2 text-left text-[12.5px] font-semibold text-[#3A342A] hover:border-[#6B7B3A] hover:bg-[#FBF7EB] disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-200 dark:hover:bg-zinc-800"
            >
              {segBusy === s.key ? "불러오는 중..." : s.label}
            </button>
          ))}
        </div>

        {/* 회원 검색 */}
        <div>
          <input
            type="text"
            value={memberQuery}
            onChange={(e) => setMemberQuery(e.target.value)}
            placeholder="회원 이름 또는 연락처 검색"
            className={inputCls}
          />
          {searching && (
            <div className="mt-1.5 px-3 py-2 text-center text-[12.5px] text-[#8C8270]">
              검색 중...
            </div>
          )}
          {memberQuery.trim() && !searching && memberResults.length === 0 && (
            <div className="mt-1.5 px-3 py-2 text-[12.5px] text-[#8C8270] text-center border border-dashed border-[#E8E0D0] dark:border-zinc-700 rounded-lg">
              검색 결과가 없어요.
            </div>
          )}
          {memberResults.length > 0 && (
            <ul className="mt-1.5 rounded-lg border border-[#E8E0D0] dark:border-zinc-700 max-h-44 overflow-y-auto bg-white dark:bg-zinc-950">
              {memberResults
                .filter((m) => (m.phone ?? "").replace(/\D/g, "").length >= 9)
                .filter((m) => !recipients.some((r) => r.phone === onlyDigits(m.phone ?? "")))
                .map((m) => (
                  <li key={m.id}>
                    <button
                      type="button"
                      onClick={() => {
                        addRecipient({ id: m.id, name: m.name, phone: m.phone ?? "" });
                        setMemberQuery("");
                        setMemberResults([]);
                      }}
                      className="w-full text-left px-3 py-2 border-b border-[#E8E0D0]/60 dark:border-zinc-800 hover:bg-[#FBF7EB] dark:hover:bg-zinc-800"
                    >
                      <span className="block text-[13px] font-medium text-[#2A251D] dark:text-zinc-100">{m.name}</span>
                      {m.phone && <span className="text-[11.5px] text-[#8C8270]">{formatPhone(m.phone)}</span>}
                    </button>
                  </li>
                ))}
            </ul>
          )}
        </div>

        {/* 선택된 수신자 칩 */}
        {recipients.length > 0 && (
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <span className="text-[12px] text-[#6B5D47] dark:text-zinc-400">
                선택 <strong className="text-[#6B7B3A] dark:text-[#A8B87A]">{recipients.length}명</strong>
              </span>
              <button
                type="button"
                onClick={clearRecipients}
                className="text-[11.5px] text-[#B4472A] hover:underline"
              >
                전체 지우기
              </button>
            </div>
            <div className="flex flex-wrap gap-1.5 max-h-32 overflow-y-auto rounded-lg bg-white/60 p-2 dark:bg-zinc-950/60">
              {recipients.map((r) => (
                <span
                  key={r.phone}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[12px] bg-[#6B7B3A]/10 text-[#6B7B3A] dark:bg-[#6B7B3A]/25 dark:text-[#A8B87A] border border-[#6B7B3A]/30"
                >
                  {r.name || formatPhone(r.phone)}
                  <button type="button" onClick={() => removeRecipient(r.phone)} className="ml-0.5 hover:text-red-600">
                    ×
                  </button>
                </span>
              ))}
            </div>
          </div>
        )}
          </Panel>

      {/* 수신번호 직접 입력 */}
          <Panel title="직접 입력" step="2">
        <label className="block mb-1 text-[13px] font-semibold text-[#3A342A] dark:text-zinc-200">
          수신번호 직접 입력{" "}
          <span className="text-[#8C8270] font-normal">
            (명단을 통째로 붙여넣고 Enter → 전화번호만 자동 추출)
          </span>
        </label>
        <textarea
          className={`${inputCls} min-h-[70px] font-mono`}
          value={numbersRaw}
          onChange={(e) => setNumbersRaw(e.target.value)}
          onPaste={(e) => {
            // 붙여넣기 즉시: 원문(이름·날짜·금액 등)에서 전화번호만 추출해 정리
            const text = e.clipboardData.getData("text");
            const phones = parseNumbers(`${numbersRaw ? numbersRaw + "\n" : ""}${text}`);
            if (phones.length) {
              e.preventDefault();
              setNumbersRaw(phones.map(formatPhone).join("\n"));
            }
          }}
          onKeyDown={(e) => {
            // Enter: 현재 내용에서 전화번호만 추출해 정리 (줄바꿈은 Shift+Enter)
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              const phones = parseNumbers(numbersRaw);
              if (phones.length) setNumbersRaw(phones.map(formatPhone).join("\n"));
            }
          }}
          placeholder={"명단을 통째로 붙여넣고 Enter 를 누르세요.\n예: 010-1234-5678, 01098765432"}
        />
        <div className="mt-1 text-[12px] text-[#8C8270]">
          인식된 번호: <strong className="text-[#6B7B3A] dark:text-[#A8B87A]">{directNumbers.length}개</strong>
          {directNumbers.length > 0 && " · Enter 로 정리됩니다"}
        </div>
          </Panel>

      {/* 장문 제목 (LMS 전용) */}
          <Panel
            title="문자 내용"
            step="3"
            action={<SmsLengthBadge text={sendText} />}
          >
        {msgType === "LMS" && (
        <div className="mb-3">
          <label className="block mb-1 text-[13px] font-semibold text-[#3A342A] dark:text-zinc-200">
            제목 <span className="text-[#8C8270] font-normal">(장문 LMS 전용, 선택)</span>
          </label>
          <input className={inputCls} value={title} onChange={(e) => setTitle(e.target.value)} maxLength={40} />
        </div>
      )}

      {/* 내용 */}
      <div>
        <textarea
          className={`${inputCls} min-h-[140px]`}
          value={msg}
          onChange={(e) => setMsg(e.target.value)}
          placeholder="보낼 문자 내용을 입력하세요."
        />
        <div className="mt-1.5 flex items-start justify-between gap-2">
          <p className={`text-[11.5px] leading-relaxed ${tooLong ? "text-red-600 dark:text-red-400" : "text-[#8C8270]"}`}>
            {sendText ? smsLengthHint(sendText) : "한글 45자(90byte)까지 단문(SMS), 넘으면 장문(LMS)으로 보내요."}
          </p>
          <div className="flex shrink-0 flex-col items-end gap-1">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={appendOptout}
                title={optoutNumber ? `내용 맨 아래에 '무료수신거부 ${optoutNumber}' 를 붙여요` : undefined}
                className="px-2.5 py-1 rounded-lg text-[12px] font-semibold text-[#6B5D47] dark:text-zinc-300 bg-[#F0EAD9] dark:bg-zinc-800 hover:bg-[#E8E0D0]"
              >
                + 무료수신거부 번호
              </button>
              {canEditOptout && (
                <button
                  type="button"
                  onClick={() => {
                    setOptoutError("");
                    setOptoutDraft(optoutNumber ?? "");
                  }}
                  className="px-2.5 py-1 rounded-lg border border-[#E8E0D0] text-[12px] font-semibold text-[#6B5D47] hover:bg-[#F5F0E5] dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                >
                  수정
                </button>
              )}
            </div>
            <span className={`text-[11px] ${optoutAuto ? "font-semibold text-[#6B7B3A] dark:text-[#A8B87A]" : "text-[#A89B80]"}`}>
              {optoutAuto
                ? `(광고) 문자라 '무료수신거부 ${optoutNumber}' 가 맨 아래에 자동으로 붙어요`
                : optoutNumber
                  ? `무료수신거부 ${optoutNumber}`
                  : "수신거부 번호 미등록 — 발신번호로 붙어요"}
            </span>
          </div>
        </div>
      </div>
          </Panel>
        </div>

        <aside className="lg:sticky lg:top-20 self-start space-y-3">
          <div className="rounded-xl border border-[#E8E0D0] bg-white p-4 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
            <div className="mb-3 text-[13px] font-semibold text-[#6B5D47] dark:text-zinc-300">발송 요약</div>

            <dl className="space-y-2 text-[12.5px]">
              <div className="flex justify-between gap-3">
                <dt className="text-[#8C8270]">최종 수신자</dt>
                <dd className="font-bold text-[#2A251D] dark:text-zinc-100">{allNumbers.length}명</dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-[#8C8270]">회원 선택</dt>
                <dd className="text-[#3A342A] dark:text-zinc-200">{recipients.length}명</dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-[#8C8270]">직접 입력</dt>
                <dd className="text-[#3A342A] dark:text-zinc-200">{directNumbers.length}건</dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-[#8C8270]">문자 유형</dt>
                <dd className={`font-bold ${msgType === "LMS" ? "text-[#B47B2A] dark:text-amber-300" : "text-[#3A342A] dark:text-zinc-100"}`}>
                  {msgType === "SMS" ? "SMS (단문)" : "LMS (장문)"}
                </dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-[#8C8270]">발신번호</dt>
                <dd className="font-semibold text-[#3A342A] dark:text-zinc-100">{sender ? formatPhone(sender) : "-"}</dd>
              </div>

              {/* 총 예상 지출 — 수신자 수 × 문자 유형 단가 */}
              <div className="mt-1 flex justify-between gap-3 border-t border-[#E8E0D0] pt-2 dark:border-zinc-800">
                <dt className="font-semibold text-[#6B5D47] dark:text-zinc-300">총 예상 지출 금액</dt>
                <dd
                  className={`font-bold ${
                    notEnoughCash ? "text-red-600 dark:text-red-400" : "text-[#B4472A] dark:text-amber-300"
                  }`}
                >
                  {estimatedCost != null
                    ? `${estimatedCost.toLocaleString()}원`
                    : prepaid
                      ? "단가 조회 실패"
                      : "—"}
                </dd>
              </div>
              {unitPrice != null && (
                <div className="text-right text-[11px] text-[#A89B80]">
                  {msgType} {unitPrice.toLocaleString()}원 × {allNumbers.length}명
                  <span className="ml-1 text-[10.5px]">{prepaid ? "(캐시 실차감 기준)" : "(월 후불 단가 기준)"}</span>
                </div>
              )}
              {notEnoughCash && (
                <div className="rounded-lg bg-red-50 px-2.5 py-1.5 text-[11.5px] font-medium text-red-700 dark:bg-red-950/40 dark:text-red-300">
                  캐시 잔액이 부족해요. 충전 후 발송해 주세요.{" "}
                  <a href={SMS_CHARGE_URL} target="_blank" rel="noreferrer" className="font-bold underline">
                    충전하기
                  </a>
                </div>
              )}
            </dl>

            <div className="mt-4 rounded-lg bg-[#FBF7EB] px-3 py-2 text-[12px] text-[#6B5D47] dark:bg-zinc-950 dark:text-zinc-300">
              {!prepaid ? (
                <>
                  <strong>{providerLabel || "문자"}</strong> · 월 후불(등록한 카드로 매월 정산) — 충전 없이 바로 보낼 수 있어요
                </>
              ) : remain ? (
                <>
                  캐시 <strong>{remain.balance.toLocaleString()}원</strong> · 포인트{" "}
                  <strong>{remain.point.toLocaleString()}P</strong>
                </>
              ) : (
                remainMsg || "잔액 불러오는 중..."
              )}
            </div>
          </div>

          <details className="rounded-xl border border-[#E5C07B]/60 bg-[#FBF3DE] p-4 dark:border-amber-700/50 dark:bg-amber-950/25">
            <summary className="cursor-pointer text-[13px] font-bold text-[#8A6D1F] dark:text-amber-300">
              광고 문자 필수 표기 확인
            </summary>
            <ul className="mt-3 space-y-1.5 text-[12px] leading-relaxed text-[#6B5D47] dark:text-zinc-300">
              <li>(광고) 표기: 제목 및 본문 시작 부분</li>
              <li>발신자 정보: 업체명 또는 브랜드명</li>
              <li>무료 수신거부 안내: 하단에 번호 포함</li>
            </ul>
            <pre className="mt-3 whitespace-pre-wrap rounded-lg border border-[#E8E0D0] bg-white/70 px-3 py-2 font-sans text-[12px] leading-relaxed text-[#3A342A] dark:border-zinc-800 dark:bg-zinc-900/60 dark:text-zinc-200">{`(광고) 업체명 봄맞이 이벤트
전 품목 20% 할인 혜택을 드립니다.
무료수신거부 ${optoutNumber ?? "080-000-0000"}`}</pre>
          </details>

          <div className="rounded-xl border border-[#E8E0D0] bg-[#FEFCF7] p-4 dark:border-zinc-800 dark:bg-zinc-900">
        <div className="space-y-2">
          {/* 즉시 전송 / 예약 전송 */}
          <div className="grid grid-cols-2 gap-1 rounded-lg bg-[#F0EAD9] p-1 dark:bg-zinc-800" role="radiogroup" aria-label="전송 시점">
            {(
              [
                ["now", "즉시 전송"],
                ["schedule", "예약 전송"],
              ] as const
            ).map(([v, label]) => (
              <button
                key={v}
                type="button"
                role="radio"
                aria-checked={sendMode === v}
                onClick={() => setSendMode(v)}
                className={`rounded-md py-2 text-[13px] font-bold ${
                  sendMode === v
                    ? "bg-white text-[#2A251D] shadow-sm dark:bg-zinc-950 dark:text-zinc-100"
                    : "text-[#8C8270] hover:text-[#3A342A] dark:text-zinc-400"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          {sendMode === "schedule" && (
            <div className="space-y-2 rounded-lg border border-[#E8E0D0] bg-white p-3 dark:border-zinc-700 dark:bg-zinc-950">
              <label className="block text-[12.5px] font-semibold text-[#3A342A] dark:text-zinc-200">
                날짜
                <input
                  type="date"
                  value={schedDate}
                  min={kstDate(0)}
                  max={kstDate(SCHEDULE_MAX_DAYS)}
                  onChange={(e) => setSchedDate(e.target.value)}
                  className={`${inputCls} mt-1`}
                />
              </label>
              <div>
                <div className="mb-1 text-[12.5px] font-semibold text-[#3A342A] dark:text-zinc-200">시간</div>
                <div className="grid grid-cols-2 gap-2">
                  <select
                    value={schedHour}
                    onChange={(e) => setSchedHour(e.target.value)}
                    aria-label="시"
                    className={inputCls}
                  >
                    {Array.from({ length: 24 }, (_, h) => (
                      <option key={h} value={String(h)}>
                        {h < 12 ? "오전" : "오후"} {h % 12 === 0 ? 12 : h % 12}시
                      </option>
                    ))}
                  </select>
                  <select
                    value={schedMinute}
                    onChange={(e) => setSchedMinute(e.target.value)}
                    aria-label="분"
                    className={inputCls}
                  >
                    {Array.from({ length: 12 }, (_, i) => String(i * 5).padStart(2, "0")).map((m) => (
                      <option key={m} value={m}>
                        {m}분
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              {schedError ? (
                <p className="text-[11.5px] text-red-600 dark:text-red-400">{schedError}</p>
              ) : (
                schedAt && (
                  <p className="text-[12px] font-semibold text-sky-700 dark:text-sky-300">
                    {scheduleLabel(schedAt)}에 발송돼요
                  </p>
                )
              )}
              <p className="text-[11px] leading-relaxed text-[#A89B80]">
                {prepaid
                  ? "요금은 발송 시각에 캐시에서 빠져요. 그때 잔액이 부족하면 발송되지 않으니 미리 충전해 두세요. "
                  : ""}
                예약은 &lsquo;전송 로그&rsquo;에서 발송 전까지 취소할 수 있어요.
              </p>
            </div>
          )}
          {allNumbers.length > 0 && (
            <SmsCostEstimate count={allNumbers.length} msgType={msgType} unitPrice={unitPrice} prepaid={prepaid} />
          )}
          <button
            type="button"
            onClick={() => send("real")}
            disabled={sending !== null || !canSubmit || (sendMode === "schedule" && !!schedError)}
            className={`w-full px-5 py-3 rounded-lg text-[14px] font-bold text-white disabled:opacity-45 ${
              sendMode === "schedule" ? "bg-sky-700 hover:bg-sky-800" : "bg-[#B4472A] hover:bg-[#9c3d24]"
            }`}
          >
            {sending === "real"
              ? sendMode === "schedule"
                ? "예약 중..."
                : "발송 중..."
              : `${sendMode === "schedule" ? "예약 발송" : "실제 발송"}${allNumbers.length ? ` (${allNumbers.length}명)` : ""}`}
          </button>
          <div className="border-t border-[#E8E0D0] pt-3 dark:border-zinc-800">
            <label className="mb-1 block text-[12.5px] font-semibold text-[#3A342A] dark:text-zinc-200">
              테스트로 받을 번호
            </label>
            <input
              type="tel"
              inputMode="numeric"
              value={testPhone}
              onChange={(e) => {
                const v = formatPhone(e.target.value);
                setTestPhone(v);
                try {
                  window.localStorage.setItem(TEST_PHONE_KEY, v);
                } catch {
                  /* 저장 못 해도 이번 화면에선 그대로 쓴다 */
                }
              }}
              placeholder="010-0000-0000"
              className={inputCls}
            />
            {testPhone && !testNumber && (
              <p className="mt-1 text-[11.5px] text-red-600 dark:text-red-400">번호를 다시 확인해 주세요.</p>
            )}
          </div>
          <button
            type="button"
            onClick={() => send("test")}
            disabled={sending !== null || !testNumber || !sendText || tooLong}
            className="w-full px-5 py-2.5 rounded-lg border border-[#6B7B3A] bg-white text-[13px] font-semibold text-[#6B7B3A] hover:bg-[#6B7B3A]/5 disabled:opacity-45 dark:bg-zinc-950 dark:text-[#A8B87A]"
          >
            {sending === "test" ? "보내는 중..." : "테스트 발송"}
          </button>
        </div>
        {result && (
          <div className="mt-3 rounded-lg bg-[#FBF7EB] px-3 py-2 text-[12.5px] font-semibold text-[#3A342A] dark:bg-zinc-950 dark:text-zinc-200">
            {result}
          </div>
        )}
        <p className="mt-3 text-[11.5px] leading-relaxed text-[#A89B80]">
          실제 발송은 1번에서 선택한 회원과 2번에 직접 입력한 번호로 나가요(즉시 전송은 바로, 예약 전송은 고른 시각에). 테스트 발송은 위에 적은 번호 한 곳에만 같은 내용을 바로 보내요(1건 요금 부과).
        </p>
      </div>
        </aside>
      </div>

      <CrmModal open={optoutDraft !== null} onClose={() => setOptoutDraft(null)} title="무료수신거부 번호 수정" size="sm">
        {optoutDraft !== null && (
          <div className="space-y-3">
            <p className="text-[12.5px] leading-relaxed text-[#6B5D47] dark:text-zinc-300">
              광고 문자 맨 아래에 붙는 번호예요. [+ 무료수신거부 번호] 를 누르면 이 번호가 들어가요.
            </p>
            <input
              type="tel"
              inputMode="numeric"
              value={optoutDraft}
              onChange={(e) => setOptoutDraft(formatPhone(e.target.value))}
              onKeyDown={(e) => {
                if (e.key === "Enter") saveOptout();
              }}
              placeholder="080-000-0000"
              autoFocus
              className={inputCls}
            />
            {optoutError && <p className="text-[12px] text-red-600 dark:text-red-400">{optoutError}</p>}
            <div className="flex gap-2 pt-1">
              <button
                type="button"
                onClick={() => setOptoutDraft(null)}
                className="flex-1 rounded-lg border border-[#E8E0D0] px-4 py-2.5 text-[13px] font-semibold text-[#3A342A] hover:bg-[#F5F0E5] dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
              >
                취소
              </button>
              <button
                type="button"
                onClick={saveOptout}
                disabled={optoutSaving}
                className="flex-1 rounded-lg bg-[#6B7B3A] px-4 py-2.5 text-[13px] font-semibold text-white hover:bg-[#5a6932] disabled:opacity-50"
              >
                {optoutSaving ? "저장 중…" : "저장"}
              </button>
            </div>
          </div>
        )}
      </CrmModal>

      <CrmModal open={!!cashShort} onClose={() => setCashShort(null)} title="캐시가 부족해요" size="sm">
        {cashShort && (
          <div className="space-y-3">
            <p className="text-[13.5px] leading-relaxed text-[#3A342A] dark:text-zinc-200">
              문자 캐시가 모자라서 <b>문자가 모두 전송되지 않을 수 있어요.</b>
              {cashShort.scheduled
                ? " 예약 문자는 발송 시각에 요금이 빠지니, 그 전에 충전해 두세요."
                : " 충전한 뒤 다시 보내 주세요."}
            </p>
            <dl className="space-y-1.5 rounded-lg bg-[#FBF7EB] px-3 py-2.5 text-[13px] dark:bg-zinc-950">
              <div className="flex justify-between gap-3">
                <dt className="text-[#8C8270]">필요 금액</dt>
                <dd className="font-bold text-[#2A251D] dark:text-zinc-100">{cashShort.need.toLocaleString()}원</dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-[#8C8270]">현재 잔액</dt>
                <dd className="font-semibold text-[#3A342A] dark:text-zinc-200">{cashShort.balance.toLocaleString()}원</dd>
              </div>
              <div className="flex justify-between gap-3 border-t border-[#E8E0D0] pt-1.5 dark:border-zinc-800">
                <dt className="font-semibold text-red-600 dark:text-red-400">부족한 금액</dt>
                <dd className="font-bold text-red-600 dark:text-red-400">
                  {Math.ceil(cashShort.need - cashShort.balance).toLocaleString()}원
                </dd>
              </div>
            </dl>
            <p className="text-[11.5px] leading-relaxed text-[#A89B80]">
              충전하기를 누르면 문자 충전 화면이 새 창으로 열려요. 충전한 뒤 이 화면으로 돌아오면 잔액이 다시 반영돼요.
            </p>
            <div className="grid grid-cols-2 gap-2">
              <a
                href={SMS_CHARGE_URL}
                target="_blank"
                rel="noreferrer"
                onClick={() => setCashShort(null)}
                className="rounded-lg bg-[#B4472A] py-2.5 text-center text-[14px] font-bold text-white hover:bg-[#9c3d24]"
              >
                충전하기
              </a>
              <button
                type="button"
                onClick={() => setCashShort(null)}
                className="rounded-lg border border-[#E8E0D0] py-2.5 text-[14px] font-semibold text-[#6B5D47] hover:bg-[#FBF7EB] dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
              >
                닫기
              </button>
            </div>
          </div>
        )}
      </CrmModal>
    </div>
  );
}
