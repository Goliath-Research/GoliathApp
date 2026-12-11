/*
  Portal resource profiles (domain config — NOT wf workflow engine).
  Archive defaults prefer a named cfg.storage_endpoint (DB SoT).

  The platform creates the table only. Site- and application-specific
  endpoints, credentials, resource profiles and storage profiles are seeded by
  the child application that owns them (its own idempotent seed script). Rows
  that earlier platform versions seeded are left untouched on upgrade.
*/

CREATE SCHEMA IF NOT EXISTS portal;

CREATE TABLE IF NOT EXISTS portal.resource_profile (
  profile_key text NOT NULL PRIMARY KEY,
  profile_type text NOT NULL DEFAULT 's3_object_storage',
  profile_json jsonb NOT NULL,
  status varchar(32) NOT NULL DEFAULT 'ACTIVE',
  created_at_utc timestamptz NOT NULL DEFAULT (now()),
  updated_at_utc timestamptz NULL,
  CHECK (status IN ('ACTIVE','DISABLED'))
);
