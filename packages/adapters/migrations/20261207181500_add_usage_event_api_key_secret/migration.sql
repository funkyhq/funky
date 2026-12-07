-- A tokens event says whose key made the call: the name of the
-- namespace's key the session's pinned config asks for
-- (inference.apiKeySecret), or NULL for the worker's own — which is
-- what every row before this migration used. A name only, as in the
-- config: the value stays in the secret store. A receiver that prices
-- usage needs it, since a call on the namespace's key was paid for on
-- the namespace's account with the vendor.
ALTER TABLE usage_events ADD COLUMN api_key_secret text;
