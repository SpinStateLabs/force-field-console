# Worker stop contract (C-W4-53, M13)

`C4-estate-records.json` is the worker's published stop contract: the estate record shape and the stop/resume cases of
ADR-0170 T3 (rows 7, 8, 10, 13, 16). It is a vendored, byte-for-byte copy and is never edited in place.

- Source: Force-Field FFE repo, `tests/fixtures/contracts/C4-estate-records.json` (contract `specs/contracts/C4-estate-record-and-stop-contract.md`).
- sha256: `fc9cb3ac247fc2dc272b442834c8b7634565902e0dff8c99370a5a21197cb3d0` (pinned in `tests/worker-service/lifetime/vendored-fixture.test.ts`).
- To change it: re-vendor from the FFE source and update the pin and this line together.
