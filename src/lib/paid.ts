// Force-Field Console — who decides what an account may use.
//
// The switch. ENTITLEMENT_RECORD="enforce" (any case) takes an account's tier, and whether it may run an estate, from
// a signed entitlement record only (docs/entitlement-record.md). Unset, or anything else (a typo included), leaves
// the switch off and access behaves as before, with the tier taken from the billing records. /api/health reports the
// state, so a mistyped value shows.
//
// This is a switch of its own and not the registration switch (src/lib/signup.ts): SIGNUP decides whether NEW
// accounts may be created, this decides what EXISTING accounts may use. Turning it on cuts off every account that
// holds no record, so it must never happen as a side effect of opening or closing registration.
export const ENTITLEMENT_VAR = "ENTITLEMENT_RECORD";

export function recordEnforced(value: string | undefined): boolean {
  return (value ?? "").trim().toLowerCase() === "enforce";
}
