// Test setup only: the global pre-login cap is REQUIRED config with no built-in default (src/lib/authlimit.ts), so the
// suite supplies a value large enough not to interfere. tests/prelogin-cap.test.ts sets its own values per test.
process.env.PRELOGIN_GLOBAL_CAP = "1000000";
