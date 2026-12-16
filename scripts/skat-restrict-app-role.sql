-- Removes the rights to change or empty the SKAT fiscal tables from the role the API connects with.
-- The row triggers already block UPDATE and DELETE; this also blocks TRUNCATE, which triggers do not.
-- It only has effect when the API role is NOT the table owner or a superuser, so run migrations with a
-- separate owner role. Run as that owner after every migration that adds a skat_ table:
--   psql "$OWNER_DATABASE_URL" -v app_role=starpay_app_user -f scripts/skat-restrict-app-role.sql
REVOKE UPDATE, DELETE, TRUNCATE ON
  skat_transactions,
  skat_transaction_lines,
  skat_transaction_payments,
  skat_electronic_journal,
  skat_z_reports,
  skat_fiscal_audit_logs
FROM :"app_role";
