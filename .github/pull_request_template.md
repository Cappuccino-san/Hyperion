## Summary of Changes

Provide a concise overview of the motivation, changes introduced, and operational impact on Hyperion.

### Type of Change
- [ ] :bug: Bug fix (non-breaking change fixing a defect or quantitative discrepancy)
- [ ] :sparkles: New feature (non-breaking change adding capability or telemetry)
- [ ] :zap: Performance optimization (UI rendering, memory, or math efficiency)
- [ ] :shield: Security, secret hygiene, or execution-safety hardening
- [ ] :books: Documentation / Governance / Community standards update
- [ ] :hammer_and_wrench: CI/CD, Docker, or developer tooling

---

## Execution Safety & Quantitative Invariants Checklist

Check all applicable items:

- [ ] **Fail-Closed Execution Mode**: `HYPERION_EXECUTION_MODE` still defaults strictly to `PAPER_SHADOW`; live dispatch requires `LIVE` + `>=16`-char `HYPERION_LIVE_ARM_TOKEN` + broker credentials.
- [ ] **RTH & Risk Bounds**: `09:35–14:30 ET` BTO window, `15:55:00 ET` MOC flat cutoff, Expired Contract Firewall, global single-slot mutex, and `<= $100` / 1-contract sizing remain intact.
- [ ] **Zero Synthetic Candles**: UI HUDs render real candles only with no synthetic fallback bars.
- [ ] **Env & Secret Hygiene**: Any new `process.env.*` keys are added to `lib/env.ts`, `.env.example`, and `README.md` with dummy/blank placeholders only (zero real secrets).
- [ ] **Offline Determinism**: All unit suites and the 175-check invariant harness pass 100% offline.

---

## Verification Matrix

| Check | Command | Result |
| :--- | :--- | :--- |
| **TypeScript** | `npx tsc --noEmit` | [ ] Pass |
| **ESLint** | `npm run lint` | [ ] Pass |
| **Unit Suites** | `npm run test:unit` | [ ] Pass |
| **Execution Invariants** | `npm run test:invariants` | [ ] Pass |
| **Production Build** | `npm run build` | [ ] Pass |
| **Secret Scan** | `gitleaks detect --source . --redact` | [ ] Pass |

---

## Related Issues / Tickets

Closes #
