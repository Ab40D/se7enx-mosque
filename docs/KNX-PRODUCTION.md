# SE7ENX — Production KNX Activation Procedure (P0)

**Owner:** Abdelkhalek Mammeri · Part of the SE7ENX Ecosystem
**Policy decided by the project owner on 2026-12-25.**

## Safety policy (summary)

Production KNX support is a **controlled capability, disabled by default**.
A production installation may open a real KNX bus connection **only after an
explicit, per-installation activation**. Stage mode (`SALAT_STAGE=1`) keeps its
existing behavior. `DRY_RUN` always prevents connections and writes, whatever
the other settings say.

Development never connects to or controls real mosque hardware without the
project owner's explicit authorization.

## Status model (shown in UI, API and logs)

| State | Meaning |
|---|---|
| `not_configured` | KNX is not enabled in the settings — nothing to connect. |
| `disabled_safety_policy` | KNX is configured but the production process has no explicit activation. **No socket is opened.** |
| `connecting` / `connected` / `disconnected` / `error` | Real connection lifecycle (only reachable in stage mode or after activation). |
| `dry_run` | DRY_RUN is active — no connection attempt at all. |

Telegram logging distinguishes:

- **Transport confirmed** — the KNX telegram was transmitted and its transport
  confirmation received.
- **Actuator state verified** — only when an independent status/feedback object
  confirms the physical device state (not implemented yet; planned with BMS
  feedback in P3). Until then every result/log carries
  `transport:'confirmed', actuator:'not_verified'`.

Never treat a successful transport delivery as proof that a physical actuator
operated.

## Activation procedure (production)

1. **Prerequisites**
   - Backup current settings (and verify restore works).
   - Confirm every group address, DPT and value in the KNX settings against the
     real ETS project.
   - Confirm manual overrides exist for every automated group object and that
     emergency/life-safety systems are **never** wired to SE7ENX outputs.
   - Validate the whole configuration in **stage mode** first
     (`SALAT_STAGE=1`, optionally with `SALAT_DRY_RUN=1`).
2. **Enable the flag** — either:
   - environment: `KNX_PRODUCTION_ENABLED=true` (recommended for
     Docker/LXC; accepted values `1/true/yes/on`, disable with
     `0/false/no/off`), **or**
   - settings: `knx.productionEnabled: true` (UI/API settings path).
   The environment variable, when set, always decides.
3. **Verify**: `/api/connections` must report `knxProductionEnabled: true` and
   the KNX state must progress `connecting → connected`. The event history
   shows each telegram as *transport confirmed, actuator not verified*.
4. **First real write**: trigger one harmless, non-critical output (e.g. an
   indicator light) and confirm on the bus/ETS monitor before enabling any
   prayer-schedule automation.
5. **Rollback**: set the flag back to `false` (or unset it) and restart —
   the state returns to `disabled_safety_policy`; no bus traffic is possible.

## Test coverage (requirement matrix)

`tests/knx-production.test.js` + stage-mode suites cover:

- production **default-disabled** (no env, no setting → `disabled_safety_policy`);
- **explicit activation** via environment and via settings value;
- **DRY_RUN always wins** (connection and writes prevented);
- **invalid configuration** (tunnel without router address → `error`);
- **connection failures** (unreachable tunnel endpoint → `error`, never
  `connected`, no writes);
- **Stage compatibility** (existing stage suites + DRY_RUN guard assertions).

## Risks and guarantees

- **Default deny**: a fresh production install cannot emit a single KNX
  telegram, even with KNX fully configured in settings.
- **No silent behavior change**: the state and its reason are visible in the
  UI (`Désactivé (sécurité)`), `/api/connections` and the event log.
- **Validation preserved**: all group-address, individual-address, DPT, value
  and telegram-spacing validations run unchanged.
- **No life-safety exposure by design**: emergency lighting, fire alarms and
  certified protection equipment must never be connected to SE7ENX outputs;
  this is an installation policy enforced by documentation and audit, not by
  software heuristics.
