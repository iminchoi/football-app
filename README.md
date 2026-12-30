# PitchTrade

**한국어** | [日本語](README.ja.md) | [English](README.en.md)

축구 선수를 주식처럼 사고파는 웹 앱입니다. 경기 중 나오는 골, 도움, 카드, 실점에 따라 선수의 가격이 움직입니다.

거래에는 가상 포인트(PT)만 씁니다. 포인트는 돈으로 살 수도, 현금으로 바꿀 수도 없습니다.

![경기 화면: 선수마다 현재 가격이 표시된 포메이션과 그 옆의 주문 패널, 가격 차트](docs/images/readme/match.webp)

**상태:** 개발 중이며 아직 배포하지 않았습니다. 화면은 한국어로 제공합니다. 사진은 앱에 들어 있는 데모 데이터로 찍었습니다.

## 주요 기능

- **실시간 경기 거래**: 포메이션에서 선수를 고르고, 이벤트가 표시된 가격 차트를 보면서 같은 화면에서 주문합니다.
- **시세**: 등락률, 포지션, 대회별로 선수를 정렬하고 골라 봅니다.
- **친구 리그**: 링크나 6자리 코드로 참가합니다. 모두 별도 지갑에 100,000 PT를 받고 시작하며, 순위는 실시간 경기에 따라 바뀝니다.
- **선수 상세**: 시즌 기록 요약과, 같은 리그의 같은 포지션 선수들과 비교한 육각형 그래프를 보여 줍니다.
- **스쿼드 피드, 팔로우, 경기 시작 알림**: 앱 안에서 알림을 받고, 원하면 브라우저 푸시도 켤 수 있습니다.

![시세 화면: 주목할 선수, 오늘의 경기, 등락률순 선수 목록](docs/images/readme/chart.webp)

## 가격이 정해지는 방식

선수의 수익률은 경기 중 이벤트 점수의 합에서 기대 수익률을 뺀 값입니다. 기대 수익률은 같은 포지션의 선발 선수가 그 상대를 만났을 때 평균적으로 얻을 것으로 보는 값이며, 뛴 시간에 비례해 조금씩 뺍니다.

| 이벤트 | 가격 변동 |
| --- | --- |
| 골 | 경기 상황에 따라 +6% ~ +12%, 수비수와 골키퍼는 +2%p 추가 |
| 도움 | +4.5% |
| 경고 / 퇴장 | -2.5% / -15% |
| 팀 실점 | 수비수와 골키퍼 -1.5%, 그 외 -1.3% |

전체 가중치는 [`weights.ts`](src/lib/weights.ts)에 있습니다. 거래에는 세 가지 규칙이 있고, [`orderGate.ts`](src/lib/orderGate.ts)에서 검사합니다.

- **상·하한가**: 기준가에서 ±15%까지 움직입니다. 상한가에서는 매수를, 하한가에서는 매도를 막습니다.
- **서킷 브레이커**: 골, 퇴장, 페널티킥이 감지되면 30초 동안 주문을 멈춥니다.
- **경기 상태**: 경기 전에는 기준가로, 경기 중에는 실시간 가격으로 거래하고, 경기가 끝나면 거래를 마감합니다.

## 해결한 문제

### 강팀 선수를 사면 너무 유리했다

이벤트 점수만 더하면 원래 잘할 것으로 예상되는 선수가 유리합니다. 그래서 기대 수익률을 빼서 이 차이를 없앴습니다. 아래는 기대 수익률을 빼지 않은 엔진(v2.3)과 뺀 엔진(v2.5)을 v2.5를 만들 때 시뮬레이션으로 비교한 결과입니다.

| 선발 선수, 1,000경기 × 5회 | v2.3 | v2.5 | 목표 |
| --- | ---: | ---: | ---: |
| 평균 수익률 | +0.73% | -0.16% | ±0.5% 이내 |
| 포지션 간 최대 차이 | 1.34%p | 0.25%p | 1.0%p 이하 |

기대 수익률은 선수별이 아니라 포지션별로 정합니다. 그래서 유독 뛰어난 선수는 여전히 평균보다 높은 수익을 낼 수 있습니다.

### 브라우저가 보낸 가격은 믿을 수 없다

요청을 조작하면 지난 가격으로 주문하거나 아직 시작하지 않은 경기인 척할 수 있습니다. 그래서 서버가 자체 경기 데이터로 [가격과 경기 상태를 다시 계산하고](src/lib/orders/orderPriceVerifier.ts), 허용 오차를 벗어난 주문은 거절합니다. 주문마다 멱등성 키도 붙여서, 같은 요청을 다시 보내도 두 번 체결되지 않습니다.

### 데이터가 빠지면 선수 비교가 틀어진다

선수 기록이 한 페이지만 빠져도 리그 전체의 백분위가 달라집니다. 그래서 [리그 전체 기록을 다 받았을 때만 저장하고](src/lib/radarRefreshService.ts), 그렇지 않으면 이전 데이터를 유지합니다. 출전 시간이 너무 적은 선수는 추정값을 보여 주는 대신 그래프를 표시하지 않습니다. 자세한 기준은 [레이더 규칙](docs/RADAR_PERCENTILE_RULES.md)에 있습니다.

## 실행 방법

데모 모드는 API 키와 데이터베이스 없이 실행됩니다. 테스트 명령에 필요하므로 Node.js 22.6 이상을 사용하세요.

```bash
git clone https://github.com/iminchoi/football-app.git
cd football-app
npm install
npm run dev
```

<http://localhost:3000>을 엽니다. `.env.local`이 없으면 데모 경기가 나오고, 데이터는 메모리, 브라우저, 로컬 파일에 저장됩니다. 주문하려면 앱에서 원하는 아이디와 비밀번호로 가입하세요. 계정은 사용 중인 브라우저에만 저장됩니다.

실제 경기와 영구 저장되는 계정을 쓰려면 `.env.example`을 `.env.local`로 복사해 필요한 값을 채우고, 쓰지 않는 항목은 지우세요. 환경 변수, 데이터베이스 설정, 예약 작업은 [배포 안내](docs/DEPLOYMENT.md)에 정리되어 있습니다.

## 검사

```bash
npx tsc --noEmit --incremental false
npm run lint
node --experimental-strip-types --test tests/*.test.ts
```

다음 가격 규칙(v3)은 아직 화면과 주문에 쓰지 않습니다. 이 규칙이 공정한지는 두 가지로 확인합니다. 가상 경기 시뮬레이터는 약 30초 걸립니다.

```bash
node --experimental-strip-types scripts/simulateBalance.ts --matches=2000 --seeds=5
```

실제 경기로도 확인할 수 있습니다. `collect`는 지난 시즌 기록을 `.cache/backtest`에 내려받으며, `.env.local`의 `API_FOOTBALL_KEY`와 API 호출 약 460회가 필요합니다. `check`는 내려받은 2023 시즌으로 가격 규칙을 검사합니다.

```bash
node --experimental-strip-types scripts/backtestPricing.ts collect
node --experimental-strip-types scripts/backtestPricing.ts check
```

최종 판정은 한 번씩만 실행했고, 결과는 [2024·2025 시즌](docs/PRICING_BACKTEST.md)과 [2016~2022 시즌](docs/PRICING_BACKTEST_EXTRA.md) 문서에 있습니다.

## 기술 스택

| 영역 | 도구 |
| --- | --- |
| 앱 | Next.js 15 (App Router), React 19, TypeScript, Tailwind CSS 3 |
| 상태 관리와 차트 | Zustand, Lightweight Charts, Recharts |
| 데이터와 로그인 | Supabase (PostgreSQL, Auth), Drizzle ORM |
| 경기 데이터 | API-Football, 예비로 Football-Data.org |
| 알림 | Web Push |

## 폴더 구조

```text
src/app/          페이지와 API 라우트
src/components/   경기, 시세, 포트폴리오, 리그, 선수 화면
src/lib/          가격 엔진, 주문 검사, 데이터 제공자, 저장소 계층
src/store/        클라이언트 상태 (Zustand)
src/db/           데이터베이스 스키마
scripts/          가격 시뮬레이터와 백테스트, 데이터 적재, SQL 마이그레이션
tests/            테스트 (node:test)
```

현재 진행 상황과 알려진 문제는 [STATUS.md](STATUS.md)에 있습니다.
