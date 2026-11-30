"use client";

import Script from "next/script";
import { useEffect, useRef, useState } from "react";
import { ADSENSE_CLIENT, HOME_SIDE_AD_SLOTS } from "@/app/lib/adsense";

/** 본문(960px) + 좌우 광고(160px)·여백이 겹치지 않는 최소 화면 폭 */
const MIN_WIDTH = 1360;
const AD_W = 160;
const AD_H = 600;

declare global {
  interface Window {
    adsbygoogle?: unknown[];
  }
}

function SideAd({ slot, side }: { slot: string; side: "left" | "right" }) {
  const ref = useRef<HTMLModElement>(null);
  useEffect(() => {
    const el = ref.current;
    // 같은 자리에 두 번 요청하면 애드센스가 오류를 낸다(개발 모드 이중 실행 등)
    if (!el || el.getAttribute("data-adsbygoogle-status")) return;
    try {
      (window.adsbygoogle = window.adsbygoogle || []).push({});
    } catch {
      /* 광고 차단기 등 — 화면에는 영향 없음 */
    }
  }, []);
  return (
    <div
      aria-label="광고"
      className="fixed z-10 hidden min-[1360px]:block"
      style={{
        top: 84,
        width: AD_W,
        height: AD_H,
        // 본문 가장자리에서 24px 떨어진 자리
        [side]: `calc(50% - 480px - ${AD_W + 24}px)`,
      }}
    >
      <ins
        ref={ref}
        className="adsbygoogle"
        style={{ display: "inline-block", width: AD_W, height: AD_H }}
        data-ad-client={ADSENSE_CLIENT}
        data-ad-slot={slot}
      />
    </div>
  );
}

/**
 * 홈 화면 좌우 세로 광고. 넓은 PC 화면(1360px 이상)에서만 그린다 —
 * 좁은 화면은 본문과 겹치므로 광고 자리를 아예 만들지 않는다(숨긴 자리에 광고를 요청하면 오류).
 */
export function HomeSideAds() {
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia(`(min-width: ${MIN_WIDTH}px)`);
    const update = () => setWide(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);

  const { left, right } = HOME_SIDE_AD_SLOTS;
  if (!left && !right) return null;
  if (!wide) return null;
  return (
    <>
      <Script
        id="adsbygoogle-js"
        async
        strategy="afterInteractive"
        crossOrigin="anonymous"
        src={`https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${ADSENSE_CLIENT}`}
      />
      {left && <SideAd slot={left} side="left" />}
      {right && <SideAd slot={right} side="right" />}
    </>
  );
}
