-- 문자 예약 발송 — 솔라피 예약(scheduledDate)으로 접수하고, 기록에 예약 시각·취소를 남긴다
ALTER TABLE crm_sms_logs
  ADD COLUMN IF NOT EXISTS scheduled_at timestamptz,
  ADD COLUMN IF NOT EXISTS canceled_at timestamptz,
  ADD COLUMN IF NOT EXISTS canceled_by_uid text;
