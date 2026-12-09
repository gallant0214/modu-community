/**
 * 수강권 이름(lesson_kind) 정리.
 * 발급 화면은 상품명 뒤에 "(10회)"·"(3개월)" 을 붙이는데, 상품명에 이미 같은 꼬리가 있으면
 * "주 1회 PT(10회)(10회)" 처럼 두 번 붙는다. 끝에 똑같은 괄호가 연달아 붙은 것만 하나로 줄인다.
 */
export function normalizePassName(raw: string): string {
  return raw.trim().replace(/(\([^()]+\))(?:\s*\1)+$/, "$1");
}
