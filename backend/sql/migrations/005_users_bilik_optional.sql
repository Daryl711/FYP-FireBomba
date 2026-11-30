-- New accounts start with no bilik until an admin assigns one.
--
-- Signup used to drop every new user into bilik 1, so they saw that
-- household's rooms straight away. Signup now stores bilik_id NULL and the app
-- shows a "waiting for an admin" screen until the dashboard assigns a bilik.
-- Existing users keep their current bilik; move any that were only in bilik 1
-- because of the old default by hand.
--
-- Run this file once in the Supabase SQL editor; re-running it is safe.

ALTER TABLE users ALTER COLUMN bilik_id DROP NOT NULL;
