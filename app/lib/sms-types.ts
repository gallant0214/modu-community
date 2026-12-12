/** 문자 발송 결과 — 솔라피·SENS 공통 형태 */
export interface SmsSendResult {
  ok: boolean;
  total: number;
  success: number;
  failed: number;
  message: string;
  /** 예약 취소용 식별자 — 솔라피 groupId / SENS requestId 들(쉼표로 이음) */
  groupId?: string;
}
