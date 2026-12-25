# Done
- Plaid off stops existing Plaid syncs at every entry point; per-feed status lines on /finances; one feed failing no longer hides another.
# Blockers
- None.
# Next steps
- Remove this file, open PR, merge to master, set FINANCES_PLAID_ENABLED=false in logicsrc vault coinpayportal--prod and dev2 app.env, verify live.
- After the deploy the merchant vault re-locks: unlock at /dashboard/vault, then Sync now.
