-- Run once as the schema owner to create the login OpenBao uses to issue short-lived
-- goliath_gateway / goliath_portal logins (G2). Supply the password with
--   psql -v issuer_password="$(cat /path/to/file)" -f postgres_issuer_role.sql
-- then let OpenBao rotate it (GOLIATH_PG_ROTATE_ROOT=1 in configure.sh).
\set ON_ERROR_STOP on
SELECT format('CREATE ROLE goliath_openbao LOGIN CREATEROLE PASSWORD %L', :'issuer_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'goliath_openbao') \gexec
SELECT format('ALTER ROLE goliath_openbao WITH LOGIN CREATEROLE PASSWORD %L', :'issuer_password') \gexec
GRANT goliath_gateway TO goliath_openbao WITH ADMIN OPTION;
GRANT goliath_portal TO goliath_openbao WITH ADMIN OPTION;
GRANT pg_signal_backend TO goliath_openbao;
