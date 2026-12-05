// 실기·구술 자료(app/lib/data)는 홈페이지와 앱이 함께 쓰는 단일 원본이다.
// 자료를 손으로 고치다 생기기 쉬운 실수(중복 id, 빈 블록, 깨진 옛 주소 연결)를 막는다.
import { describe, it, expect } from "vitest";
import { practicalSports } from "@/app/lib/data/practical_sports";
import { oralSports } from "@/app/lib/data/oral";
import { exercises } from "@/app/lib/data/practical";
import {
  certTabsOf,
  practicalItemCount,
  practicalSearchText,
  resolvePracticalSport,
  sectionsOf,
} from "@/app/lib/data/practical-utils";

describe("실기 평가기준 자료", () => {
  it("종목 id 가 겹치지 않는다", () => {
    const ids = practicalSports.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("모든 종목에 평가항목이 하나 이상 있다", () => {
    for (const sport of practicalSports) {
      expect(practicalItemCount(sport), sport.name).toBeGreaterThan(0);
    }
  });

  it("한 종목 안에서 같은 자격이 두 번 나오지 않고, 빈 블록이 없다", () => {
    for (const sport of practicalSports) {
      const certs = certTabsOf(sport).map((t) => t.cert);
      expect(new Set(certs).size, sport.name).toBe(certs.length);
      for (const ev of sport.evaluations ?? []) {
        expect(ev.applies.length, sport.name).toBeGreaterThan(0);
        expect(ev.sections.length, sport.name).toBeGreaterThan(0);
        for (const sec of ev.sections) expect(sec.items.length, `${sport.name} ${sec.title}`).toBeGreaterThan(0);
      }
    }
  });

  it("자격 탭은 2급 → 1급 → 유소년·노인 순서", () => {
    const taekwondo = practicalSports.find((s) => s.id === "taekwondo")!;
    expect(certTabsOf(taekwondo).map((t) => t.cert)).toEqual([
      "생활2급", "전문2급", "장애인2급", "생활1급", "전문1급", "장애인1급", "유소년", "노인",
    ]);
  });

  it("없는 자격을 고르면 첫 탭을 보여준다", () => {
    const golf = practicalSports.find((s) => s.id === "golf")!;
    expect(sectionsOf(golf, "없는자격")).toBe(certTabsOf(golf)[0].sections);
  });

  it("'장애인'으로 검색하면 장애인 자격이 있는 일반 종목도 나온다", () => {
    const basketball = practicalSports.find((s) => s.id === "basketball")!;
    expect(practicalSearchText(basketball)).toContain("장애인");
    const karate = practicalSports.find((s) => s.id === "karate")!;
    expect(practicalSearchText(karate)).not.toContain("장애인");
  });
});

describe("옛 종목 주소 호환", () => {
  it("지금 있는 id 는 그대로", () => {
    expect(resolvePracticalSport("golf")).toMatchObject({ sport: { id: "golf" }, cert: null });
    expect(resolvePracticalSport("lawnbowl_disabled")?.sport.id).toBe("lawnbowl_disabled");
  });

  it("급수별 옛 종목 → 종목 + 해당 급수 탭", () => {
    expect(resolvePracticalSport("golf_1")).toMatchObject({ sport: { id: "golf" }, cert: "생활1급" });
    expect(resolvePracticalSport("golf_2")).toMatchObject({ sport: { id: "golf" }, cert: "생활2급" });
  });

  it("장애인 옛 종목 → 일반 종목의 장애인 탭", () => {
    expect(resolvePracticalSport("basketball_disabled")).toMatchObject({ sport: { id: "basketball" }, cert: "장애인2급" });
    expect(resolvePracticalSport("swimming_disabled_1")).toMatchObject({ sport: { id: "swimming" }, cert: "장애인1급" });
    expect(resolvePracticalSport("taekwondo_disabled")).toMatchObject({ sport: { id: "taekwondo" }, cert: "장애인2급" });
    expect(resolvePracticalSport("triathlon_disabled_2")).toMatchObject({ sport: { id: "triathlon" }, cert: "장애인2급" });
  });

  it("이름이 바뀐 종목(댄스스포츠·사격·승마)과 장애인 전용 종목(골볼·보치아)", () => {
    expect(resolvePracticalSport("dancesport_disabled")?.sport.id).toBe("dancesports");
    expect(resolvePracticalSport("shooting_disabled")?.sport.id).toBe("sakyeok");
    expect(resolvePracticalSport("horseriding_disabled")?.sport.id).toBe("horse");
    expect(resolvePracticalSport("goalball_disabled_1")).toMatchObject({ sport: { id: "goalball_disabled" }, cert: "장애인1급" });
    expect(resolvePracticalSport("boccia_disabled_2")).toMatchObject({ sport: { id: "boccia_disabled" }, cert: "장애인2급" });
  });

  it("모르는 id 는 null", () => {
    expect(resolvePracticalSport("nothing")).toBeNull();
    expect(resolvePracticalSport("nothing_1")).toBeNull();
    expect(resolvePracticalSport("bodybuilding")).toBeNull();
  });
});

describe("앱에 내려주는 자료 묶음", () => {
  it("파일 3개가 JSON 으로 풀리고 화면이 쓰는 자료와 같다", async () => {
    const { practicalDataFiles, practicalDataManifest, PRACTICAL_DATA_VERSION } = await import(
      "@/app/lib/data/practical-export"
    );
    expect(JSON.parse(practicalDataFiles.oral.json).oralSports).toEqual(oralSports);
    expect(JSON.parse(practicalDataFiles.sports.json).practicalSports).toEqual(practicalSports);
    const ex = JSON.parse(practicalDataFiles.exercises.json);
    expect(ex.exercises).toEqual(exercises);
    expect(ex.categories[0]).toBe("전체");
    expect(ex.referenceCategories).toContain("남자 핏모델");

    const manifest = practicalDataManifest("2026-12-05T00:00:00.000Z");
    expect(manifest.version).toBe(PRACTICAL_DATA_VERSION);
    for (const name of ["oral", "sports", "exercises"] as const) {
      expect(manifest.files[name].hash).toMatch(/^[0-9a-f]{16}$/);
      // 본문에 실린 해시 = 목록의 해시 (앱이 이 둘을 대조한다)
      expect(JSON.parse(practicalDataFiles[name].json).hash).toBe(manifest.files[name].hash);
      expect(manifest.files[name].bytes).toBe(Buffer.byteLength(practicalDataFiles[name].json));
    }
  });

  it("옛 주소 연결은 넘겨받은 종목 목록 기준으로도 동작한다 (앱은 서버에서 받은 목록을 넘긴다)", () => {
    const only = practicalSports.filter((s) => s.id === "golf");
    expect(resolvePracticalSport("golf_1", only)?.sport.id).toBe("golf");
    expect(resolvePracticalSport("basketball_disabled", only)).toBeNull();
  });
});

describe("구술·보디빌딩 자료", () => {
  it("구술 종목 id 와 종목 안 문항 id 가 겹치지 않는다", () => {
    const ids = oralSports.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const sport of oralSports) {
      const qids = sport.questions.map((q) => q.id);
      expect(new Set(qids).size, sport.name).toBe(qids.length);
      for (const q of sport.questions) {
        expect(q.question.trim().length, `${sport.name} ${q.id}`).toBeGreaterThan(0);
        expect(q.answer.trim().length, `${sport.name} ${q.id}`).toBeGreaterThan(0);
      }
    }
  });

  it("보디빌딩 동작 id 가 겹치지 않는다", () => {
    const ids = exercises.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
