---
name: Bug Report
about: Report a defect, quantitative discrepancy, or UI/execution issue in Hyperion
title: "[BUG]: "
labels: ["bug"]
assignees: ""
---

### Component Affected
- [ ] Quantitative PDE / Options Exposure Engine (`lib/flowGammaVwap.ts`, `lib/optionsExposure.ts`)
- [ ] Execution, Risk Gates & Broker Adapters (`lib/brokerExecution.ts`, `lib/execution/*`)
- [ ] Market Data Ingestion & Failover (`lib/cboeClient.ts`, `lib/yahooFinanceClient.ts`, `lib/marketDataService.ts`)
- [ ] Persistence, Execution Lease & Dealer-Flow Tape (`lib/persistenceStore.ts`, `lib/executionLease.ts`, `lib/dealerFlowRecorder.ts`)
- [ ] Cockpit UI & Views (`Heatmap 2D/3D`, `Quad`, `Gaia + Zero HUD`, `Scanner`, `Recap`)
- [ ] API Routes & Auth (`app/api/*`, `lib/adminAuth.ts`, `lib/env.ts`)
- [ ] Docker / CI / Packaging

### Describe the Bug
A clear and concise description of the defect. If this involves a quantitative calculation or execution-safety invariant (e.g., RTH entry window, MOC flat cutoff, expired contract filtering, or exposure wall math), state the expected vs. observed result.

### Market & Session Context (If Applicable)
- **Ticker(s)**: [e.g. SPY, QQQ, SPXW, NVDA]
- **Session Date / Time (ET)**: [e.g. 2026-12-02 10:15 ET]
- **Execution Mode**: [e.g. `PAPER_SHADOW`]
- **Data Feed**: [e.g. CBOE Delayed + Yahoo / Tradier NBBO]

### Steps to Reproduce
1. Run command `...` or navigate to `...`
2. Trigger condition `...`
3. Observe error or unexpected state `...`

### Expected Behavior
A clear and concise description of what you expected to happen.

### Environment Details
- **OS**: [e.g. Linux Ubuntu 24.04, macOS 15, Windows 11]
- **Node.js Version**: [e.g. 20.x]
- **Deployment Mode**: [e.g. `npm run dev`, Docker Compose, PM2]

### Additional Context
Attach sanitized logs or screenshots here. **Never paste real API keys, broker tokens, or `.env.local` contents.**
