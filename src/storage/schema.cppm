module lim.storage:schema;

namespace lim::storage_detail {

inline constexpr char kMetadataSchema[] = R"SQL(
CREATE TABLE IF NOT EXISTS lim_metadata (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    version INTEGER NOT NULL CHECK (version > 0),
    generation BLOB NOT NULL CHECK (length(generation) = 16)
) @strict@;
)SQL";

inline constexpr char kMigrationV2[] = R"SQL(
CREATE TABLE lim_account (
    id BLOB NOT NULL PRIMARY KEY CHECK (length(id) = 16),
    username TEXT UNIQUE,
    display_name TEXT NOT NULL,
    password_hash TEXT,
    created_at INTEGER NOT NULL DEFAULT 0
) @strict@;

INSERT INTO lim_account(id, display_name)
SELECT DISTINCT account, '预配置账号' FROM lim_device;

ALTER TABLE lim_device ADD COLUMN name TEXT NOT NULL DEFAULT '预配置设备';
ALTER TABLE lim_device ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE lim_device ADD COLUMN last_seen INTEGER NOT NULL DEFAULT 0;
ALTER TABLE lim_conversation ADD COLUMN kind TEXT NOT NULL DEFAULT 'host'
    CHECK (kind IN ('host', 'direct', 'group'));
ALTER TABLE lim_conversation ADD COLUMN title TEXT NOT NULL DEFAULT '';
ALTER TABLE lim_conversation ADD COLUMN direct_key TEXT;
CREATE UNIQUE INDEX lim_conversation_direct_key ON lim_conversation(direct_key);
ALTER TABLE lim_conversation ADD COLUMN created_by BLOB
    CHECK (created_by IS NULL OR length(created_by) = 16);

CREATE TABLE lim_account_member (
    conversation BLOB NOT NULL REFERENCES lim_conversation(id),
    account BLOB NOT NULL REFERENCES lim_account(id),
    joined_after INTEGER NOT NULL CHECK (joined_after >= 0),
    PRIMARY KEY (conversation, account)
) @strict@;

CREATE TABLE lim_auth_session (
    id BLOB NOT NULL PRIMARY KEY CHECK (length(id) = 16),
    account BLOB NOT NULL REFERENCES lim_account(id),
    device BLOB NOT NULL REFERENCES lim_device(id),
    access_digest BLOB NOT NULL UNIQUE CHECK (length(access_digest) = 32),
    refresh_digest BLOB NOT NULL UNIQUE CHECK (length(refresh_digest) = 32),
    access_expires INTEGER NOT NULL,
    refresh_expires INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1))
) @strict@;

CREATE INDEX lim_account_member_account ON lim_account_member(account);
CREATE INDEX lim_auth_session_device ON lim_auth_session(device);
CREATE INDEX lim_account_username ON lim_account(username);
UPDATE lim_metadata SET version = 2 WHERE singleton = 1;
)SQL";

inline constexpr char kSchemaV3[] = R"SQL(
CREATE TABLE lim_account (
    id BLOB NOT NULL PRIMARY KEY CHECK (length(id) = 16),
    username TEXT UNIQUE,
    display_name TEXT NOT NULL,
    password_hash TEXT,
    created_at INTEGER NOT NULL DEFAULT 0
) @strict@;

CREATE TABLE lim_device (
    id BLOB NOT NULL PRIMARY KEY CHECK (length(id) = 16),
    account BLOB NOT NULL REFERENCES lim_account(id),
    credential BLOB NOT NULL UNIQUE CHECK (length(credential) = 16),
    name TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL DEFAULT 0,
    last_seen INTEGER NOT NULL DEFAULT 0,
    revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1))
) @strict@;

CREATE TABLE lim_conversation (
    id BLOB NOT NULL PRIMARY KEY CHECK (length(id) = 16),
    last_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
    retained_after INTEGER NOT NULL DEFAULT 0 CHECK (retained_after BETWEEN 0 AND last_seq),
    kind TEXT NOT NULL DEFAULT 'host' CHECK (kind IN ('host', 'direct', 'group', 'self', 'system')),
    title TEXT NOT NULL DEFAULT '',
    direct_key TEXT UNIQUE,
    created_by BLOB CHECK (created_by IS NULL OR length(created_by) = 16)
) @strict@;

CREATE TABLE lim_member (
    conversation BLOB NOT NULL REFERENCES lim_conversation(id),
    device BLOB NOT NULL REFERENCES lim_device(id),
    joined_after INTEGER NOT NULL CHECK (joined_after >= 0),
    PRIMARY KEY (conversation, device)
) @strict@;

CREATE TABLE lim_account_member (
    conversation BLOB NOT NULL REFERENCES lim_conversation(id),
    account BLOB NOT NULL REFERENCES lim_account(id),
    joined_after INTEGER NOT NULL CHECK (joined_after >= 0),
    PRIMARY KEY (conversation, account)
) @strict@;

CREATE TABLE lim_auth_session (
    id BLOB NOT NULL PRIMARY KEY CHECK (length(id) = 16),
    account BLOB NOT NULL REFERENCES lim_account(id),
    device BLOB NOT NULL REFERENCES lim_device(id),
    access_digest BLOB NOT NULL UNIQUE CHECK (length(access_digest) = 32),
    refresh_digest BLOB NOT NULL UNIQUE CHECK (length(refresh_digest) = 32),
    access_expires INTEGER NOT NULL,
    refresh_expires INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1))
) @strict@;

CREATE TABLE lim_event (
    conversation BLOB NOT NULL REFERENCES lim_conversation(id),
    seq INTEGER NOT NULL CHECK (seq > 0),
    device BLOB NOT NULL REFERENCES lim_device(id),
    client_key BLOB NOT NULL CHECK (length(client_key) = 16),
    format INTEGER NOT NULL CHECK (format IN (0, 1, 2)),
    payload BLOB CHECK (payload IS NULL OR length(payload) BETWEEN 1 AND 65536),
    PRIMARY KEY (conversation, seq),
    UNIQUE (conversation, device, client_key)
) @strict@;

CREATE TABLE lim_contact (
    owner BLOB NOT NULL REFERENCES lim_account(id),
    contact BLOB NOT NULL REFERENCES lim_account(id),
    created_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (owner, contact)
) @strict@;

CREATE TABLE lim_media (
    id BLOB NOT NULL PRIMARY KEY CHECK (length(id) = 16),
    conversation BLOB NOT NULL REFERENCES lim_conversation(id),
    uploader_account BLOB NOT NULL REFERENCES lim_account(id),
    uploader_device BLOB NOT NULL REFERENCES lim_device(id),
    mime_type TEXT NOT NULL,
    filename TEXT NOT NULL DEFAULT '',
    size_bytes INTEGER NOT NULL DEFAULT 0 CHECK (size_bytes BETWEEN 0 AND 20971520),
    complete INTEGER NOT NULL DEFAULT 0 CHECK (complete IN (0, 1)),
    created_at INTEGER NOT NULL DEFAULT 0
) @strict@;

CREATE TABLE lim_media_chunk (
    media BLOB NOT NULL REFERENCES lim_media(id) ON DELETE CASCADE,
    chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0),
    content BLOB NOT NULL CHECK (length(content) BETWEEN 1 AND 524288),
    PRIMARY KEY (media, chunk_index)
) @strict@;

CREATE INDEX lim_member_device ON lim_member(device);
CREATE INDEX lim_account_member_account ON lim_account_member(account);
CREATE INDEX lim_auth_session_device ON lim_auth_session(device);
CREATE INDEX lim_account_username ON lim_account(username);
CREATE INDEX lim_contact_owner ON lim_contact(owner);
CREATE INDEX lim_media_conversation ON lim_media(conversation);
)SQL";

inline constexpr char kMigrationV3Sqlite[] = R"SQL(
CREATE TABLE lim_conversation_v3 (
    id BLOB NOT NULL PRIMARY KEY CHECK (length(id) = 16),
    last_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
    retained_after INTEGER NOT NULL DEFAULT 0 CHECK (retained_after BETWEEN 0 AND last_seq),
    kind TEXT NOT NULL DEFAULT 'host' CHECK (kind IN ('host', 'direct', 'group', 'self', 'system')),
    title TEXT NOT NULL DEFAULT '',
    direct_key TEXT UNIQUE,
    created_by BLOB CHECK (created_by IS NULL OR length(created_by) = 16)
) @strict@;

INSERT INTO lim_conversation_v3(id, last_seq, retained_after, kind, title, direct_key, created_by)
SELECT id, last_seq, retained_after, kind, title, direct_key, created_by FROM lim_conversation;

DROP TABLE lim_conversation;
ALTER TABLE lim_conversation_v3 RENAME TO lim_conversation;

CREATE TABLE lim_contact (
    owner BLOB NOT NULL REFERENCES lim_account(id),
    contact BLOB NOT NULL REFERENCES lim_account(id),
    created_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (owner, contact)
) @strict@;

CREATE TABLE lim_media (
    id BLOB NOT NULL PRIMARY KEY CHECK (length(id) = 16),
    conversation BLOB NOT NULL REFERENCES lim_conversation(id),
    uploader_account BLOB NOT NULL REFERENCES lim_account(id),
    uploader_device BLOB NOT NULL REFERENCES lim_device(id),
    mime_type TEXT NOT NULL,
    filename TEXT NOT NULL DEFAULT '',
    size_bytes INTEGER NOT NULL DEFAULT 0 CHECK (size_bytes BETWEEN 0 AND 20971520),
    complete INTEGER NOT NULL DEFAULT 0 CHECK (complete IN (0, 1)),
    created_at INTEGER NOT NULL DEFAULT 0
) @strict@;

CREATE TABLE lim_media_chunk (
    media BLOB NOT NULL REFERENCES lim_media(id) ON DELETE CASCADE,
    chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0),
    content BLOB NOT NULL CHECK (length(content) BETWEEN 1 AND 524288),
    PRIMARY KEY (media, chunk_index)
) @strict@;

CREATE INDEX lim_contact_owner ON lim_contact(owner);
CREATE INDEX lim_media_conversation ON lim_media(conversation);
UPDATE lim_metadata SET version = 3 WHERE singleton = 1;
)SQL";

inline constexpr char kMigrationV3Postgres[] = R"SQL(
ALTER TABLE lim_conversation DROP CONSTRAINT IF EXISTS lim_conversation_kind_check;
ALTER TABLE lim_conversation ADD CONSTRAINT lim_conversation_kind_check
    CHECK (kind IN ('host', 'direct', 'group', 'self', 'system'));

CREATE TABLE lim_contact (
    owner BLOB NOT NULL REFERENCES lim_account(id),
    contact BLOB NOT NULL REFERENCES lim_account(id),
    created_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (owner, contact)
) @strict@;

CREATE TABLE lim_media (
    id BLOB NOT NULL PRIMARY KEY CHECK (length(id) = 16),
    conversation BLOB NOT NULL REFERENCES lim_conversation(id),
    uploader_account BLOB NOT NULL REFERENCES lim_account(id),
    uploader_device BLOB NOT NULL REFERENCES lim_device(id),
    mime_type TEXT NOT NULL,
    filename TEXT NOT NULL DEFAULT '',
    size_bytes INTEGER NOT NULL DEFAULT 0 CHECK (size_bytes BETWEEN 0 AND 20971520),
    complete INTEGER NOT NULL DEFAULT 0 CHECK (complete IN (0, 1)),
    created_at INTEGER NOT NULL DEFAULT 0
) @strict@;

CREATE TABLE lim_media_chunk (
    media BLOB NOT NULL REFERENCES lim_media(id) ON DELETE CASCADE,
    chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0),
    content BLOB NOT NULL CHECK (length(content) BETWEEN 1 AND 524288),
    PRIMARY KEY (media, chunk_index)
) @strict@;

CREATE INDEX lim_contact_owner ON lim_contact(owner);
CREATE INDEX lim_media_conversation ON lim_media(conversation);
UPDATE lim_metadata SET version = 3 WHERE singleton = 1;
)SQL";

inline constexpr char kMigrationV4Sqlite[] = R"SQL(
CREATE TABLE lim_device_v4 (
    id BLOB NOT NULL PRIMARY KEY CHECK (length(id) = 16),
    account BLOB NOT NULL REFERENCES lim_account(id),
    credential BLOB NOT NULL UNIQUE CHECK (length(credential) = 16),
    name TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL DEFAULT 0,
    last_seen INTEGER NOT NULL DEFAULT 0,
    revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1))
) @strict@;

INSERT INTO lim_device_v4(id, account, credential, name, created_at, last_seen, revoked)
SELECT id, account, credential, name, created_at, last_seen, revoked FROM lim_device;
DROP TABLE lim_device;
ALTER TABLE lim_device_v4 RENAME TO lim_device;

CREATE TABLE lim_event_v4 (
    conversation BLOB NOT NULL REFERENCES lim_conversation(id),
    seq INTEGER NOT NULL CHECK (seq > 0),
    device BLOB NOT NULL REFERENCES lim_device(id),
    client_key BLOB NOT NULL CHECK (length(client_key) = 16),
    format INTEGER NOT NULL CHECK (format IN (0, 1, 2, 3)),
    payload BLOB CHECK (payload IS NULL OR length(payload) BETWEEN 1 AND 1048576),
    PRIMARY KEY (conversation, seq),
    UNIQUE (conversation, device, client_key)
) @strict@;

INSERT INTO lim_event_v4(conversation, seq, device, client_key, format, payload)
SELECT conversation, seq, device, client_key, format, payload FROM lim_event;
DROP TABLE lim_event;
ALTER TABLE lim_event_v4 RENAME TO lim_event;
)SQL";

inline constexpr char kMigrationV4Postgres[] = R"SQL(
ALTER TABLE lim_device ALTER COLUMN name SET DEFAULT '';
ALTER TABLE lim_device DROP CONSTRAINT IF EXISTS lim_device_account_fkey;
ALTER TABLE lim_device ADD CONSTRAINT lim_device_account_fkey
    FOREIGN KEY (account) REFERENCES lim_account(id);
ALTER TABLE lim_conversation DROP CONSTRAINT IF EXISTS lim_conversation_created_by_check;
ALTER TABLE lim_conversation ADD CONSTRAINT lim_conversation_created_by_check
    CHECK (created_by IS NULL OR length(created_by) = 16);
ALTER TABLE lim_event DROP CONSTRAINT lim_event_format_check;
ALTER TABLE lim_event ADD CONSTRAINT lim_event_format_check CHECK (format IN (0, 1, 2, 3));
ALTER TABLE lim_event DROP CONSTRAINT lim_event_payload_check;
ALTER TABLE lim_event ADD CONSTRAINT lim_event_payload_check
    CHECK (payload IS NULL OR length(payload) BETWEEN 1 AND 1048576);
)SQL";

inline constexpr char kSchemaV4Additions[] = R"SQL(
ALTER TABLE lim_conversation ADD COLUMN profile TEXT NOT NULL DEFAULT 'host'
    CHECK (profile IN ('host', 'mls'));
ALTER TABLE lim_conversation ADD COLUMN group_instance_id BLOB
    CHECK ((profile = 'host' AND group_instance_id IS NULL) OR
           (profile = 'mls' AND group_instance_id IS NOT NULL AND length(group_instance_id) = 16));
ALTER TABLE lim_conversation ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0 CHECK (epoch >= 0);
ALTER TABLE lim_conversation ADD COLUMN rekey_required INTEGER NOT NULL DEFAULT 0
    CHECK (rekey_required IN (0, 1));
ALTER TABLE lim_conversation ADD COLUMN client_create_key BLOB
    CHECK (client_create_key IS NULL OR length(client_create_key) = 16);
CREATE UNIQUE INDEX lim_conversation_client_create_key
    ON lim_conversation(created_by, client_create_key);
CREATE UNIQUE INDEX lim_conversation_group_instance ON lim_conversation(group_instance_id);

ALTER TABLE lim_event ADD COLUMN kind INTEGER NOT NULL DEFAULT 0 CHECK (kind IN (0, 1));
ALTER TABLE lim_event ADD COLUMN group_instance_id BLOB
    CHECK (group_instance_id IS NULL OR length(group_instance_id) = 16);
ALTER TABLE lim_event ADD COLUMN epoch INTEGER CHECK (epoch IS NULL OR epoch >= 0);
ALTER TABLE lim_event ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE lim_event ADD COLUMN commit_intent BLOB CHECK (
    (format IN (0, 1, 2) AND kind = 0 AND group_instance_id IS NULL AND epoch IS NULL
     AND commit_intent IS NULL) OR
    (format = 3 AND group_instance_id IS NOT NULL AND epoch IS NOT NULL AND (
        (kind = 0 AND commit_intent IS NULL) OR
        (kind = 1 AND ((payload IS NULL AND commit_intent IS NULL) OR
                      (payload IS NOT NULL AND commit_intent IS NOT NULL)))
    ))
);

CREATE TABLE lim_identity_key (
    account BLOB NOT NULL PRIMARY KEY REFERENCES lim_account(id),
    identity_pub BLOB NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT 0
) @strict@;

CREATE TABLE lim_device_cert (
    device BLOB NOT NULL PRIMARY KEY REFERENCES lim_device(id),
    account BLOB NOT NULL REFERENCES lim_account(id),
    signing_pub BLOB NOT NULL,
    cert_bytes BLOB NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
) @strict@;
CREATE INDEX lim_device_cert_account ON lim_device_cert(account);

CREATE TABLE lim_key_package (
    id BLOB NOT NULL PRIMARY KEY CHECK (length(id) = 16),
    account BLOB NOT NULL REFERENCES lim_account(id),
    device BLOB NOT NULL REFERENCES lim_device(id),
    cipher_suite INTEGER NOT NULL,
    package_bytes BLOB NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    claimed INTEGER NOT NULL DEFAULT 0 CHECK (claimed IN (0, 1))
) @strict@;
CREATE INDEX lim_key_package_device ON lim_key_package(device, claimed, expires_at);
CREATE INDEX lim_key_package_available_account
    ON lim_key_package(account, device, expires_at, id) WHERE claimed = 0;

CREATE TABLE lim_mls_welcome (
    conversation BLOB NOT NULL REFERENCES lim_conversation(id),
    epoch INTEGER NOT NULL CHECK (epoch >= 0),
    device BLOB NOT NULL REFERENCES lim_device(id),
    welcome_bytes BLOB NOT NULL,
    join_seq INTEGER NOT NULL CHECK (join_seq >= 0),
    created_at INTEGER NOT NULL,
    delivered INTEGER NOT NULL DEFAULT 0 CHECK (delivered IN (0, 1)),
    PRIMARY KEY (conversation, epoch, device)
) @strict@;
CREATE INDEX lim_mls_welcome_device ON lim_mls_welcome(conversation, device, epoch);
CREATE INDEX lim_media_pending ON lim_media(created_at) WHERE complete = 0;
)SQL";

inline constexpr char kProfileTriggerSqlite[] = R"SQL(
CREATE TRIGGER lim_conversation_immutable_profile
BEFORE UPDATE OF profile ON lim_conversation
WHEN NEW.profile <> OLD.profile
BEGIN
    SELECT RAISE(ABORT, 'conversation profile is immutable');
END;
)SQL";

inline constexpr char kProfileTriggerPostgres[] = R"SQL(
CREATE FUNCTION lim_reject_profile_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'conversation profile is immutable';
END;
$$;
CREATE TRIGGER lim_conversation_immutable_profile
BEFORE UPDATE OF profile ON lim_conversation
FOR EACH ROW WHEN (NEW.profile IS DISTINCT FROM OLD.profile)
EXECUTE FUNCTION lim_reject_profile_change();
)SQL";

inline constexpr char kMigrationV5[] = R"SQL(
ALTER TABLE lim_contact ADD COLUMN remark TEXT NOT NULL DEFAULT '';
ALTER TABLE lim_contact ADD COLUMN group_tag TEXT NOT NULL DEFAULT '';
ALTER TABLE lim_contact ADD COLUMN starred INTEGER NOT NULL DEFAULT 0
    CHECK (starred IN (0, 1));
ALTER TABLE lim_contact ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;

CREATE TABLE lim_contact_request (
    id BLOB NOT NULL PRIMARY KEY CHECK (length(id) = 16),
    from_account BLOB NOT NULL REFERENCES lim_account(id),
    to_account BLOB NOT NULL REFERENCES lim_account(id),
    note TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'rejected', 'canceled')),
    created_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0
) @strict@;

CREATE UNIQUE INDEX lim_contact_request_pending ON lim_contact_request(from_account, to_account)
    WHERE status = 'pending';
CREATE INDEX lim_contact_request_incoming ON lim_contact_request(to_account, updated_at, id);
CREATE INDEX lim_contact_request_outgoing ON lim_contact_request(from_account, updated_at, id);

CREATE TABLE lim_block (
    owner BLOB NOT NULL REFERENCES lim_account(id),
    blocked BLOB NOT NULL REFERENCES lim_account(id),
    created_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (owner, blocked)
) @strict@;

CREATE TABLE lim_account_prefs (
    account BLOB NOT NULL PRIMARY KEY REFERENCES lim_account(id),
    direct_policy TEXT NOT NULL DEFAULT 'everyone'
        CHECK (direct_policy IN ('everyone', 'contacts_only')),
    call_policy TEXT NOT NULL DEFAULT 'contacts_only'
        CHECK (call_policy IN ('everyone', 'contacts_only', 'nobody')),
    updated_at INTEGER NOT NULL DEFAULT 0
) @strict@;
)SQL";

inline constexpr char kMigrationV6[] = R"SQL(
CREATE TABLE lim_login_email (
    account BLOB PRIMARY KEY NOT NULL REFERENCES lim_account(id),
    email TEXT NOT NULL UNIQUE
) @strict@;
CREATE TABLE lim_github_login (
    issuer TEXT NOT NULL,
    subject INTEGER NOT NULL CHECK (subject > 0),
    handle TEXT NOT NULL,
    account BLOB UNIQUE NOT NULL REFERENCES lim_account(id),
    PRIMARY KEY (issuer, subject)
) @strict@;
CREATE TABLE lim_login_ticket (
    digest BLOB PRIMARY KEY NOT NULL CHECK (length(digest) = 32),
    account BLOB REFERENCES lim_account(id),
    issuer TEXT NOT NULL, subject INTEGER NOT NULL, handle TEXT NOT NULL,
    expires INTEGER NOT NULL
) @strict@;
CREATE INDEX lim_login_ticket_expiry ON lim_login_ticket(expires);
CREATE TABLE lim_read_position (
    account BLOB NOT NULL REFERENCES lim_account(id),
    conversation BLOB NOT NULL REFERENCES lim_conversation(id),
    seq INTEGER NOT NULL CHECK (seq >= 0),
    PRIMARY KEY (account, conversation)
) @strict@;
-- Existing installations had no durable receipt. Start at the migration high-water mark.
INSERT INTO lim_read_position(account, conversation, seq)
SELECT m.account, c.id, c.last_seq FROM lim_account_member m
JOIN lim_conversation c ON c.id = m.conversation
UNION
SELECT d.account, c.id, c.last_seq FROM lim_member m
JOIN lim_device d ON d.id = m.device JOIN lim_conversation c ON c.id = m.conversation;
)SQL";

inline constexpr char kMigrationV7[] = R"SQL(
CREATE TABLE lim_passkey_challenge (
    challenge TEXT PRIMARY KEY NOT NULL CHECK (length(challenge) = 64),
    origin TEXT NOT NULL,
    new_account BLOB CHECK (length(new_account) = 16),
    expires INTEGER NOT NULL
) @strict@;
CREATE INDEX lim_passkey_challenge_expiry ON lim_passkey_challenge(expires);
CREATE TABLE lim_passkey (
    rp_id TEXT NOT NULL,
    credential_id BLOB NOT NULL CHECK (length(credential_id) BETWEEN 1 AND 1023),
    account BLOB NOT NULL REFERENCES lim_account(id),
    algorithm INTEGER NOT NULL CHECK (algorithm IN (-7, -257)),
    public_key BLOB NOT NULL CHECK (length(public_key) BETWEEN 1 AND 512),
    backup_eligible INTEGER NOT NULL CHECK (backup_eligible IN (0, 1)),
    counter INTEGER NOT NULL CHECK (counter BETWEEN 0 AND 4294967295),
    PRIMARY KEY (rp_id, credential_id)
) @strict@;
)SQL";

} // namespace lim::storage_detail
