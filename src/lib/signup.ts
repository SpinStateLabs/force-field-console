// Force-Field Console — the registration switch. New accounts only when SIGNUP is "open" (any case); unset, or anything
// else (a typo included), refuses them. Existing accounts sign in either way.
export const SIGNUP_VAR = "SIGNUP";

export function signupOpen(value: string | undefined): boolean {
  return (value ?? "").trim().toLowerCase() === "open";
}
