# Hyperion: Quant Options, Spectral PDE Flow-VWAP & Gamma Intelligence Terminal

[![CI](https://github.com/Cappuccino-san/Hyperion/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Cappuccino-san/Hyperion/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Cappuccino-san/Hyperion?color=blue)](https://github.com/Cappuccino-san/Hyperion/releases)
[![Node.js 20+](https://img.shields.io/badge/node-20+-339933.svg?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![TypeScript 5.6](https://img.shields.io/badge/typescript-5.6-3178C6.svg?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Next.js 15](https://img.shields.io/badge/next.js-15.5-000000.svg?logo=nextdotjs&logoColor=white)](https://nextjs.org/)
[![React 18](https://img.shields.io/badge/react-18.3-61DAFB.svg?logo=react&logoColor=black)](https://react.dev/)
[![Three.js](https://img.shields.io/badge/three.js-0.186-000000.svg?logo=threedotjs&logoColor=white)](https://threejs.org/)
[![ESLint](https://img.shields.io/badge/ESLint-zero_warnings-4B32C3.svg?logo=eslint&logoColor=white)](eslint.config.mjs)
[![Docker](https://img.shields.io/badge/docker-ready-2496ED.svg?logo=docker&logoColor=white)](Dockerfile)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Execution Mode: PAPER_SHADOW](https://img.shields.io/badge/Execution_Mode-PAPER__SHADOW-2E8B57.svg)](#jane-street-pde--rth-session-invariants-mandatory)

**Hyperion** is a real-time institutional options positioning, Spectral PDE Flow-Gamma VWAP, and autonomous paper/shadow execution terminal built with Next.js 14, TypeScript, Tailwind CSS, Zustand, and Three.js. It ingests live CBOE delayed option chains, Tradier Tier-1 NBBO quotes, and Yahoo Finance intraday bars to compute dealer hedging surfaces (**GEX**, **VEX**, **DEX**, **Charm**), causal **Boundary Flux** regimes, and strictly risk-bounded intraday setups.

---

## Quickstart

Hyperion runs out of the box in fail-closed `PAPER_SHADOW` mode on live CBOE delayed chains and Yahoo Finance intraday bars with **zero required API keys**.

### 1. Local Development (Node.js 20+)

```bash
git clone https://github.com/Cappuccino-san/Hyperion.git
cd Hyperion
npm ci
cp .env.example .env.local
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) (or jump directly to `/gaia`, `/quad`, `/scanner`, `/recap`, or `/guide`).

### 2. Offline Verification & Invariant Harness

Run the full typecheck, zero-warning linter, 18 parallel unit suites, and 175-check institutional execution invariant audit 100% offline:

```bash
npx tsc --noEmit
npm run lint
npm test
```

### 3. Docker Compose (Non-Root Production Stack)

```bash
# Start production web terminal (http://localhost:3000, healthcheck on /api/health)
docker compose up --build -d

# Start web terminal + optional background post-market audit daemon
docker compose --profile audit up --build -d
```

---

## System Architecture

```mermaid
flowchart LR
  subgraph Feeds["Market Data Feeds"]
    CBOE["CBOE Delayed Chains (lib/cboeClient.ts)"]
    Tradier["Tradier Tier-1 NBBO (lib/marketDataService.ts)"]
    Yahoo["Yahoo Finance query1/query2 Failover (lib/yahooFinanceClient.ts)"]
  end

  subgraph Server["Next.js 14 Server & Execution Leader"]
    Env["Fail-Fast Zod Env Guard (lib/env.ts)"]
    API["10 App Router APIs (app/api/*)"]
    Daemon["RTH Live Bot Daemon (instrumentation.ts / lib/liveBotDaemon.ts)"]
    Lease["Cross-Process Single-Leader Lease (lib/executionLease.ts)"]
    Auth["Fail-Closed Admin Auth (lib/adminAuth.ts)"]
  end

  subgraph Quant["Quantitative PDE & Risk Engine"]
    Exposure["Options Exposure & Walls (lib/optionsExposure.ts)"]
    PDE["Spectral PDE Flow-Gamma VWAP (lib/flowGammaVwap.ts)"]
    Zero["Zero 4-Stage Flow Filter & Regime Switcher (lib/zero*.ts)"]
    Scoring["Modular Signal Scoring & OCO Bracket FSM (lib/execution/*)"]
    Supervisor["Agentic Supervisor & Alpha Scorer (lib/agenticSupervisor.ts)"]
  end

  subgraph Outputs["Persistence, Alerts & Cockpit UI"]
    Persist["Durable Persistence (Upstash / Turso / HTTP KV / .cache)"]
    Tape["60s Lossless Dealer-Flow Tape (lib/dealerFlowRecorder.ts)"]
    Discord["Guarded Discord Alerts (lib/discordWebhook.ts)"]
    UI["Cockpit Views (Heatmap 2D/3D, Quad, Gaia + Zero HUD, Scanner, Recap)"]
  end

  Env --> Daemon
  CBOE --> API
  Tradier --> API
  Yahoo --> API
  API --> Daemon
  Lease --> Daemon
  Auth --> API
  API --> Exposure
  Daemon --> PDE
  Exposure --> PDE
  PDE --> Zero
  Zero --> Scoring
  Supervisor --> Scoring
  Scoring --> Persist
  Exposure --> Tape
  Scoring --> Discord
  API --> UI
  Persist --> UI
```

---

## Core Views & Engineering Differentiation

### 1. Heatmap (`/` — 2D Grid & Lazy Three.js 3D Surface)
- **Multi-Expiration Exposure Matrix:** Virtualized strike-by-expiration matrix across `All exp`, `0DTE / Next exp`, `This week`, `OPEX`, and individual expiration dates with dynamic filtered summary metrics (`lib/filteredSummaryMetrics.ts`).
- **3-Stop Signature Color Scale:** Deep Purple (`-γ` short gamma valleys), Teal (near-zero plane), and Bright Gold (`+γ` positive gamma peaks) with a gold star (`★`) marking the **All-exp King Node**.
- **Lazy-Loaded 3D Gamma Mountain (`Surface3DView`):** Dynamically imported Three.js / WebGL topology (`ssr: false`) with upright `+γ` peaks, `-γ` valleys, hover raycasting, and camera presets (`Front`, `Top`, `Side`, `Iso`, `Auto-Rotate`).
- **Structural Walls & Intraday Trajectory:** Real-time **Put Wall**, **Zero γ Flip**, **Call Wall**, and **King Node** cards paired with an interactive range slider and intraday spot-vs-walls chart.

### 2. Quad View (`/quad`)
- **Simultaneous 4-Index Positioning (`SPY`, `QQQ`, `SPXW`, `IWM`):** Side-by-side strike ladders with independent metric (`GEX`, `VEX`, `DEX`, `Charm`) and horizon (`All exp`, `0DTE`, `This week`) controls.

### 3. Gaia & Zero HUD (`/gaia`)
- **Intraday 5m Gamma Matrix (`components/views/GaiaView.tsx` + `components/gaia/*`):** Causal 5-minute candlesticks overlaid with Spectral PDE Flow-VWAP, $\pm 1\sigma$/$\pm 2\sigma$ dispersion bands, `SMA 34 (5m)`, `5D SMA`, `21D EMA`, `55D SMA`, dual **All-exp King** / **Filtered King** tracking, right-gutter GEX/VEX strike profile bars, and a non-repainting MTF divergence strip (`5m`, `30m`, `2H`, `1D`, `1W`).
- **Zero Tactical HUD (`components/gaia/GaiaCallPutBiasHud.tsx`):** 1:1 X-axis-aligned (`padLeft = 24`, `116px` right axis) SVG telemetry featuring the 4-stage `ZeroFlowFilter`, causal `ZeroRegimeSwitcher` (`FOLLOW` / `FADE` / `SIT_OUT`), `THE CALL` segmented RTH ribbon, `BOUNDARY FLUX (J_NET / PE)` histogram, authoritative server `BTO`/`STC` execution markers, and isolated `LIVE | SHADOW` Call Log ledger.

### 4. King Node Scanner (`/scanner`) & Session Recap (`/recap`)
- **50+ Ticker Institutional Universe:** Ranks index ETFs, cash-settled indices (`SPX`, `SPXW`, `NDX`), sector ETFs, and high-beta equities by **Pull Score (0–100)**, **King Strength (0–100)**, and daily 0DTE Playbook setups (`/api/scanner/playbook`).
- **Session Recap & Operator Audit (`/recap`):** Multi-day trade ledger review, post-mortem counterfactual attribution (`lib/agenticSupervisor.ts`), and admin-authenticated reset/export actions (`x-hyperion-admin-token`).

### 5. Guarded Discord Alerts (`/api/discord`)
- SSRF-validated, 1-hour deduplicated (`DiscordAlertDedupCache`), rate-limited Discord webhook dispatcher for structural wall migrations and authoritative `BTO`/`STC` execution notifications.

---

## Quantitative Formulas

- **Gamma Exposure ($\text{GEX}$ in $\$M$):**
  $$\text{GEX}_K = \frac{(\text{OI}_C \cdot \Gamma_C - \text{OI}_P \cdot \Gamma_P) \times 100 \times S^2 \times 0.01}{10^6}$$

- **King Strength Score ($0\text{–}100$):**
  $$\text{King Strength} = \underbrace{\max\left(0, \left(1 - \frac{|\Gamma_2|}{|\Gamma_1|}\right) \times 50\right)}_{\text{Lead Over \#2 Strike (0–50 pts)}} + \underbrace{\min\left(1, \frac{|\Gamma_1| / \sum |\Gamma_i|}{0.25}\right) \times 50}_{\text{Board Concentration Share (0–50 pts)}}$$

- **Daily Expected Move ($\pm 1\sigma$):**
  $$\text{EM}_{1\sigma} = S_{\text{prev}} \times \sigma_{\text{ATM}} \times \sqrt{\frac{1}{252}}$$

- **Spectral PDE Flow-Gamma VWAP & Boundary Flux (`lib/flowGammaVwap.ts`):**
  - **Dollar-Gamma Trade Weight:** $W_i = |\Pi_i \cdot \Gamma_i \cdot S_t^2 \cdot 0.01|$ drives causal Flow-Gamma VWAP and dispersion $\sigma_t$.
  - **Ceiling Share ($\chi \in (0, 1)$ / `ceilingShareChi`):** Normalized probability mass of upper-boundary (Call Wall) absorption vs. lower-boundary (Put Wall) absorption under an advection–diffusion PDE across the active structural corridor.
  - **Net Boundary Flux ($J_{\text{net}}$ / `netFluxJ`):** Signed directional dealer hedging pressure across the corridor; paired with 30-minute windowed impulse flux (`impulseChi`, `deltaNetFlux6Bar`) to detect midday V-reclaims without morning flush lag.
  - **Péclet Number ($\text{Pe}$ / `pecletNumber`):** Dimensionless ratio of advective drift to diffusive volatility; high $|\text{Pe}|$ identifies directional trend advection vs. mean-reverting pin regimes.

---

## Jane Street PDE & RTH Session Invariants (Mandatory)

Hyperion enforces the following hard safety and quantitative invariants across signal generation, broker execution, UI rendering, and CI verification:

1. **Zero Synthetic Candles:** UI HUDs never synthesize mock or sine-wave fallback candles (`resolveRealCandles` returns `[]` while loading).
2. **RTH Entry Window (`09:35–14:30 ET`):** New `BTO` entries are strictly restricted to `575 <= etMins <= 870` (or `09:35–11:30 ET` on NYSE 13:00 early-close sessions such as `2026-11-27` and `2026-12-24`). Zero new entries after 2:30 PM ET.
3. **Mandatory MOC Flat Cutoff (`15:55:00 ET`):** All open positions liquidate at or before `15:55:00 ET` (`12:55:00 ET` on NYSE half-days). Post-close ticks (`>= 16:00 ET`) are dropped.
4. **PDE + Structural Wall Confluence:** Entries require Boundary Flux alignment ($\chi$, $J_{\text{net}}$, $\text{Pe}$), $\ge 1.5\text{R}$ room to the target wall, and $\ge \$1.25$ clearance from opposing walls. Exits trigger within $\$0.25$ of structural target walls with progressive 50%/75% stop ratchets.
5. **Expired Contract Firewall:** Never select contracts with `dte < 0`, `expiration < todayEt`, or crossed/illiquid NBBO quotes (`bid > ask` or spread > 25%).
6. **Strict Small-Account Sizing (`<= $100` / 1-Contract Cap):** Hard capital outlay ceiling of `<= $100.00` (ask `<= $0.99`, 1 contract) with realistic Ask-in / Bid-out execution accounting and global single-slot ticker mutex.
7. **Fail-Closed Execution & Startup Validation:** `HYPERION_EXECUTION_MODE` defaults strictly to `PAPER_SHADOW`. Live brokerage dispatch requires explicit arming (`HYPERION_EXECUTION_MODE=LIVE` + `>=16`-char `HYPERION_LIVE_ARM_TOKEN` + configured broker credentials) enforced both at boot via `lib/env.ts` (Zod) and per order in `lib/brokerExecution.ts`, honoring both `isExecutionHalted` and `executionHalted` kill-switch states.

---

## Project Structure

```text
├── .github/
│   ├── ISSUE_TEMPLATE/              # Structured bug report & feature request templates
│   ├── workflows/
│   │   ├── ci.yml                   # GitHub Actions CI: Gitleaks secret sweep + tsc, lint, test, build
│   │   ├── codeql.yml               # Weekly + PR CodeQL static security analysis (JS/TS)
│   │   └── release-package.yml      # Tag-triggered GHCR multi-stage production container release
│   ├── dependabot.yml               # Grouped weekly npm, github-actions & docker updates
│   └── pull_request_template.md     # Execution-safety invariant checklist & verification matrix
├── .pre-commit-config.yaml          # Local Gitleaks secret blocking & YAML hygiene hooks
├── instrumentation.ts               # Server boot hook: Zod env validation, cold-start hydration & live RTH daemon
├── app/
│   ├── api/
│   │   ├── discord/route.ts         # Guarded Discord alert webhook dispatcher (admin auth + 1h dedup)
│   │   ├── flow-vwap/route.ts       # Spectral PDE Flow-Gamma VWAP intraday series API
│   │   ├── gaia/route.ts            # Live CBOE + 5m/30m/2H/1D/1W Gaia positioning engine
│   │   ├── health/route.ts          # Liveness, execution role/mode, lease & dealer-flow tape telemetry
│   │   ├── options/route.ts         # Tradier & CBOE option chain ingestion & exposure matrix route
│   │   ├── scanner/route.ts         # 50+ ticker King Node & GEX/VEX regime scanner API
│   │   ├── scanner/playbook/route.ts# Daily 0DTE Top 3 Calls / Top 3 Puts playbook API
│   │   ├── session-recap/route.ts   # Historical session ledger & post-mortem attribution API
│   │   ├── signals/route.ts         # Authoritative trade signal ledger & admin-gated mutations
│   │   └── tick/route.ts            # Low-latency live spot tick endpoint (Tradier / Yahoo failover)
│   ├── gaia/page.tsx                # Dedicated Gaia + Zero HUD route
│   ├── guide/page.tsx               # Quantitative methodology & terminal guide route
│   ├── quad/page.tsx                # 4-Index Quad View route
│   ├── recap/page.tsx               # Session Recap & audit route
│   ├── scanner/page.tsx             # King Node Scanner route
│   ├── globals.css                  # Obsidian theme tokens & custom scrollbars
│   ├── layout.tsx                   # Root layout & Hyperion metadata
│   └── page.tsx                     # Primary terminal shell (lazy-loaded non-active views)
├── components/
│   ├── chart/                       # FlowGammaVwapOverlay & TradeExecutionMarkersOverlay
│   ├── gaia/                        # Gaia HUD, Zero tactical telemetry, SVG layers & viewport math
│   ├── header/                      # TopNavBar, TickerNav (50+ tickers), SpotDisplay
│   ├── heatmap/                     # Virtualized 2D HeatmapTable & lazy Three.js Surface3DView
│   ├── intraday/                    # IntradayChart & admin-aware AlertsFeed
│   ├── metrics/                     # MetricsRow summary cards & GammaProgressBar
│   ├── modals/                      # GuideModal & SetupModal (admin token & webhook config)
│   └── views/                       # GaiaView, QuadView, ScannerView, RecapView
├── store/
│   ├── useDashboardStore.ts         # Composed Zustand store + secret-hygiene storage persistence
│   └── slices/                      # types.ts, uiPrefsSlice.ts, executionSlice.ts, marketDataSlice.ts
├── lib/
│   ├── env.ts                       # Centralized fail-fast Zod schema covering all 28 runtime env vars
│   ├── execution/                   # Modular scoring, bracket FSM, contract router, pricing & P&L
│   ├── adminAuth.ts                 # Fail-closed HYPERION_ADMIN_TOKEN request authorization
│   ├── agenticSupervisor.ts         # Drawdown throttling, counterfactual attribution & IC weight decay
│   ├── alphaScorer.ts               # Causal [D-10, D-1] expectancy scoring & microstructural regimes
│   ├── bracketOrderEngine.ts        # OCO bracket initialization & staged momentum time-stops
│   ├── brokerExecution.ts           # ExecutionAdapter (Simulated, Tradier, Robinhood) & kill-switch
│   ├── cboeClient.ts                # CBOE delayed chain fetch & canonical contract normalizer
│   ├── dealerFlowMetrics.ts         # Near-spot ±2% flow aggregation & 25-delta skew math
│   ├── dealerFlowRecorder.ts        # RTH-gated 60s lossless JSONL Dealer-Flow Tape recorder
│   ├── discordWebhook.ts            # SSRF-safe URL validator & 1h/1024-entry dedup cache
│   ├── divergenceDetector.ts        # Non-repainting 3L/3R RSI & MACD pivot divergence detector
│   ├── executionLease.ts            # Cross-process single-leader file lease & heartbeat
│   ├── filteredSummaryMetrics.ts    # Pure expiration-filtered GEX/VEX wall & King derivation
│   ├── flowGammaVwap.ts             # Spectral PDE Flow-Gamma VWAP, chi, J_net & Peclet engine
│   ├── gaiaSessionGuards.ts         # Canonical ET clock formatters, RTH bounds & 2026 NYSE early closes
│   ├── gaiaSignalFsm.ts             # Causal intraday directional state machine
│   ├── liveBotDaemon.ts             # Autonomous RTH evaluation loop & bar-lock ownership
│   ├── marketDataService.ts         # Market-hours checks & Tier-1 NBBO feed integration
│   ├── optionsExposure.ts           # Black-Scholes Greeks & GEX/VEX/DEX/Charm surface math
│   ├── persistenceStore.ts          # Multi-backend durable KV (Upstash/Turso/HTTP/disk) & retention pruning
│   ├── playbookEngine.ts            # 0DTE playbook builder & expected-move target derivation
│   ├── positionSizer.ts             # Strict <=$100 / 1-contract budget enforcement
│   ├── tradeSignalEngine.ts         # End-to-end RTH signal orchestration
│   ├── yahooFinanceClient.ts        # Shared Yahoo Finance ticker mapper & query1->query2 failover
│   ├── zeroFlowFilter.ts            # 4-stage put-hedge noise filter & OPRA print adapter
│   ├── zeroRegimeSwitcher.ts        # Causal FOLLOW/FADE/SIT_OUT switcher & 1DTE Toll Shield
│   ├── zeroShadowLedger.ts          # Isolated Zero Shadow paper-trading ledger
│   └── __tests__/                   # 18 parallel node:test unit, env-parity & regression suites
├── scripts/
│   ├── verifyExecutionInvariants.ts # 175-check institutional execution invariant audit harness
│   ├── autoImprovementDaemon.ts     # Background post-market audit & retention pruning daemon
│   ├── audit10DayBacktest.ts        # 10-day deterministic walk-forward signal audit
│   ├── audit100DayBacktest.ts       # 100-day historical walk-forward audit
│   ├── auditDealerFlowTape.ts       # Dealer-Flow Tape archive integrity auditor
│   └── verifyLiveRoutes.ts          # Live HTTP route smoke verifier
├── Dockerfile                       # Multi-stage Alpine image (deps, development, auditor uid 1001, builder, runner uid 1001)
├── docker-compose.yml               # Production web (runner) + optional audit-daemon (auditor) with shared ./.cache
└── ecosystem.config.js              # PM2 single-leader production process config
```

---

## Environment Variables & Configuration

Bootstrap your local environment from `.env.example`:

```bash
cp .env.example .env.local
```

All **28 runtime environment variables** are validated at Node.js server startup by [`lib/env.ts`](lib/env.ts) (Zod) with zero-drift parity enforced in CI by [`lib/__tests__/envValidation.test.ts`](lib/__tests__/envValidation.test.ts). Hyperion runs cleanly with zero secrets configured (defaulting strictly to `PAPER_SHADOW` mode) and fails fast on malformed URLs, unpaired credentials, or unarmed `LIVE` startup attempts.

### Execution Safety & Access Control (4 keys)

| Variable | Default | Required | Description |
| :--- | :--- | :--- | :--- |
| `HYPERION_EXECUTION_MODE` | `PAPER_SHADOW` | Optional | **Strictly fail-closed.** Accepts `PAPER_SHADOW` or `LIVE`. Live routing requires a `>=16`-char `HYPERION_LIVE_ARM_TOKEN` plus configured broker credentials. |
| `HYPERION_EXECUTION_ROLE` | `auto` (`leader` in `.env.example`) | Optional | Process lease role (`leader`, `observer`, or `auto`). `leader` acquires the single-leader file lease; `observer` stays strictly read-only. |
| `HYPERION_LIVE_ARM_TOKEN` | _(unset)_ | Live only | Explicit `>=16`-character arming token required alongside `HYPERION_EXECUTION_MODE=LIVE` to permit real broker orders. |
| `HYPERION_ADMIN_TOKEN` | _(unset)_ | Prod rec. | Bearer / `x-hyperion-admin-token` secret guarding privileged mutations on `/api/signals` and `/api/discord`. Fails closed in production when unset. |

### Market Data & Historical Backtest Feeds (7 keys)

| Variable | Default | Required | Description |
| :--- | :--- | :--- | :--- |
| `ALPACA_API_KEY` | _(unset)_ | Optional | Alpaca Market Data API key used by `scripts/audit100DayBacktest.ts` (Priority 1 5m RTH bar feed; requires matching secret). |
| `ALPACA_API_SECRET` | _(unset)_ | Optional | Alpaca Market Data API secret paired with `ALPACA_API_KEY`. |
| `APCA_API_KEY_ID` | _(unset)_ | Optional | Official Alpaca SDK alias for `ALPACA_API_KEY` (checked as fallback; requires matching secret). |
| `APCA_API_SECRET_KEY` | _(unset)_ | Optional | Official Alpaca SDK alias for `ALPACA_API_SECRET`. |
| `POLYGON_API_KEY` | _(unset)_ | Optional | Polygon.io API key for Priority 2 historical 5m RTH intraday bar ingestion in walk-forward backtests. |
| `MASSIVE_API_KEY` | _(unset)_ | Optional | Massive market data API key alternative for Priority 2 historical 5m RTH intraday bar ingestion. |
| `TRADIER_API_KEY` | _(unset)_ | Optional | Tradier API key for Tier-1 real-time NBBO option chains and live underlying spot ticks. |

### Broker Execution Adapters (5 keys)

| Variable | Default | Required | Description |
| :--- | :--- | :--- | :--- |
| `TRADIER_ACCESS_TOKEN` | _(unset)_ | Optional | Tradier OAuth access token for broker order execution & position reconciliation (`TradierApiClient`). |
| `TRADIER_ACCOUNT_ID` | _(unset)_ | Optional | Tradier brokerage account identifier used by `TradierApiClient` (requires `TRADIER_ACCESS_TOKEN` or `TRADIER_API_KEY`). |
| `ROBINHOOD_BEARER_TOKEN` | _(unset)_ | Optional | Robinhood bearer token for `RobinhoodApiClient` adapter (read dynamically from env). |
| `ROBINHOOD_AUTH_TOKEN` | _(unset)_ | Optional | Alternate Robinhood auth token fallback checked by `RobinhoodApiClient`. |
| `ROBINHOOD_ACCOUNT_NUMBER` | _(unset)_ | Optional | Robinhood brokerage account number used for order routing & position reconciliation. |

### Durable Persistence & Local Cache (8 keys)

| Variable | Default | Required | Description |
| :--- | :--- | :--- | :--- |
| `UPSTASH_REDIS_REST_URL` | _(unset)_ | Optional | Upstash Redis REST endpoint (`https://...`, highest-priority durable KV backend; requires matching token). |
| `UPSTASH_REDIS_REST_TOKEN` | _(unset)_ | Optional | Upstash Redis REST bearer token paired with `UPSTASH_REDIS_REST_URL`. |
| `TURSO_DATABASE_URL` | _(unset)_ | Optional | Turso / libSQL endpoint (`libsql://...` or `https://...`) for durable trade ledger, intraday cache & alpha priors. |
| `TURSO_AUTH_TOKEN` | _(unset)_ | Optional | Turso authentication token for the libSQL HTTP pipeline. |
| `DATABASE_URL` | _(unset)_ | Optional | Generic PostgreSQL (`postgres://` / `postgresql://`), `libsql://`, or HTTP KV database URL fallback. |
| `HYPERION_DB_HTTP_URL` | _(unset)_ | Optional | Custom HTTP KV proxy base URL (`https://...` or `http://...`) for remote persistence sync. |
| `HYPERION_DB_HTTP_TOKEN` | _(unset)_ | Optional | Bearer token for the custom HTTP KV proxy. |
| `HYPERION_CACHE_DIR` | `./.cache` | Optional | Override local disk cache directory (trade ledgers 14d retention, intraday 7d, append-only `dealer-flow-tape/`). |

### Alerts, Session Recap & Background Daemons (4 keys)

| Variable | Default | Required | Description |
| :--- | :--- | :--- | :--- |
| `DISCORD_WEBHOOK_URL` | _(unset)_ | Optional | Official HTTPS Discord webhook URL (`https://discord.com/api/webhooks/...`) for structural & execution alerts (SSRF-allowlisted). |
| `SESSION_RECAP_PATH` | _(unset)_ | Optional | Optional custom filesystem path for reading/writing session recap archives. |
| `HYPERION_BASE_URL` | `http://127.0.0.1:3000` | Optional | Base URL targeted by background audit and live route verification scripts. |
| `DAEMON_INTERVAL_MS` | `900000` | Optional | Polling interval override (integer `>= 1000` ms) for `scripts/autoImprovementDaemon.ts`. |

---

## Testing, Linting & Secret Scanning

All **18 unit/regression suites** in `lib/__tests__/` execute concurrently via `npx tsx --test`, followed by the **175-check** institutional execution invariant harness. GitHub Actions CI also runs a full-history **Gitleaks** secret sweep on every push and pull request.

```bash
# Run all 18 unit suites (parallel node:test) + 175 execution invariants
npm test

# Run individual CI checks (identical to .github/workflows/ci.yml)
npx tsc --noEmit
npm run lint                  # next lint --max-warnings 0
npm run test:env              # Zod env schema + .env.example zero-drift parity tests
npm run test:unit             # All 18 lib/__tests__/*.test.ts suites in parallel
npm run test:invariants       # scripts/verifyExecutionInvariants.ts (175 checks)
npm run build                 # Production Next.js build

# Enable local pre-commit Gitleaks secret blocking
pre-commit install
pre-commit run --all-files

# Background post-market attribution & audit daemon
npm run daemon:audit
```

---

## Production Deployment

### Docker Compose (Recommended)
Both `web` (`target: runner`) and the optional `audit-daemon` (`target: auditor`) run as non-root `USER nextjs` (`uid 1001:gid 1001`) so shared `./.cache` bind mounts never suffer root-vs-non-root `EACCES` collisions.

```bash
# Start production web terminal (http://localhost:3000, healthcheck on 127.0.0.1:3000/api/health)
docker compose up --build -d

# Start web terminal + background post-market audit daemon
docker compose --profile audit up --build -d

# Validate resolved Compose configuration
docker compose --profile audit config
```

### PM2 (Bare Metal / VPS)

```bash
npm ci
npm run build
pm2 start ecosystem.config.js
pm2 status
```

---

## Latest Release Highlights (v1.0.0)

- **Spectral PDE Flow-Gamma VWAP & Zero Tactical HUD:** Real-time causal Boundary Flux ($\chi$, $J_{\text{net}}$, $\text{Pe}$), 4-stage put-hedge noise filtering, `FOLLOW`/`FADE`/`SIT_OUT` regime switching, and 1:1 X-axis-aligned telemetry on `/gaia`.
- **Fail-Closed Execution & Institutional Invariants:** Strict `PAPER_SHADOW` default, `>=16`-char `HYPERION_LIVE_ARM_TOKEN` arming gate, RTH `09:35–14:30 ET` entry bounds, `15:55:00 ET` MOC flat cutoff, Expired Contract Firewall, and `<= $100` / 1-contract risk cap verified across **18 parallel unit suites** and **175 execution invariants**.
- **Portfolio-Grade CI/CD, Security & Container Releases:** Full-history Gitleaks secret scanning, weekly/PR CodeQL analysis, grouped Dependabot updates, non-root multi-stage Docker stack (`uid 1001`), and automated GHCR image publishing (`ghcr.io/cappuccino-san/hyperion`) on `v*.*.*` tags.

---

## Roadmap

- **Dealer-Flow Tape IC Calibration:** Expand 60-second lossless RTH tape coverage across multi-month regimes to refine causal `alphaScorer` feature weights.
- **Walk-Forward Replay Workbench:** Interactive session scrubber in `/recap` to replay historical 5m bars, Boundary Flux transitions, and counterfactual OCO fills.
- **Multi-Broker Reconciliation Hardening:** Unified live fill reconciliation and heartbeat telemetry across Tradier and Robinhood adapters under armed execution.
- **Signed Container Provenance:** Add SLSA/Sigstore build attestations to `ghcr.io/cappuccino-san/hyperion` release artifacts.

---

## Governance, Licensing & Standards

- [LICENSE](LICENSE): MIT License.
- [SECURITY.md](SECURITY.md): Security policy, fail-closed execution safety standards, private vulnerability disclosure procedure, and response SLAs.
- [CONTRIBUTING.md](CONTRIBUTING.md): Local prerequisites, offline test/lint commands, quantitative invariant guidelines, branch naming, and PR requirements.
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md): Contributor Covenant v2.1.
- [Issue Templates](.github/ISSUE_TEMPLATE/): Structured [bug report](.github/ISSUE_TEMPLATE/bug_report.md) and [feature request](.github/ISSUE_TEMPLATE/feature_request.md) templates.
- [Pull Request Template](.github/pull_request_template.md): Execution-safety checklist and verification matrix.
- [Dependabot Configuration](.github/dependabot.yml): Automated weekly security and dependency updates for `npm`, `github-actions`, and `docker`.

---

## Disclaimer

*For educational and informational purposes only. Not financial advice. Options trading involves substantial risk of loss. Market data may be delayed or inaccurate; trade at your own risk.*
