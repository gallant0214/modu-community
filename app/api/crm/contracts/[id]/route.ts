import { errDetail } from "@/app/lib/api-error";
import { NextResponse } from "next/server";
import { supabase } from "@/app/lib/supabase";
import { requireCrmContext, isCrmError } from "@/app/lib/crm-auth";
import { ctxHasPermission } from "@/app/lib/crm-permissions";
import { sanitizeRichContent, stripTags } from "@/app/lib/sanitize";

export const dynamic = "force-dynamic";

const CATEGORIES = ["purchase", "transfer", "refund", "employment", "etc"] as const;

/**
 * GET /api/crm/contracts/[id] — 상세 (본문 포함). 모든 직원 조회 가능.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireCrmContext(request);
  if (isCrmError(ctx)) return ctx;

  const { id } = await params;
  const contractId = Number(id);
  if (!contractId) return NextResponse.json({ error: "잘못된 요청" }, { status: 400 });

  const { data, error } = await supabase
    .from("crm_contract_templates")
    .select("id, category, title, body, sections, signup_enabled, created_by_uid, created_at, updated_at, status")
    .eq("id", contractId)
    .eq("center_id", ctx.centerId)
    .maybeSingle();

  if (error) {
    return NextResponse.json({ error: "조회 실패", detail: errDetail(error) }, { status: 500 });
  }
  if (!data || data.status !== "active") {
    return NextResponse.json({ error: "계약서를 찾을 수 없습니다" }, { status: 404 });
  }
  return NextResponse.json({ contract: data });
}

/**
 * PATCH /api/crm/contracts/[id] — 수정 (owner/admin).
 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireCrmContext(request);
  if (isCrmError(ctx)) return ctx;
  if (!(await ctxHasPermission(ctx, "contracts.member_edit"))) {
    return NextResponse.json({ error: "계약서 편집 권한이 없습니다" }, { status: 403 });
  }

  const { id } = await params;
  const contractId = Number(id);
  if (!contractId) return NextResponse.json({ error: "잘못된 요청" }, { status: 400 });

  let body: {
    title?: string;
    category?: string;
    body?: string;
    sections?: unknown;
    signup_enabled?: boolean;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "잘못된 요청" }, { status: 400 });
  }

  const patch: Record<string, unknown> = {};
  if (body.signup_enabled !== undefined) {
    patch.signup_enabled = !!body.signup_enabled;
  }
  if (body.title !== undefined) {
    const v = body.title.trim();
    if (!v) return NextResponse.json({ error: "계약서 제목을 입력해주세요" }, { status: 400 });
    patch.title = v;
  }
  if (body.category !== undefined) {
    const cat = body.category;
    const isBuiltIn = CATEGORIES.includes(cat as (typeof CATEGORIES)[number]);
    if (!isBuiltIn) {
      const { data: custom } = await supabase
        .from("crm_contract_categories")
        .select("key")
        .eq("center_id", ctx.centerId)
        .eq("key", cat)
        .eq("status", "active")
        .maybeSingle();
      if (!custom) {
        return NextResponse.json({ error: "등록되지 않은 카테고리에요" }, { status: 400 });
      }
    }
    patch.category = cat;
  }
  if (body.sections !== undefined) {
    const normalized = Array.isArray(body.sections)
      ? (body.sections as { key?: string; title?: string; body?: string; required?: boolean }[])
          .map((s, i) => ({
            key: (s.key || `s${i + 1}`).trim(),
            // H3(XSS): 제목 태그 제거, 본문 리치서식 sanitize.
            title: stripTags((s.title || "").trim()),
            body: sanitizeRichContent((s.body || "").toString()),
            required: !!s.required,
          }))
          .filter((s) => s.title || s.body)
      : [];
    patch.sections = normalized;
    // 하위호환 body 도 함께 갱신 (섹션은 이미 sanitize 완료)
    patch.body = normalized.map((s) => `[${s.title}]\n\n${s.body}`).join("\n\n\n");
  } else if (body.body !== undefined) {
    patch.body = sanitizeRichContent(body.body);
  }

  if (Object.keys(patch).length === 0) {
    return NextResponse.json({ error: "변경할 항목이 없습니다" }, { status: 400 });
  }

  const { error } = await supabase
    .from("crm_contract_templates")
    .update(patch as never)
    .eq("id", contractId)
    .eq("center_id", ctx.centerId);

  if (error) {
    return NextResponse.json({ error: "수정 실패", detail: errDetail(error) }, { status: 500 });
  }
  // 🚨 신규 회원 가입 계약서는 센터당 1개만. 가입 화면은 양식 하나만 보여 주므로,
  //    둘이 켜져 있으면 직원이 모르는 사이 엉뚱한 계약서로 서명받게 된다(2026-12 사고).
  if (patch.signup_enabled === true) {
    await supabase
      .from("crm_contract_templates")
      .update({ signup_enabled: false } as never)
      .eq("center_id", ctx.centerId)
      .eq("signup_enabled", true)
      .neq("id", contractId);
  }
  return NextResponse.json({ ok: true });
}

/**
 * DELETE /api/crm/contracts/[id] — soft delete (owner/admin).
 */
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireCrmContext(request);
  if (isCrmError(ctx)) return ctx;
  if (!(await ctxHasPermission(ctx, "contracts.member_edit"))) {
    return NextResponse.json({ error: "계약서 편집 권한이 없습니다" }, { status: 403 });
  }

  const { id } = await params;
  const contractId = Number(id);
  if (!contractId) return NextResponse.json({ error: "잘못된 요청" }, { status: 400 });

  const { error } = await supabase
    .from("crm_contract_templates")
    .update({ status: "deleted" } as never)
    .eq("id", contractId)
    .eq("center_id", ctx.centerId);

  if (error) {
    return NextResponse.json({ error: "삭제 실패", detail: errDetail(error) }, { status: 500 });
  }

  await supabase.from("crm_audit_logs").insert({
    center_id: ctx.centerId,
    actor_uid: ctx.uid,
    action: "contract.delete",
    entity_type: "crm_contract_templates",
    entity_id: contractId,
    payload: null,
  });

  return NextResponse.json({ ok: true });
}
