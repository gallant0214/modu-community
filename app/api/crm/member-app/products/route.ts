import { NextResponse } from "next/server";
import { supabase } from "@/app/lib/supabase";
import { requireMemberForCenter, isMemberError } from "@/app/lib/member-auth";
import { PRODUCT_SELECT, type SellableProduct } from "@/app/lib/member-purchase";
import { isOnlineSellable, memberPgProvider, eligibilityError } from "@/app/lib/member-checkout";
import { shopRegistrationType } from "@/app/lib/crm-registration-type";
import { portoneImpCode, portoneChannelKey, portoneIsLive } from "@/app/lib/portone-payments";
import { tossIsLive } from "@/app/lib/toss-payments";

export const dynamic = "force-dynamic";

/**
 * GET /api/crm/member-app/products?centerId=1
 * 회원앱에서 살 수 있는 상품 목록. 판매 스위치가 켜진 활성 상품만 내려준다.
 * 가격은 **서버 값이 정답**이고, 주문 생성 때 다시 확인한다.
 */
export async function GET(request: Request) {
  const centerId = Number(new URL(request.url).searchParams.get("centerId"));
  const ctx = await requireMemberForCenter(request, centerId);
  if (isMemberError(ctx)) return ctx;

  const { data, error } = await supabase
    .from("crm_products")
    .select(PRODUCT_SELECT)
    .eq("center_id", centerId)
    .eq("status", "active")
    .eq("sale_enabled", true)
    .eq("online_sale_enabled", true)
    .is("trainer_member_id", null) // 강사 개인 상품은 앱 판매 대상이 아님
    .order("type")
    .order("price_won");

  if (error) {
    return NextResponse.json({ error: "상품을 불러오지 못했어요" }, { status: 500 });
  }

  // 번들 구성품 중 '0원 = 증정' 항목을 유형별 라벨로 안내한다("🎁 락커 서비스 증정" 등).
  const FREEBIE_LABEL: Record<string, string> = {
    locker: "락커 서비스 증정",
    apparel: "운동복 증정",
    membership: "회원권 증정",
    personal: "수강권 증정",
    group: "수강권 증정",
    class: "수강권 증정",
  };

  /* 내 신규/재등록 구분으로 '살 수 있는 상품'만 내려준다 (웹 판매 페이지와 같은 기준).
     🚨 2026-11-30 사고: 앱이 상품 이름에 '재등록'이 들어간 것만 골라 보여줘서,
        처음 가입한 신규 회원(김성민)에게 재등록 가격 상품이 뜨고 결제 단계에서 막혔다.
        구분은 주문 생성 때와 같은 shopRegistrationType(유료 결제 1건↑=재등록)을 쓴다. */
  const regType = await shopRegistrationType(ctx.centerId, ctx.memberId);

  const products = ((data ?? []) as unknown as SellableProduct[])
    .filter(isOnlineSellable)
    .filter((p) => eligibilityError(p, regType) === null)
    .map((p) => ({
      id: p.id,
      type: p.type,
      billingMode: p.billing_mode,
      name: p.name,
      description: p.description,
      priceWon: p.price_won,
      vatIncluded: p.vat_included,
      durationValue: p.duration_value,
      durationUnit: p.duration_unit,
      totalSessions: p.total_sessions,
      sessionMinutes: p.session_minutes,
      mileageEarn: p.mileage_earn,
      // any(누구나) | new(신규 전용) | rejoin(재등록 전용)
      eligibility: p.online_eligibility || "any",
      // 함께 증정되는 구성품(0원) 안내 라벨
      freebies: Array.isArray(p.components)
        ? p.components
            .filter((c) => c && c.type && (Number(c.price_won) || 0) === 0)
            .map((c) => FREEBIE_LABEL[String(c.type)] ?? `${c.name ?? ""} 증정`)
        : [],
    }));

  return NextResponse.json({
    products,
    registrationType: regType,
    /* 결제는 앱이 아니라 웹 결제 페이지가 띄운다(앱은 payUrl 을 브라우저로 열 뿐).
       이 블록은 참고용이지만, 쓰는 PG 와 어긋나 있으면 나중에 읽는 쪽이 속는다. */
    payment: {
      provider: memberPgProvider(),
      impCode: portoneImpCode(),
      channelKey: portoneChannelKey(),
      live: memberPgProvider() === "toss" ? tossIsLive() : portoneIsLive(),
    },
  });
}
