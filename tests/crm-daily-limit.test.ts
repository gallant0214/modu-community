/**
 * 회원권별 '1일 출석 가능 횟수' — 개별 설정 > 상품 설정 > 기본 1회.
 * 출석 판정(runCheckIn)과 결제 상세 화면이 같은 함수를 쓴다.
 */
import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { effectiveDailyLimit } from "@/app/lib/crm-checkin";

const products = new Map<string, number>([
  ["3개월(신규)", 1],
  ["자유이용권", 0],
]);

describe("effectiveDailyLimit", () => {
  it("개별 설정이 없으면 상품 설정을 따른다(이름 공백 무시)", () => {
    expect(effectiveDailyLimit("3개월 (신규)", null, products)).toBe(1);
    expect(effectiveDailyLimit("자유 이용권", undefined, products)).toBe(0);
  });
  it("상품을 못 찾으면 기본 1회", () => {
    expect(effectiveDailyLimit("없는 상품", null, products)).toBe(1);
  });
  it("개별 설정이 있으면 상품 설정보다 우선한다", () => {
    expect(effectiveDailyLimit("3개월 (신규)", 2, products)).toBe(2);
    expect(effectiveDailyLimit("3개월 (신규)", 0, products)).toBe(0); // 무제한
    expect(effectiveDailyLimit("자유이용권", 1, products)).toBe(1); // 무제한 상품을 1회로 조임
  });
});
