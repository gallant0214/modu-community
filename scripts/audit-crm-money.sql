-- CRM 금액 정합성 점검 (조회 전용 — 아무것도 바꾸지 않는다)
-- 실행: set -a; source .env.local; set +a; psql "$DATABASE_URL" -f scripts/audit-crm-money.sql
--
-- 왜: 2026-12-02 회당 수업료 이중 할인 사고. 수업료 기준(price_won)과 실제 결제 기록(crm_payments)이
--     어긋나면 급여·정산이 틀어진다. 결과가 0행이면 정상.
--
-- 규칙: 수강권 price_won = 할인 후 실결제액 = 결제 기록 합(마일리지 쓴 건은 결제+마일리지일 수 있음).

\echo '① 수강권 금액(price_won) ≠ 결제 기록 합 — 수업료 기준이 실제 결제와 다름'
select p.id pass_id, m.name, p.lesson_kind, p.price_won, p.discount_won, p.mileage_used,
       pay.paid, p.vat_included, p.issued_at
from crm_passes p
join crm_members m on m.id = p.member_id
join lateral (
  select sum(amount_won) paid from crm_payments
  where pass_id = p.id and status in ('completed','refunded')
) pay on true
where p.status <> 'deleted'
  -- 8/25 이전 BROJ 이관분은 결제 여러 건이 수강권 하나에 묶여 들어온 경우가 많아(28건, 12-02 확인) 제외
  and p.issued_at >= '2026-08-25'
  and pay.paid is not null
  and p.price_won <> pay.paid
  and p.price_won <> pay.paid + p.mileage_used
order by p.issued_at desc;

\echo '② 결제 기록이 없는 유료 수강권 (payment_status=paid 인데 결제행 없음)'
select p.id pass_id, m.name, p.lesson_kind, p.price_won, p.issued_at
from crm_passes p
join crm_members m on m.id = p.member_id
where p.status <> 'deleted' and p.price_won > 0 and p.payment_status = 'paid'
  and p.issued_at >= '2026-08-25'
  and not exists (select 1 from crm_payments x where x.pass_id = p.id)
order by p.issued_at desc;

\echo '③ 할인이 정가보다 큰데 금액이 0 이 아닌 이상치 (할인 입력 실수 의심)'
select p.id pass_id, m.name, p.price_won, p.discount_won
from crm_passes p join crm_members m on m.id = p.member_id
where p.status <> 'deleted' and p.discount_won > 0 and p.price_won > 0
  and p.discount_won > p.price_won
order by p.id desc;
