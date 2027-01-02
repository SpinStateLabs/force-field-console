// Image eligibility (C-W4-17): the gate the worker applies before `provision` and `upgrade`. See gate.ts and the
// worker README, section "Eligibility".
export * from "./types";
export { EligibilityGate, cmpPair, withdrawnOf, type GateOptions } from "./gate";
export { FilePinStore, PinUnreadable } from "./pin";
export { checkWorkerDeployPolicy, parsePolicy, POLICY_TYPE, type TrustPolicy } from "./policy";
export { computeBound, checkBound, rollbackRule } from "./rollback";
export { verifyIndex, pae } from "./verify";
