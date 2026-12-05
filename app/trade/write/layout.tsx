import type { Metadata } from "next";

// 글쓰기·수정 같은 기능 화면은 본문이 없어 검색 결과에 나오면 '빈 페이지'로 평가된다(2026-12-05 애드센스 점검).
export const metadata: Metadata = { robots: { index: false, follow: false } };

export default function NoIndexLayout({ children }: { children: React.ReactNode }) {
  return children;
}
