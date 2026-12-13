import { afterEach, describe, expect, it } from "vitest";
import { stripUnsupportedForSens } from "../app/lib/sens";
import { smsMinScheduleLeadMs, smsProvider } from "../app/lib/sms-provider";

describe("SENS 이모지 걸러내기 (EUC-KR 미지원 문자가 있으면 문자 전체가 발송 실패)", () => {
  it("이모지는 지우고 한글·숫자·문장부호는 그대로", () => {
    expect(stripUnsupportedForSens("결제가 완료됐어요 🎉")).toBe("결제가 완료됐어요 ");
    expect(stripUnsupportedForSens("🎁 쿠폰 10,000원 (~12.31)")).toBe(" 쿠폰 10,000원 (~12.31)");
  });

  it("결합형 이모지(피부색·ZWJ·변형 선택자)도 흔적 없이", () => {
    expect(stripUnsupportedForSens("좋아요👍🏻 가족👨‍👩‍👧 체크✅️")).toBe("좋아요 가족 체크");
  });

  it("EUC-KR 에 있는 기호는 남긴다", () => {
    expect(stripUnsupportedForSens("★이벤트★ ※안내 ☎053-755-4455 ♥")).toBe("★이벤트★ ※안내 ☎053-755-4455 ♥");
  });

  it("▶◀ 는 이모지로도 분류되지만 EUC-KR 글자라 남긴다 (쿠폰 안내 '▶ 쿠폰명')", () => {
    expect(stripUnsupportedForSens("▶ 재등록 20% 할인권\n◀ 이전")).toBe("▶ 재등록 20% 할인권\n◀ 이전");
  });

  it("줄바꿈은 유지하고 이모지 지운 줄 끝 공백만 정리", () => {
    expect(stripUnsupportedForSens("첫 줄 🎉\n둘째 줄")).toBe("첫 줄\n둘째 줄");
  });
});

describe("문자 사업자 전환 (SMS_PROVIDER)", () => {
  const prev = process.env.SMS_PROVIDER;
  afterEach(() => {
    if (prev === undefined) delete process.env.SMS_PROVIDER;
    else process.env.SMS_PROVIDER = prev;
  });

  it("설정 없으면 솔라피(지금 운영 그대로)", () => {
    delete process.env.SMS_PROVIDER;
    expect(smsProvider()).toBe("solapi");
    expect(smsMinScheduleLeadMs()).toBe(5 * 60_000);
  });

  it("sens 면 SENS, 예약 최소 10분", () => {
    process.env.SMS_PROVIDER = " SENS ";
    expect(smsProvider()).toBe("sens");
    expect(smsMinScheduleLeadMs()).toBe(10 * 60_000);
  });

  it("오타는 솔라피로(엉뚱한 값이 발송을 멈추지 않게)", () => {
    process.env.SMS_PROVIDER = "sns";
    expect(smsProvider()).toBe("solapi");
  });
});
