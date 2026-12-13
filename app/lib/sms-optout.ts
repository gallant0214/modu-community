/**
 * 광고 문자 무료수신거부 번호 자동 첨부 — 화면(예상 요금·안내)과 서버(실제 발송)가 같은 규칙을 쓴다.
 *
 * 규칙: 내용이나 제목에 '(광고)' 표기가 있으면 광고 문자로 보고,
 *       내용에 '무료수신거부'가 없을 때 맨 아래에 `무료수신거부 080-…` 한 줄을 붙인다.
 * 번호는 센터별(crm_centers.sms_optout_number). 번호가 없으면 아무것도 붙이지 않는다.
 */
export function isAdSmsText(text: string, title?: string | null): boolean {
  return /\(\s*광고\s*\)/.test(`${title ?? ""}\n${text ?? ""}`);
}

/** 광고 문자인데 수신거부 문구가 빠져 있으면 붙인 내용을, 아니면 원문 그대로 돌려준다 */
export function applySmsOptout(text: string, optoutNumber: string | null | undefined, title?: string | null): string {
  const t = text ?? "";
  if (!optoutNumber || !isAdSmsText(t, title) || t.includes("무료수신거부")) return t;
  return `${t.replace(/\s+$/, "")}\n무료수신거부 ${optoutNumber}`;
}

/** 이 내용으로 보내면 수신거부 번호가 자동으로 붙는가(화면 안내용) */
export function willAppendSmsOptout(text: string, optoutNumber: string | null | undefined, title?: string | null): boolean {
  return applySmsOptout(text, optoutNumber, title) !== (text ?? "");
}
