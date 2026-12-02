# Contributing to Hyperion

Thank you for your interest in contributing to **Hyperion**! Hyperion is a real-time institutional options positioning, Spectral PDE Flow-Gamma VWAP, and autonomous paper/shadow execution terminal built with Next.js 14, TypeScript, Tailwind CSS, Zustand, and Three.js.

Because Hyperion models options exposure surfaces, intraday regime transitions, and fail-closed brokerage execution guards, we maintain strict engineering, testing, and security standards across the codebase.

---

## Code of Conduct

All contributors are expected to uphold the [Contributor Covenant v2.1](CODE_OF_CONDUCT.md).

---

## Local Development Setup

### Prerequisites

- **Node.js**: `>= 20.x` (matches `Dockerfile` and `.github/workflows/ci.yml`)
- **npm**: `>= 9.x`
- **Docker & Docker Compose**: optional, for containerized `web` + `audit-daemon` deployments
- **pre-commit** (recommended): enforces local `gitleaks` secret scanning before commits

### Quick Environment Setup

```bash
git clone https://github.com/Cappuccino-san/Hyperion.git
cd Hyperion

# Install dependencies
npm ci

# Bootstrap local environment template (zero secrets required for PAPER_SHADOW mode)
cp .env.example .env.local

# Optional: enable local Gitleaks pre-commit guardrails
pre-commit install

# Start development server at http://localhost:3000
npm run dev
```

---

## Building, Linting & Testing

All verification commands match `.github/workflows/ci.yml` and run **100% offline** with zero live API keys:

```bash
# TypeScript strict typecheck
npx tsc --noEmit

# ESLint (zero warnings allowed)
npm run lint

# Full test suite: all unit/regression suites + 175 execution invariants
npm test

# Production Next.js build
npm run build
```

### Targeted Verification Commands

```bash
# Environment schema & .env.example zero-drift parity tests
npm run test:env

# Unit & regression test suites (parallel node:test via tsx)
npm run test:unit

# 175-check institutional execution invariant audit harness
npm run test:invariants

# Validate Docker Compose configuration (web + optional audit profile)
docker compose --profile audit config
```

---

## Code Standards & Quantitative Invariants

1. **Strict TypeScript & Zero Lint Warnings**: Code must pass `npx tsc --noEmit` and `npm run lint` (`next lint --max-warnings 0`).
2. **Preserve Mandatory Safety Invariants**: Never weaken fail-closed `PAPER_SHADOW` defaults, `HYPERION_LIVE_ARM_TOKEN` enforcement, `HYPERION_ADMIN_TOKEN` guards, RTH `09:35–14:30 ET` entry bounds, `15:55:00 ET` MOC flat cutoffs, Expired Contract Firewalls, or the `<= $100` / 1-contract outlay ceiling.
3. **Zero Synthetic Candles**: UI HUDs and charts must never fabricate synthetic fallback OHLC bars.
4. **Offline Deterministic Tests**: Add unit or invariant regressions in `lib/__tests__/` for every bug fix or quantitative change. Tests must pass without live network calls or real broker credentials.
5. **Secret Hygiene & Zero Env Drift**: Never commit `.env`, `.env.local`, or real tokens. If you add a new `process.env.*` key, add it to `lib/env.ts`, `.env.example`, and the README Environment Variables table — `npm run test:env` enforces zero drift automatically.

---

## Pull Request Guidelines

1. **Branch Naming**:
   - `feat/<description>` for new capabilities
   - `fix/<description>` for bug or quantitative fixes
   - `chore/<description>` for CI, Docker, governance, or docs
   - `refactor/<description>` for structural improvements
2. **Commit Messages**:
   - Use Conventional Commits: `feat:`, `fix:`, `chore:`, `docs:`, `test:`, `refactor:`.
   - Explain *why* a quantitative rule, safety gate, or architecture choice changed.
3. **Pre-Submission Checklist**:
   - Confirm `npx tsc --noEmit`, `npm run lint`, `npm test`, and `npm run build` all pass locally.
   - Ensure no secrets or personal `.env.local` files are staged.
   - Complete `.github/pull_request_template.md` in full.
