import { NextResponse } from "next/server";
import { practicalDataManifest } from "@/app/lib/data/practical-export";

// GET /api/practical-data
// 앱이 실기·구술 자료가 바뀌었는지 확인하는 목록(파일별 해시). 자료는 코드에 들어 있으므로
// 빌드 때 한 번 만들어 그대로 내려준다 — 요청마다 서버가 일하지 않는다.
export const dynamic = "force-static";

const builtAt = new Date().toISOString();

export function GET() {
  return NextResponse.json(practicalDataManifest(builtAt));
}
