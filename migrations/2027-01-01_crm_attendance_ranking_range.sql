-- 대시보드 출석 순위를 '선택한 달·기간'으로도 볼 수 있게 기간을 받는 함수 추가.
-- 기존 crm_member_attendance_ranking(이번 달 고정, 회원앱 홈과 공용)은 그대로 둔다.
create or replace function public.crm_member_attendance_ranking_range(
  p_center_id bigint,
  p_from date,
  p_to_excl date
)
returns table(rank bigint, member_id bigint, name text, days integer)
language sql
stable
as $function$
  with daily as (
    select a.member_id, (a.checked_in_at at time zone 'Asia/Seoul')::date as d
    from crm_attendances a
    where a.center_id = p_center_id
      and a.checked_in_at >= (p_from::timestamp at time zone 'Asia/Seoul')
      and a.checked_in_at < (p_to_excl::timestamp at time zone 'Asia/Seoul')
    group by a.member_id, (a.checked_in_at at time zone 'Asia/Seoul')::date
  ),
  counts as (
    select d.member_id, m.name, count(*)::int as days
    from daily d join crm_members m on m.id = d.member_id and m.center_id = p_center_id and m.status = 'active'
    group by d.member_id, m.name
  )
  select rank() over (order by days desc) as rank, member_id, name, days
  from counts
  order by days desc, name asc
$function$;
