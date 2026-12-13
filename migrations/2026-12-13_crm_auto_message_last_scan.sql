-- 자동 메세지 '오늘 발송을 끝냈는지' 표시 (2026-11-30 사고 대책).
--   그날 '쿠폰 만료' 안내 393건을 보내다 크론이 5분 제한에 걸려, 뒤 순서였던
--   '출석일수 기준 쿠폰 전송'이 실행되지 않았다(대상 2명 쿠폰 누락).
--   크론(/api/cron/crm-auto-messages)이 시각 지정 발송을 끝낼 때마다 그날 날짜(KST)를 적고,
--   다음 시간 실행은 이 값이 오늘이 아닌 설정을 '미완료'로 보고 이어서 보낸다.
alter table crm_auto_message_settings
  add column if not exists last_scan_ymd date;

-- 컬럼을 넣는 날은 이미 그날 발송이 끝난 상태 → 오늘 날짜로 채워 '이어 보내기'가 헛돌지 않게 한다.
update crm_auto_message_settings
   set last_scan_ymd = (now() at time zone 'Asia/Seoul')::date
 where last_scan_ymd is null;
