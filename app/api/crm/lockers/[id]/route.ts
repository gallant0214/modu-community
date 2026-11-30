import { errDetail } from "@/app/lib/api-error";
import { NextResponse } from "next/server";
import { supabase } from "@/app/lib/supabase";
import { requireCrmContext, isCrmError } from "@/app/lib/crm-auth";
import { ctxHasPermission } from "@/app/lib/crm-permissions";
import { lockerQuotaFor } from "@/app/lib/crm-locker-quota";
import { looksLikeLockerRental } from "@/app/lib/crm-locker-sync";

export const dynamic = "force-dynamic";

/**
 * GET /api/crm/lockers/[id] — 이 락커를 쓰는 회원의 **락커 상품(대여권)** 종료일.
 * 락커관리에서 만료일을 손으로 고치기 전 "락커상품이 ○월 ○일에 종료되는 회원" 경고에 쓴다.
 *
 * 어떤 대여권인가: 환불·삭제되지 않은 락커 대여권 중 **아직 끝나지 않은(종료일 ≥ 오늘)** 것.
 *   이 자리 라벨('구역 N번')이 메모에 있는 대여권을 우선, 없으면 회원의 다른 락커 대여권.
 *   (락커 시작일 기준으로 거르면 몇 년째 쓰는 자리에서 2024년에 끝난 옛 상품이 잡혔다)
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireCrmContext(request);
  if (isCrmError(ctx)) return ctx;
  if (!(await ctxHasPermission(ctx, "lockers.edit"))) {
    return NextResponse.json({ error: "락커를 변경할 권한이 없습니다" }, { status: 403 });
  }
  const { id } = await params;
  const lockerId = Number(id);
  if (!lockerId) return NextResponse.json({ error: "잘못된 요청" }, { status: 400 });

  const { data: locker } = await supabase
    .from("crm_lockers")
    .select("id, zone_id, number, state, assigned_member_id")
    .eq("id", lockerId)
    .eq("center_id", ctx.centerId)
    .maybeSingle();
  if (!locker) return NextResponse.json({ error: "락커를 찾을 수 없습니다" }, { status: 404 });
  if (locker.state !== "assigned" || !locker.assigned_member_id) {
    return NextResponse.json({ locker_product: null });
  }

  const { data: zone } = await supabase
    .from("crm_locker_zones")
    .select("name")
    .eq("id", locker.zone_id)
    .maybeSingle();
  const label = `${(zone as { name: string } | null)?.name ?? ""} ${locker.number}번`.trim();

  const todayKst = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  const { data: rentals } = await supabase
    .from("crm_rentals")
    .select("id, item_name, memo, start_date, expires_at, status")
    .eq("center_id", ctx.centerId)
    .eq("member_id", locker.assigned_member_id)
    .in("status", ["valid", "expired"])
    .gte("expires_at", todayKst)
    .order("expires_at", { ascending: false });
  const lockerRentals = ((rentals ?? []) as {
    id: number;
    item_name: string | null;
    memo: string | null;
    expires_at: string | null;
  }[]).filter(
    (r) => looksLikeLockerRental(r.item_name, r.memo) || (r.item_name ?? "").includes("락커")
  );
  const pick =
    lockerRentals.find((r) => (r.memo ?? "").includes(label)) ?? lockerRentals[0] ?? null;
  return NextResponse.json({
    locker_product: pick
      ? { rental_id: pick.id, item_name: pick.item_name, expires_at: pick.expires_at }
      : null,
  });
}

/**
 * PATCH /api/crm/lockers/[id]
 *   action 별 분기 (모든 락커 액션이 여기로):
 *     - assign  : body { member_id, start_date, expires_at, password?, memo? }
 *     - return  : 회수 (회원·날짜·비밀번호 모두 비우고 unassigned)
 *     - update  : { password?, memo?, expires_at? } 부분 수정
 *     - broken  : 고장 처리
 *     - repaired: 고장 해제 → unassigned
 *
 * 모든 액션은 history 에도 기록.
 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireCrmContext(request);
  if (isCrmError(ctx)) return ctx;

  const { id } = await params;
  const lockerId = Number(id);
  if (!lockerId) return NextResponse.json({ error: "잘못된 요청" }, { status: 400 });
  if (!(await ctxHasPermission(ctx, "lockers.edit"))) {
    return NextResponse.json({ error: "락커를 변경할 권한이 없습니다" }, { status: 403 });
  }

  let body: {
    action?: "assign" | "return" | "update" | "broken" | "repaired" | "move";
    member_id?: number;
    start_date?: string;
    expires_at?: string;
    password?: string;
    memo?: string;
    note?: string;
    to_locker_id?: number;
    /** move 시 두 락커의 비밀번호를 서로 교환할지. true=교환, false/미지정=각 락커 비번 유지. */
    swap_password?: boolean;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "잘못된 요청" }, { status: 400 });
  }

  // 락커 조회 (password/memo 포함 — 수정 diff 용)
  const { data: locker } = await supabase
    .from("crm_lockers")
    .select(
      "id, center_id, zone_id, number, state, assigned_member_id, start_date, expires_at, password, memo"
    )
    .eq("id", lockerId)
    .eq("center_id", ctx.centerId)
    .maybeSingle();

  if (!locker) {
    return NextResponse.json({ error: "락커를 찾을 수 없습니다" }, { status: 404 });
  }

  const action = body.action;
  const updates: Record<string, unknown> = {};
  const history: Record<string, unknown> = {
    center_id: ctx.centerId,
    locker_id: lockerId,
    zone_id: locker.zone_id,
    number: locker.number,
    actor_uid: ctx.uid,
  };

  if (action === "assign") {
    if (locker.state === "broken") {
      return NextResponse.json({ error: "고장 처리된 락커입니다" }, { status: 400 });
    }
    const memberId = Number(body.member_id);
    if (!memberId) return NextResponse.json({ error: "회원을 선택해 주세요" }, { status: 400 });
    if (!body.start_date || !body.expires_at) {
      return NextResponse.json({ error: "시작일과 만료일을 입력해 주세요" }, { status: 400 });
    }

    const { data: member } = await supabase
      .from("crm_members")
      .select("id, name")
      .eq("id", memberId)
      .eq("center_id", ctx.centerId)
      .maybeSingle();
    if (!member) return NextResponse.json({ error: "회원을 찾을 수 없습니다" }, { status: 404 });

    // 같은 회원에게 이어붙이기(연장) 재배정이면 시작일은 '원래 시작일' 그대로 유지하고
    // 만료일만 갱신한다. (이어붙이기마다 start_date 가 새 기간 시작일로 밀리는 문제 방지)
    const sameMemberRenewal =
      locker.state === "assigned" && locker.assigned_member_id === memberId && !!locker.start_date;
    const keptStart = sameMemberRenewal ? (locker.start_date as string) : body.start_date;

    // 🚨 락커 이용권 수 = 배정 가능 수. 같은 락커 연장은 수가 늘지 않으므로 검사 제외.
    //    (자리 변경은 '이동' 을 써야 한다 — 이동은 수가 늘지 않아 검사하지 않음)
    if (!sameMemberRenewal) {
      const quota = await lockerQuotaFor(ctx.centerId, memberId);
      if (!quota.canAssign) {
        return NextResponse.json(
          {
            error:
              quota.rentals === 0
                ? `${member.name} 회원은 유효한 락커 이용권이 없어요. 락커 이용권을 먼저 발급해 주세요.`
                : `락커 이용권 ${quota.rentals}개를 이미 모두 사용 중이에요(배정 ${quota.assigned}개). 자리를 바꾸려면 '이동'을 사용하고, 추가 배정은 이용권을 더 발급한 뒤에 가능해요.`,
          },
          { status: 400 }
        );
      }
    }

    updates.state = "assigned";
    updates.assigned_member_id = memberId;
    updates.start_date = keptStart;
    updates.expires_at = body.expires_at;
    if (body.password !== undefined) updates.password = body.password || null;
    if (body.memo !== undefined) updates.memo = body.memo || null;

    history.action = "assign";
    history.member_id = memberId;
    history.member_name = member.name;
    history.start_date = keptStart;
    history.expires_at = body.expires_at;
    history.note = body.note ?? null;
    // 배정 시 비밀번호 기록 — 자리에 원래 걸려 있던 값과 비교해 '설정/변경/유지' 가 보이게.
    //   (예전엔 항상 '없음 → 새 값' 으로 남겨 원래 비밀번호가 기록에서 사라졌다)
    {
      const prevPw = locker.password ?? null;
      const nextPw = body.password !== undefined ? body.password || null : prevPw;
      if (prevPw !== nextPw || nextPw) {
        history.changes = { password: { from: prevPw, to: nextPw } };
      }
    }
  } else if (action === "return") {
    if (locker.state !== "assigned") {
      return NextResponse.json({ error: "배정된 락커만 회수할 수 있습니다" }, { status: 400 });
    }
    // history 용 회원 이름 캐싱
    let memberName: string | null = null;
    if (locker.assigned_member_id) {
      const { data: m } = await supabase
        .from("crm_members")
        .select("name")
        .eq("id", locker.assigned_member_id)
        .maybeSingle();
      memberName = m?.name ?? null;
    }

    // 🚨 잔여 기간이 남은 락커를 회수하면, 회원의 락커 이용권을 '미배정 대여권'으로 보존한다.
    //    (물리 자리만 반납하고 남은 기간은 유지 → 회원 상세에 '미배정 락커'로 계속 표시, 재배정 가능)
    //    이미 유효한 락커 대여권이 있으면(그게 미배정으로 표시됨) 중복 생성하지 않는다.
    const todayKst = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
    if (locker.assigned_member_id && locker.expires_at && locker.expires_at >= todayKst) {
      const { data: valids } = await supabase
        .from("crm_rentals")
        .select("id, item_name, memo")
        .eq("center_id", ctx.centerId)
        .eq("member_id", locker.assigned_member_id)
        .eq("status", "valid")
        .gte("expires_at", todayKst);
      const isLockerRental = (r: { item_name?: string | null; memo?: string | null }) =>
        /^(락커|상가)/.test((r.item_name ?? "").trim()) ||
        (r.memo ?? "").includes("락커") ||
        /\d+번/.test(r.memo ?? "");
      const hasLockerRental = (valids ?? []).some(isLockerRental);
      if (!hasLockerRental) {
        await supabase.from("crm_rentals").insert({
          center_id: ctx.centerId,
          member_id: locker.assigned_member_id,
          item_name: "락커 이용권 (미배정)",
          price_won: 0,
          start_date: locker.start_date || todayKst,
          expires_at: locker.expires_at,
          status: "valid",
          memo: "미배정 (락커 회수 시 잔여 이용권 보존)",
        } as never);
      }
    }

    updates.state = "unassigned";
    updates.assigned_member_id = null;
    updates.start_date = null;
    updates.expires_at = null;
    updates.memo = null;
    // 🚨 비밀번호는 '자리'에 붙은 값이라 회수해도 지우지 않는다.
    //    (회수할 때마다 지우면 빈 락커를 다시 배정할 때 번호를 새로 적어야 해서 번거롭다.
    //     바꾸려면 락커 상세에서 직접 고치면 된다.)

    history.action = "return";
    history.member_id = locker.assigned_member_id;
    history.member_name = memberName;
    // 회수 기록 '만료된 날짜'용 — 회수하면 락커의 기간이 지워지므로 회수 직전 기간을 남긴다
    history.start_date = locker.start_date ?? null;
    history.expires_at = locker.expires_at ?? null;
    history.note = body.note ?? null;
  } else if (action === "update") {
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    if (body.password !== undefined) {
      const nextPw = body.password || null;
      if ((locker.password ?? null) !== nextPw) {
        changes.password = { from: locker.password ?? null, to: nextPw };
        updates.password = nextPw;
      }
    }
    if (body.memo !== undefined) {
      const nextMemo = body.memo || null;
      if ((locker.memo ?? null) !== nextMemo) {
        changes.memo = { from: locker.memo ?? null, to: nextMemo };
        updates.memo = nextMemo;
      }
    }
    if (body.expires_at !== undefined) {
      const nextExp = body.expires_at || null;
      if ((locker.expires_at ?? null) !== nextExp) {
        changes.expires_at = { from: locker.expires_at ?? null, to: nextExp };
        updates.expires_at = nextExp;
      }
    }
    if (body.start_date !== undefined) {
      const nextStart = body.start_date || null;
      if ((locker.start_date ?? null) !== nextStart) {
        changes.start_date = { from: locker.start_date ?? null, to: nextStart };
        updates.start_date = nextStart;
      }
    }
    if (Object.keys(updates).length === 0) {
      return NextResponse.json({ error: "변경할 항목이 없어요" }, { status: 400 });
    }
    history.action = "update";
    history.note = body.note ?? null;
    history.changes = changes;
  } else if (action === "move") {
    if (locker.state !== "assigned") {
      return NextResponse.json({ error: "배정된 락커만 이동할 수 있습니다" }, { status: 400 });
    }
    const toId = Number(body.to_locker_id);
    if (!toId) return NextResponse.json({ error: "이동할 락커를 선택해 주세요" }, { status: 400 });

    const { data: target } = await supabase
      .from("crm_lockers")
      .select("id, state, password, zone_id, number")
      .eq("id", toId)
      .eq("center_id", ctx.centerId)
      .maybeSingle();
    if (!target) return NextResponse.json({ error: "대상 락커를 찾을 수 없습니다" }, { status: 404 });
    if (target.state !== "unassigned") {
      return NextResponse.json({ error: "대상 락커가 비어있지 않습니다" }, { status: 400 });
    }

    // 대상 락커에 정보 복사
    const { data: fullSource } = await supabase
      .from("crm_lockers")
      .select("assigned_member_id, start_date, expires_at, password, memo")
      .eq("id", lockerId)
      .maybeSingle();
    if (!fullSource) {
      return NextResponse.json({ error: "원본 락커를 찾을 수 없습니다" }, { status: 500 });
    }

    // 비밀번호 처리:
    //   swap_password=true  → 두 락커의 비밀번호를 서로 교환(대상=원본비번, 원본=대상비번).
    //   그 외               → 각 물리 락커의 비밀번호를 그대로 유지(회원만 이동).
    const swap = body.swap_password === true;
    const targetNewPassword = swap ? fullSource.password : target.password;
    const sourceNewPassword = swap ? target.password : fullSource.password;

    const { error: moveErr } = await supabase
      .from("crm_lockers")
      .update({
        state: "assigned",
        assigned_member_id: fullSource.assigned_member_id,
        start_date: fullSource.start_date,
        expires_at: fullSource.expires_at,
        password: targetNewPassword,
        memo: fullSource.memo,
      } as never)
      .eq("id", toId);
    if (moveErr) {
      return NextResponse.json({ error: "이동 실패", detail: errDetail(moveErr) }, { status: 500 });
    }

    // 원본 락커 비우기 (비밀번호는 위 규칙에 따라 유지/교환)
    updates.state = "unassigned";
    updates.assigned_member_id = null;
    updates.start_date = null;
    updates.expires_at = null;
    updates.password = sourceNewPassword;
    updates.memo = null;

    // history: move 1건 (원본 락커 기준)
    let memberName: string | null = null;
    if (fullSource.assigned_member_id) {
      const { data: m } = await supabase
        .from("crm_members")
        .select("name")
        .eq("id", fullSource.assigned_member_id)
        .maybeSingle();
      memberName = m?.name ?? null;
    }
    // 기록에 '구역 N번' 으로 남기려고 두 자리의 구역 이름을 읽는다
    const { data: zoneRows } = await supabase
      .from("crm_locker_zones")
      .select("id, name")
      .in("id", Array.from(new Set([locker.zone_id, target.zone_id])));
    const zoneName = new Map(((zoneRows ?? []) as { id: number; name: string }[]).map((z) => [z.id, z.name]));
    const srcLabel = `${zoneName.get(locker.zone_id) ?? ""} ${locker.number}번`.trim();
    const dstLabel = `${zoneName.get(target.zone_id) ?? ""} ${target.number}번`.trim();

    history.action = "move";
    history.member_id = fullSource.assigned_member_id;
    history.member_name = memberName;
    history.start_date = fullSource.start_date;
    history.expires_at = fullSource.expires_at;
    history.note = body.note ?? `→ ${dstLabel}(으)로 이동`;
    // 비밀번호 교환으로 원본 자리 비밀번호가 바뀌었으면 기록
    if ((fullSource.password ?? null) !== (sourceNewPassword ?? null)) {
      history.changes = { password: { from: fullSource.password ?? null, to: sourceNewPassword ?? null } };
    }
    // 대상 락커에도 '이동해 옴' 기록 — 그 자리 기록에서 누가 언제 들어왔는지·비밀번호가 어떻게 됐는지 보이게
    const targetPrevPw = (target as { password: string | null }).password ?? null;
    await supabase.from("crm_locker_history").insert({
      center_id: ctx.centerId,
      locker_id: toId,
      zone_id: target.zone_id,
      number: target.number,
      actor_uid: ctx.uid,
      action: "move",
      member_id: fullSource.assigned_member_id,
      member_name: memberName,
      start_date: fullSource.start_date,
      expires_at: fullSource.expires_at,
      note: `← ${srcLabel}에서 이동해 옴`,
      changes:
        targetPrevPw !== (targetNewPassword ?? null) || targetNewPassword
          ? { password: { from: targetPrevPw, to: targetNewPassword ?? null } }
          : null,
    } as never);
  } else if (action === "broken") {
    updates.state = "broken";
    history.action = "broken";
    history.note = body.note ?? null;
  } else if (action === "repaired") {
    if (locker.state !== "broken") {
      return NextResponse.json({ error: "고장이 아닙니다" }, { status: 400 });
    }
    updates.state = "unassigned";
    history.action = "repaired";
    history.note = body.note ?? null;
  } else {
    return NextResponse.json({ error: "잘못된 action" }, { status: 400 });
  }

  const { error: upErr } = await supabase
    .from("crm_lockers")
    .update(updates as never)
    .eq("id", lockerId)
    .eq("center_id", ctx.centerId);

  if (upErr) {
    return NextResponse.json({ error: "저장 실패", detail: errDetail(upErr) }, { status: 500 });
  }

  // 배정된 락커의 시작/만료일이 바뀐 경우 매칭 대여권(crm_rentals)도 자동 동기화.
  // 락커관리에서 만료일만 바꿔도 회원 상세 결제내역/대여권 카드가 어긋나지 않게 원천 차단.
  if (
    action === "update" &&
    locker.state === "assigned" &&
    locker.assigned_member_id &&
    (updates.expires_at !== undefined || updates.start_date !== undefined)
  ) {
    const { data: zoneRow } = await supabase
      .from("crm_locker_zones")
      .select("name")
      .eq("id", locker.zone_id)
      .maybeSingle();
    const zoneName = (zoneRow as { name: string } | null)?.name ?? "";
    const label = `${zoneName} ${locker.number}번`;
    const { data: rentals } = await supabase
      .from("crm_rentals")
      .select("id")
      .eq("center_id", ctx.centerId)
      .eq("member_id", locker.assigned_member_id)
      .eq("status", "valid")
      .ilike("memo", `%${label}%`);
    const targets = (rentals ?? []) as { id: number }[];
    if (targets.length > 0) {
      const rPatch: Record<string, unknown> = {};
      if (updates.start_date !== undefined) rPatch.start_date = updates.start_date;
      if (updates.expires_at !== undefined) {
        rPatch.expires_at = updates.expires_at;
        // 만료일 지났으면 expired 로 재계산.
        const today = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
        const eff = String(updates.expires_at ?? "").slice(0, 10);
        rPatch.status = !eff || eff >= today ? "valid" : "expired";
      }
      if (Object.keys(rPatch).length > 0) {
        for (const t of targets) {
          await supabase
            .from("crm_rentals")
            .update(rPatch as never)
            .eq("id", t.id)
            .eq("center_id", ctx.centerId);
        }
      }
    }
  }

  await supabase.from("crm_locker_history").insert(history as never);

  return NextResponse.json({ ok: true });
}
