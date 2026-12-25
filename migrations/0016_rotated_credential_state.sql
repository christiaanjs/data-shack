-- Latest refresh token (encrypted) for http credentials whose token endpoint rotates it.
ALTER TABLE credentials ADD COLUMN rotated_state TEXT;
