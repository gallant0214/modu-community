/**
 * Google AdSense 설정 (2026-11-30 승인).
 * 광고는 **홈 화면(/) 좌우 세로 광고 2개만** — CRM·결제·가입·키오스크 등 업무 화면에는 넣지 않는다.
 * 스크립트도 홈 화면 컴포넌트에서만 불러온다(layout 전역 삽입 금지).
 *
 * 슬롯 번호는 애드센스 → 광고 → 광고 단위 기준 → 디스플레이 광고(세로형)에서 만든 data-ad-slot 값.
 * 비어 있으면 광고 자리를 아예 그리지 않는다.
 */
export const ADSENSE_CLIENT = "ca-pub-8524743081350160";

export const HOME_SIDE_AD_SLOTS = {
  left: "",
  right: "",
};
