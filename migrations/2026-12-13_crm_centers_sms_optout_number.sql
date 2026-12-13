-- 센터별 무료수신거부 번호(광고 문자 하단 '무료수신거부 080-…').
-- 문자 전송 화면 [+ 무료수신거부 번호] 버튼이 이 값을 붙인다. 비어 있으면 발신번호로 대신한다.
-- 수정 권한 = 직급권한 messages.optout_edit (기본: 대표·관리자).
alter table crm_centers add column if not exists sms_optout_number text;

-- 스페셜바디 범어점(center 1) — 2026-12-13 사용자 지정
update crm_centers set sms_optout_number = '080-870-1966' where id = 1;
