# Hyperion — Quant Options, PDE Flow-VWAP & Gamma Intelligence Terminal

**Hyperion** is a real-time institutional options positioning, Spectral PDE Flow-Gamma VWAP, and autonomous paper/shadow execution terminal built with Next.js 14, TypeScript, Tailwind CSS, Zustand, and Three.js. It ingests live CBOE delayed option chains, Tradier Tier-1 NBBO quotes, and Yahoo Finance intraday bars to compute dealer hedging surfaces (**GEX**, **VEX**, **DEX**, **Charm**), causal **Boundary Flux** regimes, and strictly risk-bounded intraday setups.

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

## Core Views & Capabilities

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
7. **Fail-Closed Execution Safety:** `HYPERION_EXECUTION_MODE` defaults strictly to `PAPER_SHADOW`. Live brokerage dispatch requires explicit arming (`LIVE_BROKER` + `HYPERION_LIVE_ARM_TOKEN`) and honors both `isExecutionHalted` and `executionHalted` kill-switch states.

---

## Project Structure

```text
├── .github/workflows/
│   └── ci.yml                       # GitHub Actions CI: tsc, lint (--max-warnings 0), npm test, next build
├── instrumentation.ts               # Next.js server boot hook: cold-start hydration & live RTH daemon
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
│   ├── gaia/
│   │   ├── constants.ts             # Shared GAIA_CHART_PAD_LEFT=24, RIGHT_AXIS=116, MIN_SEP=15
│   │   ├── math/                    # viewportProjection.ts, labelCollision.ts, gaiaDatasetBuilder.ts
│   │   ├── layers/                  # FlowVwapBandsLayer, FluxHistogramLayer, ServerExecutionMarkersLayer
│   │   ├── CallLogPanel.tsx         # Memoized LIVE | SHADOW Call Log wrapper
│   │   ├── GaiaCallPutBiasHud.tsx   # Zero Tactical HUD & X-axis-locked THE CALL ribbon
│   │   ├── GaiaControlHeader.tsx    # Scheme selector, ticker loader, Greek/exp/scope/zoom toolbar
│   │   ├── GaiaMtfDivergenceStrip.tsx # Non-occluding 5m|30m|2H|1D|1W divergence strip
│   │   ├── GaiaPreChartTelemetryStrip.tsx # Dual King pills, King Trap guardrail, MA & book readouts
│   │   ├── PrzmTacticalHud.tsx      # Top deck, call ledger evaluation & public scoreboard
│   │   └── useGaiaLivePolling.ts    # Abort-safe live polling, URL sync & 800ms tick updates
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
│   ├── execution/
│   │   ├── scoring/                 # barFeatures.ts, btoVetoGates.ts, flowTriggerTracker.ts, walkForwardCalibration.ts
│   │   ├── bracketStateMachine.ts   # Deterministic OCO bracket & 15:55 MOC lifecycle FSM
│   │   ├── contractRouter.ts        # Small-account contract selector, expired firewall & SPXW->SPY proxy
│   │   ├── discordGateway.ts        # BTO/STC alert formatting & backfill suppression firewall
│   │   ├── ledgerCommit.ts          # Atomic ledger updates & post-trade state transitions
│   │   ├── optionPricing.ts         # Black-Scholes IV calibration & live NBBO bid/ask pricing
│   │   ├── pnlAccounting.ts         # Ask-in / Bid-out P&L & MFE/MAE reconciliation
│   │   ├── profitRatchet.ts         # 50%/75% progressive stop ratchets & wall-proximity exits
│   │   ├── signalScoring.ts         # Barrel re-export for modular signal scoring pipeline
│   │   └── types.ts                 # Shared execution & signal types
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
│   └── __tests__/                   # 17 parallel node:test unit & regression suites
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

## Environment Variables (`.env.example`)

Copy `.env.example` to `.env.local` for local development. Hyperion works out of the box on live CBOE delayed chains + Yahoo Finance intraday bars with zero required secrets.

### Execution Safety & Access Control

| Variable | Default | Required | Description |
| :--- | :--- | :--- | :--- |
| `HYPERION_EXECUTION_MODE` | `PAPER_SHADOW` | Optional | **Strictly fail-closed.** Defaults to `PAPER_SHADOW`. Live broker routing requires `LIVE_BROKER` + valid arming token. |
| `HYPERION_EXECUTION_ROLE` | `leader` | Optional | Process role (`leader` runs the RTH signal daemon under a cross-process lease; `observer` stays read-only). |
| `HYPERION_LIVE_ARM_TOKEN` | _(unset)_ | Live only | Explicit arming token required alongside `HYPERION_EXECUTION_MODE=LIVE_BROKER` to permit real broker orders. |
| `HYPERION_ADMIN_TOKEN` | _(unset)_ | Prod rec. | Bearer / `x-hyperion-admin-token` secret guarding privileged mutations on `/api/signals` and `/api/discord`. Fails closed in production when unset. |

### Market Data Feeds & Broker Adapters

| Variable | Default | Required | Description |
| :--- | :--- | :--- | :--- |
| `TRADIER_API_KEY` | _(unset)_ | Optional | Tradier API key for Tier-1 real-time NBBO option chains and live spot ticks. |
| `TRADIER_ACCESS_TOKEN` | _(unset)_ | Optional | Tradier OAuth access token for broker order execution & position reconciliation (`TradierApiClient`). |
| `TRADIER_ACCOUNT_ID` | _(unset)_ | Optional | Tradier brokerage account identifier used by `TradierApiClient`. |
| `ROBINHOOD_BEARER_TOKEN` | _(unset)_ | Optional | Robinhood bearer token for `RobinhoodApiClient` adapter (read dynamically from env). |
| `ROBINHOOD_AUTH_TOKEN` | _(unset)_ | Optional | Alternate Robinhood auth token fallback checked by `RobinhoodApiClient`. |
| `ROBINHOOD_ACCOUNT_NUMBER` | _(unset)_ | Optional | Robinhood account number used for order routing & position reconciliation. |

### Durable Persistence & Cache

| Variable | Default | Required | Description |
| :--- | :--- | :--- | :--- |
| `UPSTASH_REDIS_REST_URL` | _(unset)_ | Optional | Upstash Redis REST endpoint (highest-priority durable KV backend). |
| `UPSTASH_REDIS_REST_TOKEN` | _(unset)_ | Optional | Upstash Redis REST bearer token. |
| `TURSO_DATABASE_URL` | _(unset)_ | Optional | Turso / libSQL HTTP endpoint for durable trade ledger, intraday cache & alpha priors. |
| `TURSO_AUTH_TOKEN` | _(unset)_ | Optional | Turso authentication token. |
| `DATABASE_URL` | _(unset)_ | Optional | Generic PostgreSQL or HTTP KV database URL fallback. |
| `HYPERION_DB_HTTP_URL` | _(unset)_ | Optional | Custom HTTP KV proxy base URL for remote persistence sync. |
| `HYPERION_DB_HTTP_TOKEN` | _(unset)_ | Optional | Bearer token for the custom HTTP KV proxy. |
| `HYPERION_CACHE_DIR` | `./.cache` | Optional | Override local disk cache directory (trade ledgers 14d retention, intraday 7d, append-only `dealer-flow-tape/`). |

### Alerts, Recap & Background Daemons

| Variable | Default | Required | Description |
| :--- | :--- | :--- | :--- |
| `DISCORD_WEBHOOK_URL` | _(unset)_ | Optional | Default official Discord webhook URL (`https://discord.com/api/webhooks/...`) for structural & execution alerts. |
| `SESSION_RECAP_PATH` | _(unset)_ | Optional | Optional custom path for reading/writing session recap archives. |
| `HYPERION_BASE_URL` | `http://127.0.0.1:3000` | Optional | Base URL targeted by background audit/route verification scripts. |
| `DAEMON_INTERVAL_MS` | _(default)_ | Optional | Polling interval override (in milliseconds) for background audit/daemon loops. |

---

## Getting Started

### Prerequisites
- **Node.js** `20+` (matches `Dockerfile` & `.github/workflows/ci.yml`)
- **npm** `9+`

### Local Development

```bash
git clone https://github.com/Cappuccino-san/Hyperion.git
cd Hyperion
npm install
cp .env.example .env.local
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) (or jump straight to `/gaia`, `/quad`, `/scanner`, `/recap`, `/guide`).

---

## Testing, Linting & Verification

All 17 unit/regression suites in `lib/__tests__/` execute concurrently in a single cross-platform `npx tsx --test` invocation, followed by the 175-check execution invariant harness:

```bash
# Run all 17 unit suites (parallel node:test) + 175 execution invariants
npm test

# Run individual checks (identical to .github/workflows/ci.yml)
npx tsc --noEmit
npm run lint                  # next lint --max-warnings 0
npm run test:unit             # All 17 lib/__tests__/*.test.ts files in parallel
npm run test:invariants       # scripts/verifyExecutionInvariants.ts
npm run build                 # Production Next.js build

# Targeted suite examples
npm run test:execution-guards
npm run test:viewport
npm run test:zero
npm run test:gaia-math
npm run test:contract-router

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

## Disclaimer

*For educational and informational purposes only. Not financial advice. Options trading involves substantial risk of loss. Market data may be delayed or inaccurate; trade at your own risk.*
