"use client";

/* 회원에게 메세지 전송 버튼 + 창 — 앱 푸시 / 문자 / 푸시+문자 선택, 자주 쓰는 문구, 결제 링크.
   회원 상세 헤더·락커 관리 오른쪽 창 공용. 권한은 API(messages.send)가 확인한다. */

import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useAuth } from "@/app/components/auth-provider";
import { smsByteLength, smsTypeFor } from "@/app/lib/sms-length";
import { applySmsOptout, willAppendSmsOptout } from "@/app/lib/sms-optout";
import { SmsCostEstimate, useSmsPricing } from "../messages/_sms-send";
import { CrmModal } from "./crm-modal";
import { formatPhone } from "./crm-labels";

export type MessageChannel = "push" | "sms" | "both";

export function MemberMessageButton({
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
  const [channel, setChannel] = useState<MessageChannel>(linked ? "push" : "sms");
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
  const usesPush = channel === "push" || channel === "both";
  const usesSms = channel === "sms" || channel === "both";
  const smsOn = open && usesSms && smsAvailable;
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
          const list = ((await prodRes.json())?.products ?? []) as {
            id: number;
            name: string;
            online_sale_enabled?: boolean;
            status?: string;
            trainer_member_id?: number | null;
          }[];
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

  const sendPush = async (token: string | null, t: string) => {
    const res = await fetch(`/api/crm/members/${memberId}/notify`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ text: t }),
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(d?.error || "푸시 전송 실패");
    return { text: (d.message as string) || "앱으로 전송했어요.", ok: !!d.linked };
  };
  const sendSms = async (token: string | null, t: string) => {
    const res = await fetch("/api/crm/sms/send", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ receivers: [memberPhone], msg: t, testmode: false }),
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(d?.error || "문자 전송 실패");
    return `문자를 발송했어요. (${d.msg_type ?? "SMS"})`;
  };

  const send = async () => {
    const t = text.trim();
    if (!t || sending) return;
    setSending(true);
    setResult(null);
    try {
      const token = await getIdToken();
      if (channel === "push") {
        const r = await sendPush(token, t);
        setResult({ text: r.text, tone: r.ok ? "ok" : "warn" });
      } else if (channel === "sms") {
        setResult({ text: await sendSms(token, t), tone: "ok" });
      } else {
        // 푸시+문자 — 한쪽이 실패해도 다른 쪽은 보낸다. 결과는 둘 다 보여준다.
        const [p, m] = await Promise.allSettled([sendPush(token, t), sendSms(token, t)]);
        const pushLine = p.status === "fulfilled" ? `푸시: ${p.value.text}` : `푸시 실패: ${(p.reason as Error)?.message ?? "오류"}`;
        const smsLine = m.status === "fulfilled" ? `문자: ${m.value}` : `문자 실패: ${(m.reason as Error)?.message ?? "오류"}`;
        const allOk = p.status === "fulfilled" && p.value.ok && m.status === "fulfilled";
        setResult({ text: `${pushLine}\n${smsLine}`, tone: allOk ? "ok" : "warn" });
        if (p.status === "rejected" && m.status === "rejected") return; // 둘 다 실패 → 입력 유지
      }
      setText("");
    } catch (e) {
      setResult({ text: e instanceof Error ? e.message : "네트워크 오류", tone: "warn" });
    } finally {
      setSending(false);
    }
  };

  // 문자 유형은 실제로 나갈 내용(광고 문자면 수신거부 번호 포함) 기준 — 서버와 같은 판정
  const bytes = smsByteLength(smsFinalText);
  const smsType = smsTypeFor(smsFinalText);

  return (
    <div>
      <button
        type="button"
        onClick={() => {
          setResult(null);
          setOpen(true);
        }}
        className="inline-flex h-9 w-full items-center justify-center gap-1.5 px-3 rounded-lg border border-[#6B7B3A]/60 text-[#6B7B3A] dark:border-[#A8B87A]/60 dark:text-[#A8B87A] text-[12.5px] font-semibold bg-white dark:bg-zinc-900 hover:bg-[#6B7B3A]/8 transition-colors"
      >
        <svg className="w-3.5 h-3.5 shrink-0" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
          <rect x="3" y="5" width="18" height="14" rx="2" strokeLinecap="round" strokeLinejoin="round" />
          <path strokeLinecap="round" strokeLinejoin="round" d="M3.5 7l8.5 6 8.5-6" />
        </svg>
        메세지 전송
      </button>

      {/* body 로 띄운다 — 락커 화면 오른쪽 창(sticky)처럼 쌓임 맥락이 있는 곳 안에서도 맨 위에 보이게 */}
      {open && typeof document !== "undefined" && createPortal(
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
              <button
                type="button"
                onClick={() => linked && smsAvailable && setChannel("both")}
                disabled={!linked || !smsAvailable}
                className={`px-4 py-2 text-[13px] font-medium border-l border-[#E8E0D0] dark:border-zinc-700 ${
                  channel === "both"
                    ? "bg-[#6B7B3A] text-white"
                    : "bg-[#FEFCF7] dark:bg-zinc-900 text-[#3A342A] dark:text-zinc-300"
                } disabled:opacity-40`}
                title={!linked ? "앱 미연동 회원" : !smsAvailable ? "문자 발송 불가" : undefined}
              >
                푸시+문자
              </button>
            </div>
            <div className="mt-1 text-[11.5px] text-[#8C8270] dark:text-zinc-500">
              {channel === "both"
                ? `앱 푸시와 문자를 함께 보냅니다. 문자 수신: ${memberPhone ? formatPhone(memberPhone) : "—"}`
                : channel === "push"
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
            {usesSms && (
              <div className="mt-1 flex items-center justify-end gap-1.5 text-[11.5px] text-[#8C8270] dark:text-zinc-500">
                <span>{bytes} / {smsType === "SMS" ? 90 : 2000} byte</span>
                <span
                  className={`px-1.5 py-0.5 rounded font-bold ${
                    smsType === "SMS"
                      ? "bg-[#6B7B3A]/12 text-[#4F5B2A] dark:text-[#A8B87A]"
                      : "bg-amber-100 text-[#B47B2A] dark:bg-amber-950/40 dark:text-amber-300"
                  }`}
                >
                  {smsType === "SMS" ? "SMS(단문)" : "LMS(장문)"}
                </span>
              </div>
            )}
          </div>

          {result && (
            <div
              className={`px-3 py-2 rounded-lg text-[13px] whitespace-pre-line ${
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
                (usesPush && !linked) ||
                (usesSms && !smsAvailable)
              }
              className="flex-1 px-4 py-2.5 rounded-lg bg-[#6B7B3A] text-white text-[13px] font-semibold hover:bg-[#5a6932] disabled:opacity-50"
            >
              {sending ? "전송 중…" : channel === "push" ? "앱으로 전송" : channel === "sms" ? "문자 전송" : "푸시+문자 전송"}
            </button>
          </div>
        </div>
      </CrmModal>,
      document.body
      )}
    </div>
  );
}
