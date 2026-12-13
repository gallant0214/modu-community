/** 문자 발송 결과 — 솔라피·SENS 공통 형태 */
export interface SmsSendResult {
  ok: boolean;
  total: number;
  success: number;
  failed: number;
  message: string;
  /** 예약 취소용 식별자 — 솔라피 groupId / SENS requestId 들(쉼표로 이음) */
  groupId?: string;
  /**
   * 접수에 실패한 수신번호(숫자만). 여러 명에게 한 번에 보낼 때 '누가 실패했는지' 가릴 수 있게 한다.
   * 일부만 실패했는데 이 값이 비어 있으면 사업자가 번호를 알려주지 않은 것 → 호출부는 전부 실패로 본다.
   */
  failedTo?: string[];
}
