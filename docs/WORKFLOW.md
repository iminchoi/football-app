# PitchTrade 작업 방식 가이드

현재 프로젝트에서 에이전트와 협업할 때 사용하는 핵심 문서, 규칙, 검증 절차를 정리한 문서입니다.

---

## 1. 핵심 문서 구조

| 문서 | 역할 | 관리 규칙 |
| --- | --- | --- |
| `agents.md` | 전역 작업 규칙 (한국어 답변, 자동 커밋, `STATUS.md` 갱신, 엄격 TS, 라이트 테마 토큰, 보안/의존성 검증 등) | 모든 작업의 기본 헌법 |
| `CLAUDE.md` | 세션 진입점 및 실무 치트시트 (명령어, 데모 모드, 시세 규칙 보호, `src/lib/` import 규칙, UI 검증 기준) | `@agents.md` 포함, 세션 시작 시 로드 |
| `STATUS.md` | 프로젝트 현재 상태, 최근 변경, 남은 할 일·알려진 이슈 스냅샷 (~30줄 이내) | 코드 수정 작업 완료 시마다 최신 상태로 덮어쓰기 |
| `docs/MISTAKES.md` | QA에서 확인된 실수의 원인과 올바른 방법을 모은 오답노트 | 코드·계산으로 확인된 QA 지적은 심각도와 관계없이 **항상 기록**. 기존 항목은 지우지 않고, 원인이 같으면 합침. 구현 전과 완료 전에 관련 항목 확인 |
| `.agents/skills/` | 로컬 에이전트 스킬 (`modern-web-guidance`, `frontend-design`) | HTML/CSS/클라이언트 JS 및 UI 디자인 작업 시 우선 참조 |
| `docs/superpowers/specs/` | 대규모 기능 설계 스펙 (예: `2026-12-17-league-wallets-design.md`, `2026-12-28-live-pricing-v3-design.md`) | 아키텍처·기능 구현 전 설계 기준서 |
| 운영·검증·도메인 문서 | `docs/DEPLOYMENT.md`, `docs/RADAR_PERCENTILE_RULES.md`, `docs/PRICING_BACKTEST.md`, `docs/PRICING_BACKTEST_EXTRA.md`, `docs/LIVE_DAY_REPORT.md`, `docs/redesign-proposals.md` | 배포, 시세 검증 근거, 도메인 규칙 참고 |

---

## 2. 표준 작업 흐름

1. **세션 시작 & 사전 확인**
   - `agents.md`, `CLAUDE.md`, `STATUS.md`, `docs/MISTAKES.md`를 먼저 읽어 현재 상태와 금지 패턴을 파악합니다.
   - 이번 작업과 관련된 오답노트 항목을 골라, 그 항목의 올바른 패턴을 구현과 테스트에 반영합니다. 계획 문서를 쓸 때도 같습니다.
   - 다수 파일 수정이나 핵심 구조 변경 전에는 짧은 구현 계획을 먼저 제시합니다.
2. **구현 규칙**
   - **언어**: 사고·코드·일반 저장소 문서는 영어, 사용자 답변·UI 문구·API `message`·커밋 메시지 및 팀 운영 문서(`docs/WORKFLOW.md`, `docs/MISTAKES.md`)는 한국어.
   - **TypeScript 엄격 모드**: `any`, `@ts-ignore`, `eslint-disable` 금지.
   - **시세 규칙 보호**: 실제 경기의 `matchPricingConfig.ts` 수치와 `matchPricing.ts` 규칙, 데모 경기의 `weights.ts`, `priceEngine.ts`(v2.5 상수), `marketTick.ts`, `SimulatedEventsProvider.ts`는 명시적 요청 없이 수정 금지. 실제 경기의 가격은 `createMatchMarket`에서만 만들고, 화면은 `resolvePlayerQuote`로 읽음(`CLAUDE.md`).
   - **공용 모듈(`src/lib/`)**: API 라우트와 Node 테스트 공용이므로 내부 import는 상대 경로 + `.ts` 확장자 명시.
   - **디자인 시스템**: PitchTrade 단일 라이트 테마(`--pt-*` 토큰) 준수, 팀 색상은 `teamColors.ts`, 포지션 라벨은 `positionLabel.ts` 단일 소스 사용.
   - **의존성/보안**: 시크릿 하드코딩 금지, 새 패키지 설치 전 보안·유지보수 검토 후 승인 필수.
3. **검증**
   - 타입 체크: `npx tsc --noEmit --incremental false`
   - 린트: `npm run lint`
   - 테스트: `node --experimental-strip-types --test tests/*.test.ts`
   - UI 변경 시: 데모 모드(`API_FOOTBALL_KEY= FOOTBALL_DATA_API_KEY= npm run dev`)에서 브라우저 `375x812`, `1440x900` 렌더링 및 콘솔 에러 0건 확인 (`npm run dev` 실행 중 `npm run build` 동시 실행 금지).
4. **QA 지적 처리**
   - 지적은 코드와 계산으로 먼저 확인하고, 맞는 것만 고칩니다.
   - 확인된 지적은 원인과 올바른 패턴을 `docs/MISTAKES.md`에 적어 수정과 같은 커밋에 넣습니다.
   - 같은 원인의 문제가 다른 곳에도 있는지 찾아 함께 고칩니다.
5. **마무리 & 자동 커밋**
   - `STATUS.md`를 최신 스냅샷으로 갱신합니다.
   - 바꾼 내용을 오답노트의 관련 항목과 다시 대조한 뒤, 변경 사항을 스테이징하고 한국어 1~2줄 평어체 커밋 메시지로 자동 커밋합니다.
   - 완료 보고에 변경 사항, 검증 결과, 미검증 항목과 함께 **`docs/MISTAKES.md`와 대조한 결과 1줄**을 포함합니다.
