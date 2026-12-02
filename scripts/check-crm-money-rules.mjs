#!/usr/bin/env node
/**
 * CRM 금액 규칙 검사 — 빌드 전에 실행(package.json prebuild).
 *
 * 왜: 2026-12-02 사고 — 회당 수업료 계산이 (price_won − discount_won) 으로 할인을 한 번 더 빼서
 *   할인 기록이 있는 수강권 24건의 강사 수업료가 적게 나왔다.
 *
 * 규칙 (crm_passes · crm_memberships · crm_rentals 공통):
 *   - price_won = 할인까지 적용된 '실제 결제 금액'. 매출·수업료·정산의 기준은 이것 하나.
 *   - discount_won = '얼마 깎아 줬는지' 기록용. 금액 계산에서 price_won 에서 빼면 안 된다.
 *   - 정가가 필요하면 price_won + discount_won (더하기는 허용).
 *   - 회당 수업료는 app/lib/crm-commission.ts 의 perSessionFee() 로만 계산한다
 *     (price_won 을 total_sessions 로 직접 나누는 새 계산 금지 — 부가세·반올림 규칙이 갈라진다).
 * 예외: 정말 필요한 줄은 같은 줄이나 바로 위 2줄 안에 `money-ok: <이유>` 를 적는다.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;
const DIRS = ["app", "lib"];
const SKIP_DIRS = new Set(["node_modules", ".next"]);
const SKIP_FILES = new Set(["app/lib/database.types.ts"]);

const PATTERNS = [
  {
    // price_won … - … discount_won  /  (x.priceWon ?? 0) - (x.discountWon ?? 0) 같은 뺄셈
    re: /price_?won\b[^;\n]*?[)\s]-\s*\(?\s*[\w.?]*discount_?won/i,
    what: "price_won 에서 discount_won 을 뺌(이중 할인 의심)",
  },
  {
    // price_won / total_sessions — perSessionFee 우회
    re: /price_won[^;\n]*\/\s*[\w.?()]*total_sessions/,
    what: "회당 금액을 직접 계산(perSessionFee 사용)",
    allowIn: new Set(["app/lib/crm-commission.ts"]),
  },
];

function walk(dir, out) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    if (SKIP_DIRS.has(name)) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|js|mjs)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name)) out.push(p);
  }
  return out;
}

const problems = [];
for (const d of DIRS) {
  for (const file of walk(join(ROOT, d), [])) {
    const rel = relative(ROOT, file);
    if (SKIP_FILES.has(rel)) continue;
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((line, i) => {
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) return;
      for (const p of PATTERNS) {
        if (p.allowIn?.has(rel)) continue;
        if (!p.re.test(line)) continue;
        const near = [lines[i - 2], lines[i - 1], line].join("\n");
        if (near.includes("money-ok:")) continue;
        problems.push(`${rel}:${i + 1}  [${p.what}]  ${trimmed}`);
      }
    });
  }
}

if (problems.length) {
  console.error("\n🚨 CRM 금액 규칙 위반 — price_won 은 이미 할인 후 실결제액입니다.\n");
  for (const p of problems) console.error("  " + p);
  console.error(
    "\n할인은 다시 빼지 말고, 회당 수업료는 perSessionFee() 를 쓰세요." +
      "\n정말 필요한 경우에만 그 줄(또는 위 2줄)에 `money-ok: <이유>` 주석을 다세요.\n",
  );
  process.exit(1);
}
console.log("✓ CRM 금액 규칙 검사 통과");
