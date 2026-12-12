-- 회원권별 '1일 출석 가능 횟수' 개별 설정.
--   NULL = 상품관리의 '일일 입장 가능 횟수'를 그대로 따른다(기본).
--   0    = 무제한,  N>=1 = 하루 N회.
-- 회원 상세 → 결제 상세 → 수정에서 이 회원의 이 회원권에만 바꿀 수 있다.
alter table crm_memberships
  add column if not exists daily_check_in_limit integer
  check (daily_check_in_limit is null or daily_check_in_limit >= 0);
