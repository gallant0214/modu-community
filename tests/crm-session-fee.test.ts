/**
 * 강사 회당 수업료(perSessionFee) — 실제 사고 사례로 고정한다.
 *
 * 2026-12-02 사고: price_won 은 이미 '할인 후 실결제액'인데 할인(discount_won)을 한 번 더 빼서
 * 할인 기록이 있는 수강권 24건의 강사 수업료가 적게 계산됐다(GPT 급여 검증에서 발견).
 * 이 테스트가 깨지면 급여가 틀어진다 — 기대값을 고치지 말고 계산을 고칠 것.
 */
import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { perSessionFee } from "@/app/lib/crm-commission";

describe("perSessionFee — 기준 = 실결제액(price_won), 할인은 다시 빼지 않는다", () => {
  it("문호준: 카드 825,000(부가세 포함, 할인 55,000 기록) 10회 → 75,000", () => {
    expect(
      perSessionFee({ price_won: 825_000, discount_won: 55_000, vat_included: true, total_sessions: 10 }),
    ).toBe(75_000);
  });

  it("문호준: 카드 770,000(부가세 포함, 할인 110,000 기록) 10회 → 70,000", () => {
    expect(
      perSessionFee({ price_won: 770_000, discount_won: 110_000, vat_included: true, total_sessions: 10 }),
    ).toBe(70_000);
  });

  it("이태희: 이체 1,800,000(부가세 없음, 할인 510,000 기록) 30회 → 60,000", () => {
    expect(
      perSessionFee({ price_won: 1_800_000, discount_won: 510_000, vat_included: false, total_sessions: 30 }),
    ).toBe(60_000);
  });

  it("부가세 포함이면 ÷1.1: 1,800,000 30회 → 54,545", () => {
    expect(perSessionFee({ price_won: 1_800_000, discount_won: 0, vat_included: true, total_sessions: 30 })).toBe(54_545);
  });

  it("할인액을 바꿔도 회당 금액은 그대로다(할인은 기록용)", () => {
    const base = { price_won: 660_000, vat_included: true, total_sessions: 10 };
    expect(perSessionFee({ ...base, discount_won: 0 })).toBe(perSessionFee({ ...base, discount_won: 330_000 }));
  });

  it("회당 금액 × 총횟수 ≈ 실결제액(부가세 제외) — 횟수만큼의 반올림 오차 안", () => {
    const cases = [
      { price_won: 2_100_000, discount_won: 540_000, vat_included: true, total_sessions: 30 },
      { price_won: 1_650_000, discount_won: 990_000, vat_included: false, total_sessions: 30 },
      { price_won: 880_000, discount_won: 110_000, vat_included: true, total_sessions: 10 },
    ];
    for (const c of cases) {
      const exVat = c.vat_included ? c.price_won / 1.1 : c.price_won;
      expect(Math.abs(perSessionFee(c) * c.total_sessions - exVat)).toBeLessThanOrEqual(c.total_sessions);
    }
  });

  it("0원(서비스) 수강권 → 0, 총횟수 0 → 전액", () => {
    expect(perSessionFee({ price_won: 0, discount_won: 990_000, vat_included: true, total_sessions: 10 })).toBe(0);
    expect(perSessionFee({ price_won: 500_000, discount_won: 0, vat_included: false, total_sessions: 0 })).toBe(500_000);
  });
});
