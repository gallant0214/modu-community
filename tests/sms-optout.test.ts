import { describe, expect, it } from "vitest";
import { applySmsOptout, isAdSmsText, willAppendSmsOptout } from "@/app/lib/sms-optout";

const N = "080-870-1966";

describe("광고 문자 무료수신거부 번호 자동 첨부", () => {
  it("(광고) 표기가 있으면 맨 아래에 번호를 붙인다", () => {
    expect(applySmsOptout("(광고) 스페셜바디 이벤트\n20% 할인  ", N)).toBe(
      "(광고) 스페셜바디 이벤트\n20% 할인\n무료수신거부 080-870-1966"
    );
  });
  it("제목에만 (광고) 가 있어도 붙인다", () => {
    expect(applySmsOptout("20% 할인", N, "(광고) 이벤트")).toBe("20% 할인\n무료수신거부 080-870-1966");
  });
  it("이미 무료수신거부 문구가 있으면 그대로 둔다", () => {
    const t = "(광고) 이벤트\n무료수신거부 080-000-0000";
    expect(applySmsOptout(t, N)).toBe(t);
    expect(willAppendSmsOptout(t, N)).toBe(false);
  });
  it("광고가 아닌 문자·번호 없는 센터는 건드리지 않는다", () => {
    expect(applySmsOptout("내일 수업 10시입니다", N)).toBe("내일 수업 10시입니다");
    expect(applySmsOptout("(광고) 이벤트", null)).toBe("(광고) 이벤트");
    expect(isAdSmsText("광고 문의 환영")).toBe(false);
  });
  it("두 번 적용해도 한 번만 붙는다", () => {
    const once = applySmsOptout("(광고) 이벤트", N);
    expect(applySmsOptout(once, N)).toBe(once);
  });
});
