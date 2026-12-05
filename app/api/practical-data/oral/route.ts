import { practicalDataFiles } from "@/app/lib/data/practical-export";

// GET /api/practical-data/oral — 앱용 자료 본문. 목록(/api/practical-data)의 해시가 바뀌었을 때만 받아간다.
export const dynamic = "force-static";

export function GET() {
  return new Response(practicalDataFiles.oral.json, {
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}
