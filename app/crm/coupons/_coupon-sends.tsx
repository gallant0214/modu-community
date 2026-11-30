"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useAuth } from "@/app/components/auth-provider";
import { CrmModal } from "../_components/crm-modal";
import { formatPhone } from "../_components/crm-labels";
import { EmptyBox, authedFetch, dangerBtn, formatDateTime, formatYmd, ghostBtn, won } from "./_shared";

interface SendRow {
  id: number;
  coupon_id: number;
  coupon_name: string;
  benefit: string;
  channel: "push" | "sms" | "both" | "none";
  message: string | null;
  recipient_count: number;
  skipped_count: number;
  sms_sent: number;
  sms_failed: number;
  audience_kind: string | null;
  sent_by_name: string | null;
  created_at: string;
  usage: { used: number; revoked: number; expired: number; available: number };
  /** 이 발송분 쿠폰의 사용 기한(만료일) 범위. unlimited=기한 없는 쿠폰 포함 */
  expires?: { min: string | null; max: string | null; unlimited: boolean };
}

/** KST 오늘 YYYY-MM-DD */
function kstToday(): string {
  return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

/** 만료일까지 남은 일수 (오늘 마감=0, 지났으면 음수) */
function daysLeft(ymd: string, today: string): number {
  return Math.round((Date.parse(`${ymd}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400000);
}

/** 사용 기한 표시 — '~2026.11.30까지' + 남은 기간 칩(D-3 / 오늘 마감 / 기간 만료) */
function ExpiryBadge({ expires, today }: { expires?: SendRow["expires"]; today: string }) {
  if (!expires || (!expires.max && !expires.unlimited)) return null;
  if (!expires.max) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-[#F5F0E5] dark:bg-zinc-800 px-2 py-0.5 text-[11.5px] font-medium text-[#6B5D47] dark:text-zinc-300">
        사용 기한 없음
      </span>
    );
  }
  // 발송분 안에서 만료일이 다르면 가장 늦은 날 기준으로 남은 기간을 보여준다
  const left = daysLeft(expires.max, today);
  const range =
    expires.min && expires.min !== expires.max
      ? `${formatYmd(expires.min)} ~ ${formatYmd(expires.max)}`
      : `~${formatYmd(expires.max)}까지`;
  const chip =
    left < 0
      ? { t: "기간 만료", c: "bg-[#8C8270]/15 text-[#6B5D47] dark:bg-zinc-700/60 dark:text-zinc-400" }
      : left === 0
        ? { t: "오늘 마감", c: "bg-[#B4442A] text-white" }
        : left <= 3
          ? { t: `D-${left}`, c: "bg-[#B4442A]/12 text-[#B4442A] dark:bg-red-500/20 dark:text-red-300" }
          : { t: `D-${left}`, c: "bg-[#5c8a1e]/12 text-[#4d5a29] dark:bg-[#6ea023]/20 dark:text-[#A8B87A]" };
  return (
    <span className="inline-flex items-center gap-1.5 text-[11.5px] text-[#6B5D47] dark:text-zinc-400">
      <span>사용 기한 {range}{expires.unlimited ? " (기한 없음 포함)" : ""}</span>
      <span className={`rounded-full px-2 py-0.5 text-[11px] font-bold tabular-nums ${chip.c}`}>{chip.t}</span>
    </span>
  );
}

interface UsedRow {
  id: number;
  memberId: number;
  memberName: string;
  memberPhone: string | null;
  usedAt: string | null;
  usedFor: string | null;
  discountWon: number | null;
}

/** 이 발송으로 받은 쿠폰을 실제로 쓴 회원 목록 — 얼굴·이름(누르면 회원 상세)·사용 내역 */
function UsedMembersModal({ send, onClose }: { send: SendRow | null; onClose: () => void }) {
  const { getIdToken } = useAuth();
  const [rows, setRows] = useState<UsedRow[] | null>(null);
  const [error, setError] = useState("");
  const [thumbs, setThumbs] = useState<Record<number, string>>({});

  useEffect(() => {
    // 창은 발송 건마다 key 로 새로 그려서(아래 사용처) 상태 초기화가 필요 없다.
    if (!send) return;
    let alive = true;
    (async () => {
      try {
        const r = await authedFetch(getIdToken, `/api/crm/coupons/issues?send_id=${send.id}&status=used`);
        if (!alive) return;
        if (!r.ok) return setError(String(r.data.error ?? "불러오지 못했어요"));
        const list = (r.data.issues as UsedRow[]) ?? [];
        setRows(list);
        const ids = Array.from(new Set(list.map((x) => x.memberId))).slice(0, 200);
        if (ids.length) {
          const t = await authedFetch(getIdToken, "/api/crm/members/thumbs", {
            method: "POST",
            body: JSON.stringify({ ids }),
          });
          if (alive && t.ok) setThumbs((t.data.thumbs ?? {}) as Record<number, string>);
        }
      } catch {
        if (alive) setError("네트워크 오류로 불러오지 못했어요");
      }
    })();
    return () => {
      alive = false;
    };
  }, [send, getIdToken]);

  return (
    <CrmModal
      open={send !== null}
      onClose={onClose}
      title={send ? `쿠폰 사용한 회원 · ${send.coupon_name}` : "쿠폰 사용한 회원"}
      size="md"
    >
      {error ? (
        <EmptyBox>{error}</EmptyBox>
      ) : rows === null ? (
        <div className="py-8 text-center text-[13px] text-[#8C8270]">불러오는 중…</div>
      ) : rows.length === 0 ? (
        <EmptyBox>아직 이 쿠폰을 사용한 회원이 없어요.</EmptyBox>
      ) : (
        <>
          <div className="mb-2 text-[12px] text-[#6B5D47] dark:text-zinc-400">
            <b className="text-[#2A251D] dark:text-zinc-100">{rows.length}명</b> 사용 · 할인 합계{" "}
            <b className="text-[#2A251D] dark:text-zinc-100">{won(rows.reduce((a, r) => a + (r.discountWon ?? 0), 0))}</b>
          </div>
          <ul className="divide-y divide-[#E8E0D0] dark:divide-zinc-800 rounded-xl border border-[#E8E0D0] dark:border-zinc-800">
            {rows.map((r) => (
              <li key={r.id} className="flex items-center gap-3 px-3 py-2.5">
                {thumbs[r.memberId] ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={thumbs[r.memberId]}
                    alt=""
                    className="w-10 h-10 rounded-full object-cover border border-[#E8E0D0] dark:border-zinc-700 shrink-0"
                  />
                ) : (
                  <span className="w-10 h-10 rounded-full flex items-center justify-center bg-[#F5F0E5] dark:bg-zinc-800 border border-[#E8E0D0] dark:border-zinc-700 text-[#A89B80] text-[14px] font-semibold shrink-0">
                    {r.memberName?.slice(0, 1) || "—"}
                  </span>
                )}
                <div className="min-w-0 flex-1">
                  <Link
                    href={`/crm/members/${r.memberId}`}
                    className="text-[14px] font-semibold text-[#2A251D] dark:text-zinc-100 hover:underline underline-offset-2"
                  >
                    {r.memberName}
                  </Link>
                  {r.memberPhone && (
                    <span className="ml-1.5 text-[11.5px] text-[#8C8270] tabular-nums">{formatPhone(r.memberPhone)}</span>
                  )}
                  <div className="text-[11.5px] text-[#8C8270] dark:text-zinc-500 truncate">
                    {formatDateTime(r.usedAt)}
                    {r.usedFor && <> · {r.usedFor}</>}
                  </div>
                </div>
                {r.discountWon ? (
                  <span className="shrink-0 text-[12.5px] font-semibold text-[#4d5a29] dark:text-[#A8B87A] tabular-nums">
                    -{won(r.discountWon)}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        </>
      )}
    </CrmModal>
  );
}

const CHANNEL_LABEL = { push: "앱 알림", sms: "문자", both: "앱 알림 + 문자", none: "알림 없이 발급" };
const AUDIENCE_LABEL: Record<string, string> = {
  all: "전체 회원",
  active: "유효 회원",
  dormant: "장기 미출석",
  expiring: "만료 임박",
  expired: "만료 회원",
  unassigned: "미가입 회원",
  individual: "개별 선택",
  phones: "전화번호 입력",
};

/** 발송 기록 — 발송 단위로 결과·사용 현황을 보고, 잘못 보낸 발송은 안 쓴 쿠폰을 한 번에 회수 */
export function CouponSendsTab({
  canManage,
  refreshKey,
  onOpenIssues,
}: {
  canManage: boolean;
  refreshKey: number;
  onOpenIssues: (sendId: number) => void;
}) {
  const { getIdToken } = useAuth();
  const [rows, setRows] = useState<SendRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [openMsg, setOpenMsg] = useState<number | null>(null);
  const [usedOf, setUsedOf] = useState<SendRow | null>(null);
  const today = kstToday();

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await authedFetch(getIdToken, "/api/crm/coupons/sends");
      if (!r.ok) setError(String(r.data.error ?? "불러오지 못했어요"));
      else setRows((r.data.sends as SendRow[]) ?? []);
    } catch {
      setError("네트워크 오류로 불러오지 못했어요");
    } finally {
      setLoading(false);
    }
  }, [getIdToken]);
  useEffect(() => {
    load();
  }, [load, refreshKey]);

  const revokeAll = async (s: SendRow) => {
    if (s.usage.available === 0) return alert("회수할 쿠폰이 없어요 (모두 사용·회수·만료됨).");
    const reason = prompt(
      `이 발송의 안 쓴 쿠폰 ${s.usage.available}장을 모두 회수할까요?\n이미 사용된 ${s.usage.used}장은 그대로 둡니다.\n\n회수 사유(선택)`,
      "잘못 발송"
    );
    if (reason === null) return;
    const r = await authedFetch(getIdToken, `/api/crm/coupons/sends/${s.id}`, {
      method: "POST",
      body: JSON.stringify({ action: "revoke_unused", reason }),
    });
    if (!r.ok) return alert(String(r.data.error ?? "회수 실패"));
    alert(`${r.data.revoked}장을 회수했어요.`);
    load();
  };

  if (error) return <EmptyBox>{error}</EmptyBox>;
  if (loading && rows.length === 0) return <div className="py-10 text-center text-[13px] text-[#8C8270]">불러오는 중…</div>;
  if (rows.length === 0) return <EmptyBox>아직 발송한 쿠폰이 없어요.</EmptyBox>;

  return (
    <>
    {usedOf && <UsedMembersModal key={usedOf.id} send={usedOf} onClose={() => setUsedOf(null)} />}
    <ul className="space-y-2.5">
      {rows.map((s) => {
        const total = Math.max(1, s.recipient_count);
        const seg = [
          { k: "사용", n: s.usage.used, cls: "bg-[#5c8a1e] dark:bg-[#6ea023]" },
          { k: "보유", n: s.usage.available, cls: "bg-[#5c8a1e]/30 dark:bg-[#6ea023]/30" },
          { k: "회수·만료", n: s.usage.revoked + s.usage.expired, cls: "bg-[#D9D2C4] dark:bg-zinc-700" },
        ];
        return (
          <li key={s.id} className="rounded-2xl border border-[#E8E0D0] dark:border-zinc-800 bg-[#FEFCF7] dark:bg-zinc-900 px-4 py-3">
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span className="text-[14px] font-bold text-[#2A251D] dark:text-zinc-100">{s.coupon_name}</span>
              <span className="text-[12.5px] font-semibold text-[#4d5a29] dark:text-[#A8B87A]">{s.benefit}</span>
              <span className="ml-auto text-[11.5px] text-[#8C8270] dark:text-zinc-500">{formatDateTime(s.created_at)}</span>
            </div>
            <div className="mt-1 text-[12px] text-[#6B5D47] dark:text-zinc-400">
              {AUDIENCE_LABEL[s.audience_kind ?? ""] ?? "-"} · {CHANNEL_LABEL[s.channel]} · 발급 <b>{s.recipient_count.toLocaleString()}</b>명
              {s.skipped_count > 0 && <span className="text-[#A89B80]"> (1인 1장 제외 {s.skipped_count})</span>}
              {(s.channel === "sms" || s.channel === "both") && (
                <span> · 문자 성공 {s.sms_sent}{s.sms_failed > 0 && <span className="text-[#B4442A]"> / 실패 {s.sms_failed}</span>}</span>
              )}
              {s.sent_by_name && <span className="text-[#A89B80]"> · {s.sent_by_name}</span>}
            </div>
            <div className="mt-1">
              <ExpiryBadge expires={s.expires} today={today} />
            </div>

            {/* 이 발송분이 지금 어떻게 됐는지 — 사용/보유/회수·만료 */}
            <div className="mt-2 flex h-2 rounded-full overflow-hidden bg-[#EFE7D5] dark:bg-zinc-800" role="img"
                 aria-label={`사용 ${s.usage.used}, 보유 ${s.usage.available}, 회수·만료 ${s.usage.revoked + s.usage.expired}`}>
              {seg.map((g) =>
                g.n > 0 ? <div key={g.k} className={`${g.cls} h-full`} style={{ width: `${(g.n / total) * 100}%`, marginRight: 2 }} /> : null
              )}
            </div>
            <div className="mt-1 flex flex-wrap gap-3 text-[11.5px] text-[#6B5D47] dark:text-zinc-400">
              {seg.map((g) => (
                <span key={g.k} className="inline-flex items-center gap-1">
                  <i className={`w-2 h-2 rounded-full ${g.cls}`} />
                  {g.k} {g.n}
                </span>
              ))}
              <span className="ml-auto font-semibold">사용률 {Math.round((s.usage.used / total) * 100)}%</span>
            </div>

            <div className="mt-2.5 flex flex-wrap gap-1.5">
              <button type="button" className={ghostBtn} onClick={() => onOpenIssues(s.id)}>받은 회원 보기</button>
              <button type="button" className={ghostBtn} onClick={() => setUsedOf(s)}>
                쿠폰 사용한 회원 {s.usage.used}명
              </button>
              {s.message && (
                <button type="button" className={ghostBtn} onClick={() => setOpenMsg(openMsg === s.id ? null : s.id)}>
                  {openMsg === s.id ? "문구 접기" : "보낸 문구"}
                </button>
              )}
              {canManage && s.usage.available > 0 && (
                <button type="button" className={dangerBtn} onClick={() => revokeAll(s)}>
                  안 쓴 쿠폰 {s.usage.available}장 회수
                </button>
              )}
            </div>
            {openMsg === s.id && s.message && (
              <pre className="mt-2 whitespace-pre-wrap rounded-lg bg-[#FBF7EB] dark:bg-zinc-800/60 px-3 py-2 text-[12.5px] text-[#3A342A] dark:text-zinc-200 font-sans">
                {s.message}
              </pre>
            )}
          </li>
        );
      })}
    </ul>
    </>
  );
}
