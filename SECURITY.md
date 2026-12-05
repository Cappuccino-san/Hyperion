# Security Policy & Vulnerability Reporting

## Financial & Execution Safety Notice

**Hyperion** is a real-time institutional options positioning, Spectral PDE Flow-Gamma VWAP, and autonomous paper/shadow execution terminal with optional brokerage adapter hooks (Tradier, Robinhood) and privileged administrative endpoints (`/api/signals`, `/api/discord`).

Because defects in order routing, risk gates, or credential handling can cause unintended brokerage dispatch or secret exposure:
- Execution defaults strictly fail-closed to `HYPERION_EXECUTION_MODE=PAPER_SHADOW`.
- Any bug that bypasses `HYPERION_EXECUTION_MODE`, `HYPERION_LIVE_ARM_TOKEN`, the global single-slot position mutex, the `$100` / 1-contract outlay ceiling, the Expired Contract Firewall, the emergency kill-switch, `HYPERION_ADMIN_TOKEN` authorization, or Discord webhook SSRF restrictions is treated as a **Critical Security & Execution-Safety Defect**.

---

## Supported Versions

Only the active `main` branch and current release line receive security updates and execution-safety patches:

| Version / Branch | Supported          | Severity Classes Accepted |
| ---------------- | ------------------ | ------------------------- |
| `main` (`0.1.x`) | :white_check_mark: | Critical, High, Medium    |
| Older snapshots  | :x:                | None                      |

---

## Reporting a Vulnerability or Execution-Safety Defect

If you discover a security vulnerability, credential exposure risk, or execution-safety flaw, please **do not open a public GitHub issue**.

### Coordinated Disclosure Procedure

1. **Private Advisory Submission**:
   - Report privately via GitHub Security Advisories: [Report a vulnerability](https://github.com/Cappuccino-san/Hyperion/security/advisories/new)
   - Use a clear title: `[SECURITY] Hyperion - <Component/Module> - <Brief Summary>`

2. **Required Information in Report**:
   - **Component Affected**: (e.g., `lib/brokerExecution.ts`, `lib/adminAuth.ts`, `lib/env.ts`, `lib/discordWebhook.ts`, `app/api/signals/route.ts`, `Dockerfile`)
   - **Vulnerability / Flaw Class**:
     - *Execution Safety Bypass*: Unarmed live broker dispatch, kill-switch bypass, expired contract routing, or position-sizing limit bypass.
     - *Authentication / Access Control*: Bypass of `HYPERION_ADMIN_TOKEN` constant-time verification or unauthorized mutation of signal/alert state.
     - *SSRF / Injection / Secrets*: Discord webhook host bypass, persistence URL injection, or secret leakage in logs/client bundles.
     - *Supply Chain / Container*: Vulnerable runtime dependency or container privilege escalation.
   - **Reproduction Steps**: Minimal test case, payload, or configuration demonstrating the flaw offline.
   - **Impact Assessment**: Potential financial, operational, or credential impact.
   - **Suggested Remediation**: Optional patch or mitigation strategy.

3. **Response Timelines (SLAs)**:
   - **Initial Acknowledgement**: Within 24 hours.
   - **Triage & Severity Assessment**: Within 48 hours.
   - **Remediation & Patch Release**: Within 7 business days for Critical/High execution-safety or security issues.

4. **Coordinated Public Disclosure**:
   - Public disclosure occurs only after a fix has been merged and released on `main`.
   - Credit is provided in release notes unless anonymity is requested.

---

## Secure Engineering Practices

- **Fail-Closed Defaults**: `HYPERION_EXECUTION_MODE` defaults to `PAPER_SHADOW`; `LIVE` mode requires both a `>=16`-character `HYPERION_LIVE_ARM_TOKEN` and configured broker credentials validated by `lib/env.ts`.
- **Fail-Closed Admin Auth**: `lib/adminAuth.ts` enforces constant-time `crypto.timingSafeEqual` checks on `HYPERION_ADMIN_TOKEN` and fails closed in production when unset.
- **Automated Secret Scanning**: GitHub Actions CI runs full-history `gitleaks` scans on every push and pull request; `.pre-commit-config.yaml` blocks secrets prior to local commit.
- **Non-Root Containers**: Both production `runner` and `auditor` Docker stages execute under non-root `USER nextjs` (`uid 1001:gid 1001`).
- **Deterministic Offline Verification**: All unit suites and the 175-check execution invariant harness run 100% offline with zero live brokerage or market-data credentials.
