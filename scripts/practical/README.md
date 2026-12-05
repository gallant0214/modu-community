# 실기·구술 자료

홈페이지(`/practical`)와 앱이 함께 쓰는 실기·구술 자료는 이 저장소 한 곳에서 관리한다.
예전 `moducm-practical` 저장소·사이트는 2026-12 에 여기로 합쳤다.

## 자료 위치 (원본)

| 파일 | 내용 |
|---|---|
| `app/lib/data/oral.ts` | 구술 질의응답 (종목별) |
| `app/lib/data/practical_sports.ts` | 실기 평가기준 (종목 → 자격별 평가 블록) |
| `app/lib/data/practical.ts` | 보디빌딩 동작·체크리스트 |
| `public/exercises/` | 보디빌딩 동작 이미지 |

자료를 고칠 때는 위 파일을 직접 수정하고 `npx vitest run tests/practical-data.test.ts` 로
중복 id·빈 블록이 없는지 확인한 뒤 푸시한다. 필독사항 공지와 종목 단체는 파일이 아니라
관리자 화면(`/admin/practical-oral-notice`)에서 고친다.

## 이 폴더

- `raw/` — 구술 원문 텍스트 (초기 자료의 출처)
- `parse-oral.js`, `generate-practical.js` — 초기 자료를 만들 때 쓴 변환기 (보관용).
  현재 자료는 이후 손으로 보강했으므로 `--write` 없이 미리보기로만 돌린다.
- `generate-images.mjs`, `test-2images.mjs`, `image-generator/` — 보디빌딩 동작 이미지 생성 도구

시행공고문 PDF 원본(2026년 종목별 공고문)은 저장소에 올리지 않는다. 저장소 바깥의 로컬 폴더
`실기구술_참고자료/downloads_2026/` (이 저장소의 상위 폴더)에 두고 자료 대조 때 1차 자료로 쓴다.
