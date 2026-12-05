// Claim → ledger ordering for the public consultation intake, independent of HTTP/Notion so it can
// be exercised against every Edge/DB version combination.
//
// New flow (DB migrated): claim the submission id bound to the payload fingerprint FIRST. A legacy
// row without a fingerprint or a different fingerprint is a conflict (nothing written). Only after a
// 'claimed'/'reconcile' result is the admissions ledger recorded; if that fails on a fresh claim the
// claim is released so an immediate retry recovers.
// Fallback (exactly the bound claim RPC missing: new Edge, old DB): the previous flow — ledger
// (which tolerates its own missing RPC) then the one-argument claim — so intake stays available.

export type LedgerResult = 'recorded' | 'duplicate' | 'ledger_missing' | 'ledger_conflict';

export type ClaimDeps = {
  claimBound: (submissionId: string, fingerprint: string) => Promise<{ missing: true } | { state: unknown }>;
  claimLegacy: (submissionId: string) => Promise<unknown>;
  recordLedger: () => Promise<LedgerResult | unknown>;
  releaseClaim: (submissionId: string) => Promise<void>;
};

export type ClaimDecision =
  | { kind: 'conflict' }
  | { kind: 'completed' }
  | { kind: 'pending' }
  | { kind: 'unavailable' }
  | { kind: 'proceed'; claim: 'claimed' | 'reconcile'; legacy: boolean };

const ledgerOk = (result: unknown) => result === 'recorded' || result === 'duplicate' || result === 'ledger_missing';

function fromClaim(state: unknown, legacy: boolean): ClaimDecision {
  if (state === 'completed') return { kind: 'completed' };
  if (state === 'pending') return { kind: 'pending' };
  if (state === 'claimed' || state === 'reconcile') return { kind: 'proceed', claim: state, legacy };
  if (!legacy && state === 'conflict') return { kind: 'conflict' };
  return { kind: 'unavailable' };
}

export async function claimConsultationIntake(
  request: { submissionId: string; fingerprint: string; recordsLedger: boolean },
  deps: ClaimDeps,
): Promise<ClaimDecision> {
  let bound: { missing: true } | { state: unknown };
  try {
    bound = await deps.claimBound(request.submissionId, request.fingerprint);
  } catch {
    return { kind: 'unavailable' };
  }

  if ('missing' in bound) {
    if (request.recordsLedger) {
      let recorded: unknown;
      try {
        recorded = await deps.recordLedger();
      } catch {
        return { kind: 'unavailable' };
      }
      if (recorded === 'ledger_conflict') return { kind: 'conflict' };
      if (!ledgerOk(recorded)) return { kind: 'unavailable' };
    }
    try {
      return fromClaim(await deps.claimLegacy(request.submissionId), true);
    } catch {
      return { kind: 'unavailable' };
    }
  }

  const decision = fromClaim(bound.state, false);
  if (decision.kind !== 'proceed' || !request.recordsLedger) return decision;

  // A fresh claim is released on any ledger failure so an immediate retry can recover. A reconcile
  // claim is not: Notion may already hold the page and releasing it would allow a duplicate.
  const release = async () => {
    if (decision.claim !== 'claimed') return;
    try { await deps.releaseClaim(request.submissionId); } catch { /* logged by the caller's dep */ }
  };
  let recorded: unknown;
  try {
    recorded = await deps.recordLedger();
  } catch {
    await release();
    return { kind: 'unavailable' };
  }
  if (recorded === 'ledger_conflict') {
    await release();
    return { kind: 'conflict' };
  }
  if (!ledgerOk(recorded)) {
    await release();
    return { kind: 'unavailable' };
  }
  return decision;
}
