import type { EstateRecord } from "../../../worker-service/src/lifetime/types.ts";

export function estateFixture(estateId: string, organisationId: string): EstateRecord {
  return {
    organisation_id: organisationId, estate_id: estateId, purchase_key: "[fixture]", profile: "individual",
    display_name: "[fixture]", host: "[fixture]", state: "running", stop_reason: null, ready_at: 1, expires_at: null,
    stopped_at: null, destroy_after: null, destroy_hold: null, dispute_open: false, notice_t14_sent_at: null,
    notice_t1_sent_at: null, notice_stop_sent_at: null, notice_export_window_sent_at: null,
    export: { state: "none", built_at: null }, tombstone: null, custom_address: false, record: null,
    window_record_sequence: null, pending_stop_reason: null,
  };
}
