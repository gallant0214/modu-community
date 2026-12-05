import type { MetadataRoute } from "next";
import { supabase } from "@/app/lib/supabase";
import { communityVisible } from "@/app/lib/community-visibility";
import { exercises } from "@/app/lib/data/practical";

/**
 * Google·네이버에 노출할 공개 콘텐츠 목록.
 * 로그인 벽·개인 데이터(/my), 폼 전용(/inquiry), 글쓰기·수정 화면은 robots·noindex 로 막혀 있어 넣지 않는다.
 *
 * 2026-12-05 애드센스 거절 점검으로 확장 — 실기·구술 공지·동작 상세, 커뮤니티 글 상세 추가.
 * lastmod 는 실제 수정일이 있는 주소에만 넣는다(모두 같은 생성 시각을 넣으면 구글이 lastmod 를 무시한다).
 * 구인(/jobs)·스포츠마켓(/market)은 검색에 남기기로 결정(사용자 2026-12-05) → 목록 주소만 유지.
 */
export const revalidate = 3600;

const BASE = "https://moducm.com";
const PAGE = 1000; // 🚨 Supabase select 는 한 번에 1000행까지 — .range() 로 나눠 읽는다.

type Row = { id: number; category_id: number | null; created_at: string | null; updated_at: string | null };

async function loadPosts(): Promise<Row[]> {
  const out: Row[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from("posts")
      .select("id, category_id, created_at, updated_at")
      .eq("hidden", false)
      .not("category_id", "is", null)
      .order("id", { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) throw error;
    const rows = (data ?? []) as Row[];
    out.push(...rows);
    if (rows.length < PAGE) break;
  }
  return out;
}

async function loadNotices() {
  const { data, error } = await supabase
    .from("practical_oral_notices")
    .select("slug, audience, updated_at, created_at")
    .eq("is_active", true);
  if (error) throw error;
  return data ?? [];
}

function latest(dates: (string | null | undefined)[]): Date | undefined {
  let max = 0;
  for (const d of dates) {
    const t = d ? Date.parse(d) : NaN;
    if (Number.isFinite(t) && t > max) max = t;
  }
  return max ? new Date(max) : undefined;
}

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const showCommunity = communityVisible();

  // DB 가 잠깐 안 돼도 사이트맵 자체는 고정 주소로 응답한다.
  const [posts, notices] = await Promise.all([
    showCommunity ? loadPosts().catch(() => [] as Row[]) : Promise.resolve([] as Row[]),
    loadNotices().catch(() => [] as Awaited<ReturnType<typeof loadNotices>>),
  ]);

  const postDates = posts.map((p) => p.updated_at ?? p.created_at);
  const noticeLatest = latest(notices.map((n) => n.updated_at ?? n.created_at));
  const postLatest = latest(postDates);

  const fixed: MetadataRoute.Sitemap = [
    { url: BASE, lastModified: postLatest, changeFrequency: "daily", priority: 1.0 },
    { url: `${BASE}/practical`, lastModified: noticeLatest, changeFrequency: "weekly", priority: 0.9 },
    { url: `${BASE}/practical/notice`, lastModified: noticeLatest, changeFrequency: "weekly", priority: 0.8 },
    { url: `${BASE}/practical/notice?audience=disabled`, lastModified: noticeLatest, changeFrequency: "weekly", priority: 0.8 },
    { url: `${BASE}/practical/notice/orgs`, changeFrequency: "monthly", priority: 0.6 },
    { url: `${BASE}/study`, changeFrequency: "weekly", priority: 0.9 },
    /* 🚨 PG 심사 동안 사이트맵에서 뺀다 — 메뉴를 가려도 사이트맵에 남아 있으면
       크롤러와 심사원이 바로 찾는다. 심사 후 NEXT_PUBLIC_HIDE_COMMUNITY 를 지우면 돌아온다. */
    ...(showCommunity
      ? [{ url: `${BASE}/community`, lastModified: postLatest, changeFrequency: "daily" as const, priority: 0.9 }]
      : []),
    { url: `${BASE}/jobs`, changeFrequency: "daily", priority: 0.8 },
    { url: `${BASE}/trade`, changeFrequency: "daily", priority: 0.8 },
    { url: `${BASE}/market`, changeFrequency: "weekly", priority: 0.7 },
  ];

  const noticeUrls: MetadataRoute.Sitemap = notices.map((n) => ({
    url: `${BASE}/practical/notice/${encodeURIComponent(n.slug)}${n.audience === "disabled" ? "?audience=disabled" : ""}`,
    lastModified: latest([n.updated_at ?? n.created_at]),
    changeFrequency: "monthly",
    priority: 0.8,
  }));

  // 동작 상세는 코드에 들어 있는 고정 자료라 수정일이 없다 → lastmod 생략.
  const exerciseUrls: MetadataRoute.Sitemap = exercises.map((ex) => ({
    url: `${BASE}/practical/exercise/${ex.id}`,
    changeFrequency: "yearly",
    priority: 0.6,
  }));

  // canonical 과 같은 주소(실제 소속 종목, ?from= 없음)로 넣는다.
  const postUrls: MetadataRoute.Sitemap = posts.map((p) => ({
    url: `${BASE}/category/${p.category_id}/post/${p.id}`,
    lastModified: latest([p.updated_at ?? p.created_at]),
    changeFrequency: "monthly",
    priority: 0.5,
  }));

  return [...fixed, ...noticeUrls, ...exerciseUrls, ...postUrls];
}
