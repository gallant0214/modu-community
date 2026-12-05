// 앱(moducm-ios)에 내려주는 실기·구술 자료 묶음.
//
// 앱은 설치본에 자료 사본을 들고 있다가, 여기서 만든 해시가 자기 것과 다를 때만 새 자료를 받아간다.
// → 자료를 고쳐 홈페이지를 배포하면 앱을 다시 빌드하지 않아도 앱에 반영된다.
//
// 해시는 앱 저장소의 scripts/sync-practical-data.mjs 도 이 파일을 그대로 실행해서 계산한다.
// (앱 사본과 서버 자료가 같으면 해시가 같아야 첫 실행 때 불필요한 다운로드가 없다.)
// 그래서 이 파일은 Node 내장 모듈과 같은 폴더의 자료 파일만 import 한다.
import { createHash } from "crypto";
import { oralSports } from "./oral";
import { practicalSports } from "./practical_sports";
import { exercises, categories, referenceCategoriesSet } from "./practical";

/** 자료 형식이 앱이 못 읽게 바뀌면 올린다. 앱은 자기가 아는 버전만 받는다. */
export const PRACTICAL_DATA_VERSION = 1;

export const PRACTICAL_DATA_NAMES = ["oral", "sports", "exercises"] as const;
export type PracticalDataName = (typeof PRACTICAL_DATA_NAMES)[number];

const payloads: Record<PracticalDataName, unknown> = {
  oral: { oralSports },
  sports: { practicalSports },
  exercises: {
    exercises,
    categories: [...categories],
    referenceCategories: [...referenceCategoriesSet],
  },
};

function build(name: PracticalDataName) {
  const body = JSON.stringify(payloads[name]);
  const hash = createHash("sha256").update(body).digest("hex").slice(0, 16);
  // 본문 맨 앞에 해시를 같이 실어 보낸다. 배포가 바뀌는 순간 목록(새 것)과 본문(옛 것)이
  // 엇갈려 내려가도, 앱이 "목록의 해시 = 본문의 해시"를 확인해 잘못 저장하지 않는다.
  const json = `{"hash":"${hash}",${body.slice(1)}`;
  return { json, hash, bytes: Buffer.byteLength(json) };
}

export const practicalDataFiles: Record<PracticalDataName, { json: string; hash: string; bytes: number }> = {
  oral: build("oral"),
  sports: build("sports"),
  exercises: build("exercises"),
};

export function practicalDataManifest(builtAt: string) {
  return {
    version: PRACTICAL_DATA_VERSION,
    // 이 자료가 배포된 시각. 앱은 자기 사본을 만든 시각보다 나중 것만 캐시로 인정한다.
    builtAt,
    files: Object.fromEntries(
      PRACTICAL_DATA_NAMES.map((name) => [
        name,
        { hash: practicalDataFiles[name].hash, bytes: practicalDataFiles[name].bytes },
      ]),
    ) as Record<PracticalDataName, { hash: string; bytes: number }>,
  };
}
