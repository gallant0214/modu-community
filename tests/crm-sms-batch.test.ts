import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 자동 메세지 문자 묶음 발송 (sendCrmSmsBatch).
 * 2026-11-30 쿠폰 393장이 한꺼번에 만료된 날, 안내 문자를 한 건씩(건당 0.5초) 보내다 크론이 5분 제한에 걸려
 * 뒤 순서였던 '출석일수 쿠폰 전송'이 빠졌다 → 요청 횟수가 건수만큼 늘지 않는지 고정한다.
 */
const sendEach = vi.fn();
const logInsert = vi.fn(async () => ({ error: null }));

vi.mock("@/app/lib/supabase", () => ({
  supabase: { from: () => ({ insert: logInsert }) },
}));
vi.mock("@/app/lib/sms-provider", () => ({
  smsConfigured: () => true,
  smsSend: vi.fn(),
  smsSendEach: (...a: unknown[]) => sendEach(...a),
  inferMsgType: (m: string) => (m.length > 45 ? "LMS" : "SMS"),
  normalizePhone: (p: string) => (p ?? "").replace(/\D/g, ""),
}));

import { sendCrmSmsBatch } from "@/app/lib/crm-sms";

const okResult = (n: number) => ({ ok: true, total: n, success: n, failed: 0, message: "발송 접수 완료", groupId: "G1" });

beforeEach(() => {
  sendEach.mockReset();
  logInsert.mockClear();
});

describe("sendCrmSmsBatch", () => {
  it("회원마다 문구가 달라도 393건을 4번의 요청으로 보낸다(예전엔 393번)", async () => {
    sendEach.mockImplementation(async (o: { items: unknown[] }) => okResult(o.items.length));
    const groups = Array.from({ length: 393 }, (_, i) => ({
      receivers: [`010-0000-${String(i).padStart(4, "0")}`],
      msg: `회원${i}님 쿠폰이 만료됐어요`,
      autoTriggerKey: "coupon_expired",
    }));
    const rs = await sendCrmSmsBatch({ centerId: 1, uid: "cron", groups, title: "센터", tag: "자동메세지" });
    expect(sendEach).toHaveBeenCalledTimes(4);
    expect(rs).toHaveLength(393);
    expect(rs.every((r) => r.ok && r.sent === 1)).toBe(true);
    // 로그는 예전처럼 문구마다 한 줄 — 다만 INSERT 는 몰아서(200줄씩)
    expect(logInsert).toHaveBeenCalledTimes(2);
    const first = (logInsert.mock.calls[0] as unknown as [Record<string, unknown>[]])[0];
    expect(first).toHaveLength(200);
    expect(first[0]).toMatchObject({
      center_id: 1,
      receivers: "01000000000",
      receiver_cnt: 1,
      msg: "회원0님 쿠폰이 만료됐어요",
      title: "[자동메세지] 센터",
      result_code: 1,
      success_cnt: 1,
      error_cnt: 0,
      sent_by_uid: "cron",
      auto_trigger_key: "coupon_expired",
    });
  });

  it("일부 번호만 실패하면 그 문구만 실패로 돌려준다", async () => {
    sendEach.mockResolvedValue({
      ok: false,
      total: 3,
      success: 2,
      failed: 1,
      message: "수신번호 오류",
      groupId: "G2",
      failedTo: ["01022222222"],
    });
    const rs = await sendCrmSmsBatch({
      centerId: 1,
      uid: "cron",
      groups: [
        { receivers: ["010-1111-1111"], msg: "A" },
        { receivers: ["010-2222-2222"], msg: "B" },
        { receivers: ["010-3333-3333"], msg: "C" },
      ],
    });
    expect(rs.map((r) => r.ok)).toEqual([true, false, true]);
    expect(rs[1]).toMatchObject({ sent: 0, failed: 1, message: "수신번호 오류" });
  });

  it("실패했는데 어느 번호인지 모르면 그 요청은 전부 실패로 본다(보냈다고 적지 않는다)", async () => {
    sendEach.mockResolvedValue({ ok: false, total: 2, success: 0, failed: 2, message: "잔액 부족" });
    const rs = await sendCrmSmsBatch({
      centerId: 1,
      uid: "cron",
      groups: [
        { receivers: ["01011111111"], msg: "A" },
        { receivers: ["01022222222"], msg: "B" },
      ],
    });
    expect(rs.every((r) => !r.ok && r.failed === 1 && r.message === "잔액 부족")).toBe(true);
  });

  it("문자 서버 통신이 끊겨도 예외를 던지지 않고 실패로 돌려준다", async () => {
    sendEach.mockRejectedValue(new Error("fetch failed"));
    const rs = await sendCrmSmsBatch({ centerId: 1, uid: "cron", groups: [{ receivers: ["01011111111"], msg: "A" }] });
    expect(rs[0]).toMatchObject({ ok: false, sent: 0, failed: 1, message: "fetch failed" });
  });

  it("같은 문구의 같은 번호는 한 번만 보내고, 번호·내용이 없는 묶음은 요청에 넣지 않는다", async () => {
    sendEach.mockImplementation(async (o: { items: unknown[] }) => okResult(o.items.length));
    const rs = await sendCrmSmsBatch({
      centerId: 1,
      uid: "cron",
      groups: [
        { receivers: ["010-1111-1111", "01011111111"], msg: "A" },
        { receivers: [], msg: "B" },
        { receivers: ["01033333333"], msg: "  " },
      ],
    });
    expect(sendEach).toHaveBeenCalledTimes(1);
    expect((sendEach.mock.calls[0][0] as { items: unknown[] }).items).toEqual([{ to: "01011111111", text: "A" }]);
    expect(rs[0]).toMatchObject({ ok: true, sent: 1 });
    expect(rs[1]).toMatchObject({ ok: false, message: "수신번호가 없습니다" });
    expect(rs[2]).toMatchObject({ ok: false, message: "내용이 비어 있습니다" });
  });

  it("문자 허용 센터가 아니면 한 건도 보내지 않는다", async () => {
    const rs = await sendCrmSmsBatch({ centerId: 2, uid: "cron", groups: [{ receivers: ["01011111111"], msg: "A" }] });
    expect(sendEach).not.toHaveBeenCalled();
    expect(rs[0].ok).toBe(false);
  });
});
