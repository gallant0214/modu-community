"use client";

import { Suspense, useEffect, useState } from "react";
import { useParams, useSearchParams } from "next/navigation";

// 회원용 앱 스토어 (com.moduji.member / App Store id 6797501332)
const ANDROID_URL = "https://play.google.com/store/apps/details?id=com.moduji.member";
const IOS_URL = "https://apps.apple.com/kr/app/id6797501332";
const APP_SCHEME = "moducmmember";
/** 결제 완료 후 스토어 자동 이동까지 기다리는 초 */
const AUTO_STORE_SECONDS = 3;

type Platform = "ios" | "android" | "other";
function detectPlatform(): Platform {
  if (typeof navigator === "undefined") return "other";
  const ua = navigator.userAgent || "";
  if (/iPhone|iPad|iPod/i.test(ua)) return "ios";
  if (/Android/i.test(ua)) return "android";
  return "other";
}

/* 신규 웹 가입 완료 화면 — 회원앱 설치 + 기존 회원 연동 안내.
   · paid=1 : 회원권 결제 성공 후 (이용권은 센터 CRM 에 이미 발급됨)
   · 그 외   : 회원 등록만 하고 '회원용 앱 설치' 를 고른 경우 */
export default function SignupDonePage() {
  return (
    <Suspense fallback={<div className="min-h-[100dvh] bg-[#FBF7EB]" />}>
      <SignupDoneInner />
    </Suspense>
  );
}

function SignupDoneInner() {
  const params = useParams<{ token: string }>();
  const token = params?.token ?? "";
  const searchParams = useSearchParams();
  const attendanceNo = (searchParams.get("no") ?? "").replace(/\D/g, "").slice(-4);
  const paid = searchParams.get("paid") === "1";
  const [platform, setPlatform] = useState<Platform>("other");

  // 결제까지 마친 휴대폰 = 몇 초 뒤 스토어로 자동 이동(앱이 아직 없을 신규 회원이라 스토어로 바로).
  //   PC 는 자동 이동 안 함. 자동으로 안 열려도 아래 [회원용 앱 설치하기] 버튼은 그대로.
  const [countdown, setCountdown] = useState<number | null>(null);
  useEffect(() => {
    const pf = detectPlatform();
    setPlatform(pf);
    if (paid && pf !== "other") setCountdown(AUTO_STORE_SECONDS);
  }, [paid]);

  const storeUrl = platform === "ios" ? IOS_URL : ANDROID_URL;

  useEffect(() => {
    if (countdown === null) return;
    if (countdown <= 0) {
      // 앱 첫 실행 때 이 센터로 바로 연결되도록 가입 토큰을 복사(브라우저가 막으면 무시)
      navigator.clipboard?.writeText(`moducm-join:${token}`).catch(() => {});
      window.location.href = storeUrl;
      return;
    }
    const t = setTimeout(() => setCountdown((c) => (c === null ? null : c - 1)), 1000);
    return () => clearTimeout(t);
  }, [countdown, storeUrl, token]);
  const goInstall = async () => {
    try {
      await navigator.clipboard.writeText(`moducm-join:${token}`);
    } catch {
      /* 무시 */
    }
    const start = Date.now();
    setTimeout(() => {
      if (Date.now() - start < 1600) window.location.href = storeUrl;
    }, 1200);
    window.location.href = `${APP_SCHEME}://register?token=${encodeURIComponent(token)}`;
  };

  return (
    <div className="min-h-[100dvh] bg-[#FBF7EB] flex justify-center">
      <div className="w-full max-w-[460px] px-5 py-10 flex flex-col">
        <div className="mx-auto mb-4 w-16 h-16 rounded-full bg-[#6B7B3A]/12 flex items-center justify-center text-[#6B7B3A] text-[32px] font-bold">
          ✓
        </div>
        <div className="text-center text-[13px] font-semibold text-[#6B7B3A]">
          {paid ? "결제가 완료되어 이용권이 등록됐어요" : "회원 가입이 완료됐어요"}
        </div>
        <h1 className="mt-1 text-[22px] font-extrabold text-[#2A251D] text-center">회원전용 앱을 설치해주세요</h1>
        {countdown !== null && (
          <div className="mt-4 rounded-2xl bg-[#6B7B3A] px-4 py-3.5 text-center text-white">
            <div className="text-[15px] font-bold">결제가 완료되었습니다</div>
            <div className="mt-0.5 text-[13px] opacity-90">
              {countdown > 0
                ? `${countdown}초 후 앱 설치 화면으로 이동합니다`
                : "앱 설치 화면으로 이동하고 있어요…"}
            </div>
          </div>
        )}
        <p className="mt-2 text-center text-[13px] text-[#6B5D47] leading-relaxed">
          <b>회원용 앱</b>을 설치하면 내 이용권·출석·예약을 관리할 수 있어요.
        </p>

        {attendanceNo && (
          <div className="mt-5 rounded-2xl bg-[#6B7B3A]/8 border border-[#6B7B3A]/25 px-4 py-4 text-center">
            <div className="text-[13px] text-[#6B5D47]">회원님의 출석번호는</div>
            <div className="mt-1 text-[28px] font-extrabold tracking-[0.15em] text-[#6B7B3A]">
              {attendanceNo}
            </div>
            <div className="mt-1 text-[12px] text-[#8C8270]">입니다 (휴대폰번호 뒤 4자리)</div>
          </div>
        )}

        <button
          onClick={goInstall}
          className="mt-7 w-full px-4 py-3.5 rounded-2xl bg-[#6B7B3A] text-white text-[16px] font-bold hover:bg-[#5a6932] transition-colors"
        >
          회원용 앱 설치하기
        </button>
        <a href={storeUrl} className="mt-2 block text-center text-[12px] text-[#8C8270] underline">
          {platform === "ios" ? "App Store" : platform === "android" ? "Play 스토어" : "스토어"}에서 직접 열기
        </a>

        {/* 앱 설치 후 내 가입정보 연동 안내 */}
        <div className="mt-8 rounded-2xl border border-[#E8E0D0] bg-white p-5">
          <div className="text-[14px] font-bold text-[#2A251D] mb-2">앱 설치 후, 이렇게 연동하세요</div>
          <ol className="space-y-2 text-[13px] text-[#3A342A] leading-relaxed list-decimal list-inside">
            <li>회원용 앱을 열고 <b>“기존 회원 연동”</b>을 선택</li>
            <li>방금 가입한 센터에 등록된 <b>이름</b>과 <b>전화번호</b>를 입력하세요</li>
            <li><b>연동하기</b>를 누르면 내 이용권이 앱에 연결돼요</li>
          </ol>
          <p className="mt-3 text-[11.5px] text-[#A89B80]">
            연동이 안 되면 센터에 문의해 주세요. 입력한 전화번호로 조회됩니다.
          </p>
        </div>
      </div>
    </div>
  );
}
