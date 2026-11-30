"""Run the storage contract and CLI demo in disposable local databases."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
import os
from pathlib import Path
import shlex
import sqlite3
import subprocess
from tempfile import TemporaryDirectory
from time import monotonic, sleep

from run_server import run_server, verify_recovery


# Frozen historical schemas. Do not derive these fixtures from the current migrations.
SCHEMA_V1 = """
CREATE TABLE lim_device (
    id BLOB NOT NULL PRIMARY KEY CHECK (length(id) = 16),
    account BLOB NOT NULL CHECK (length(account) = 16),
    credential BLOB NOT NULL UNIQUE CHECK (length(credential) = 16),
    revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1))
) @strict@;

CREATE TABLE lim_conversation (
    id BLOB NOT NULL PRIMARY KEY CHECK (length(id) = 16),
    last_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
    retained_after INTEGER NOT NULL DEFAULT 0 CHECK (retained_after BETWEEN 0 AND last_seq)
) @strict@;

CREATE TABLE lim_member (
    conversation BLOB NOT NULL REFERENCES lim_conversation(id),
    device BLOB NOT NULL REFERENCES lim_device(id),
    joined_after INTEGER NOT NULL CHECK (joined_after >= 0),
    PRIMARY KEY (conversation, device)
) @strict@;

CREATE INDEX lim_member_device ON lim_member(device);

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
"""

SCHEMA_V2 = """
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
    kind TEXT NOT NULL DEFAULT 'host' CHECK (kind IN ('host', 'direct', 'group')),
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

CREATE INDEX lim_member_device ON lim_member(device);
CREATE INDEX lim_account_member_account ON lim_account_member(account);
CREATE INDEX lim_auth_session_device ON lim_auth_session(device);
CREATE INDEX lim_account_username ON lim_account(username);
"""

SCHEMA_V3_TABLES = """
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
"""


SCHEMA_V4_ADDITIONS = """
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
"""


# Frozen predecessor schema for v5-to-current upgrades.
SCHEMA_V5_ADDITIONS = """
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
"""


# Frozen v6 login and read-position tables, before passkeys were added.
SCHEMA_V6_ADDITIONS = """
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
"""


def sql_id(value, postgres):
    encoded = value.to_bytes(16, "little").hex()
    return f"decode('{encoded}', 'hex')" if postgres else f"X'{encoded}'"


def migration_fixture(version, postgres):
    schema = SCHEMA_V1 if version == 1 else SCHEMA_V2
    if version >= 3:
        schema = schema.replace("'host', 'direct', 'group'",
                                "'host', 'direct', 'group', 'self', 'system'") + SCHEMA_V3_TABLES
    if version >= 4:
        schema = schema.replace("format IN (0, 1, 2)", "format IN (0, 1, 2, 3)").replace(
            "BETWEEN 1 AND 65536", "BETWEEN 1 AND 1048576") + SCHEMA_V4_ADDITIONS
        if postgres:
            schema += """
                CREATE FUNCTION lim_reject_profile_change() RETURNS trigger LANGUAGE plpgsql AS $$
                BEGIN
                    RAISE EXCEPTION 'conversation profile is immutable';
                END;
                $$;
                CREATE TRIGGER lim_conversation_immutable_profile
                BEFORE UPDATE OF profile ON lim_conversation
                FOR EACH ROW WHEN (NEW.profile IS DISTINCT FROM OLD.profile)
                EXECUTE FUNCTION lim_reject_profile_change();
            """
        else:
            schema += """
                CREATE TRIGGER lim_conversation_immutable_profile
                BEFORE UPDATE OF profile ON lim_conversation
                WHEN NEW.profile <> OLD.profile
                BEGIN
                    SELECT RAISE(ABORT, 'conversation profile is immutable');
                END;
            """
    if version >= 5:
        schema += SCHEMA_V5_ADDITIONS
    if version >= 6:
        schema += SCHEMA_V6_ADDITIONS
    generation, account, device, credential, room, old_key, current_key = (
        sql_id(value, postgres) for value in (1, 2, 3, 4, 8, 11, 12)
    )
    data = f"""
        CREATE TABLE lim_metadata (
            singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
            version INTEGER NOT NULL CHECK (version > 0),
            generation BLOB NOT NULL CHECK (length(generation) = 16)
        ) @strict@;
        INSERT INTO lim_metadata VALUES (1, {version}, {generation});
    """
    if version >= 2:
        data += f"""
            INSERT INTO lim_account(id, username, display_name, password_hash)
            VALUES ({account}, 'migrated', 'Migrated user', 'fixture-hash');
        """
    def digest(value):
        encoded = (value.to_bytes(16, "little") * 2).hex()
        return f"decode('{encoded}', 'hex')" if postgres else f"X'{encoded}'"

    payload = "decode('00ff41', 'hex')" if postgres else "X'00ff41'"
    data += f"""
        INSERT INTO lim_device(id, account, credential) VALUES ({device}, {account}, {credential});
        INSERT INTO lim_conversation(id, last_seq, retained_after) VALUES ({room}, 2, 1);
        INSERT INTO lim_member VALUES ({room}, {device}, 0);
        INSERT INTO lim_event(conversation, seq, device, client_key, format, payload)
        VALUES ({room}, 1, {device}, {old_key}, 2, NULL),
               ({room}, 2, {device}, {current_key}, 2, {payload});
    """
    if version >= 2:
        data += f"""
            UPDATE lim_conversation SET direct_key = 'legacy-direct' WHERE id = {room};
            INSERT INTO lim_account_member VALUES ({room}, {account}, 0);
            INSERT INTO lim_auth_session(id, account, device, access_digest, refresh_digest,
                                         access_expires, refresh_expires, created_at)
            VALUES ({sql_id(13, postgres)}, {account}, {device}, {digest(14)}, {digest(15)},
                    100, 200, 1);
        """
        if version >= 3:
            data += f"""
                INSERT INTO lim_account(id, username, display_name)
                VALUES ({sql_id(19, postgres)}, 'legacy_contact', 'Legacy contact');
                INSERT INTO lim_contact(owner, contact, created_at) VALUES ({account}, {sql_id(19, postgres)}, 7);
                INSERT INTO lim_media(id, conversation, uploader_account, uploader_device,
                                      mime_type, size_bytes, complete)
                VALUES ({sql_id(16, postgres)}, {room}, {account}, {device}, 'image/png', 3, 1);
                INSERT INTO lim_media_chunk VALUES ({sql_id(16, postgres)}, 0, {payload});
            """
        if version >= 4:
            data += f"INSERT INTO lim_identity_key VALUES ({account}, {payload}, 8);"
        if version >= 6:
            data += f"""
                INSERT INTO lim_login_email VALUES ({account}, 'migrated@example.test');
                INSERT INTO lim_github_login VALUES ('https://github.com', 123, 'migrated', {account});
                INSERT INTO lim_read_position VALUES ({account}, {room}, 2);
            """
    if postgres:
        return (schema + data).replace("BLOB", "BYTEA").replace("INTEGER", "BIGINT").replace(
            "@strict@", "")
    return (schema + data).replace("@strict@", "STRICT")


def migration_queries(version, postgres):
    room = sql_id(8, postgres)
    other = sql_id(17, postgres)
    missing_account = sql_id(18, postgres)
    wrong_size = "decode('00', 'hex')" if postgres else "X'00'"
    queries = [("SELECT version FROM lim_metadata", "7"),
               ("SELECT COUNT(*) FROM lim_passkey", "0"),
               ("SELECT COUNT(*) FROM lim_passkey_challenge", "0"),
               ("SELECT COUNT(*) FROM lim_login_email WHERE email = 'migrated@example.test'",
                "1" if version >= 6 else "0"),
               ("SELECT COUNT(*) FROM lim_github_login WHERE subject = 123",
                "1" if version >= 6 else "0"),
               (f"SELECT seq FROM lim_read_position WHERE conversation = {room}", "2"),
               ("SELECT COUNT(*) FROM lim_event", "2"),
               ("SELECT COUNT(*) FROM lim_account", "2" if version >= 3 else "1"),
               ("SELECT COUNT(*) FROM lim_auth_session", "1" if version >= 2 else "0"),
               ("SELECT COUNT(*) FROM lim_media_chunk", "1" if version >= 3 else "0"),
               ("SELECT COUNT(*) FROM lim_contact_request", "0"),
               ("SELECT COUNT(*) FROM lim_block", "0"),
               ("SELECT COUNT(*) FROM lim_identity_key WHERE updated_at = 8",
                "1" if version >= 4 else "0"),
               ("SELECT COUNT(*) FROM lim_account_prefs", "0"),
               ("SELECT COUNT(*) FROM lim_contact WHERE created_at = 7 AND remark = '' "
                "AND group_tag = '' AND starred = 0 AND updated_at = 0",
                "1" if version >= 3 else "0")]
    forbidden = [
        f"INSERT INTO lim_conversation(id, direct_key) VALUES ({other}, 'legacy-direct')",
        f"UPDATE lim_conversation SET kind = 'invalid' WHERE id = {room}",
        f"UPDATE lim_conversation SET created_by = {wrong_size} WHERE id = {room}",
        f"UPDATE lim_conversation SET profile = 'mls', group_instance_id = {other} WHERE id = {room}",
        f"UPDATE lim_device SET account = {missing_account}",
        "UPDATE lim_event SET format = 4",
        "UPDATE lim_event SET format = 3",
        f"INSERT INTO lim_account_prefs(account, direct_policy) VALUES ({sql_id(2, postgres)}, 'nobody')",
        f"INSERT INTO lim_contact_request(id, from_account, to_account, status) "
        f"VALUES ({other}, {sql_id(2, postgres)}, {missing_account}, 'pending')",
    ]
    if version >= 3:
        forbidden.append("UPDATE lim_contact SET starred = 2")
    # The v1 schema originally had no direct key. Add one after migration to check uniqueness.
    seed = f"UPDATE lim_conversation SET direct_key = 'legacy-direct' WHERE id = {room}"
    return queries, forbidden, seed


def run(argv, **kwargs):
    subprocess.run(argv, check=True, timeout=60, **kwargs)


def run_contract(argv, execute_sql, install_fault, remove_fault, **kwargs):
    run(argv, **kwargs)
    print("transaction rollback, retry and schema version guard", flush=True)
    execute_sql(install_fault)
    run([*argv, "write-reject"], **kwargs)
    execute_sql(remove_fault)
    run([*argv, "write-retry"], **kwargs)
    execute_sql("UPDATE lim_metadata SET version = 999")
    run([*argv, "unknown-schema"], **kwargs)


def run_demo(argv, **kwargs):
    def expect(arguments, stdout="", stderr="", code=0):
        command = [*argv, *arguments]
        result = subprocess.run(command, capture_output=True, encoding="utf-8",
                                timeout=10, **kwargs)
        expected = (code, stdout, stderr)
        actual = (result.returncode, result.stdout, result.stderr)
        if actual != expected:
            raise AssertionError(f"{arguments!r}: expected {expected!r}, got {actual!r}")

    expect(["init"], "ready room=demo members=alice,bob\n")
    expect(["send", "alice", "1", "你好，Bob"], "accepted seq=1 replayed=false\n")
    expect(["read", "bob", "0"],
           'event seq=1 sender=alice text="你好，Bob"\npage up_to=1 next_after=1\n')
    expect(["send", "bob", "1", 'Hello "Alice"\n'],
           "accepted seq=2 replayed=false\n")
    expect(["init"], "ready room=demo members=alice,bob\n")
    expect(["send", "alice", "1", "你好，Bob"], "accepted seq=1 replayed=true\n")
    expect(["send", "alice", "1", "different"],
           stderr="lim_demo: idempotency_conflict\n", code=1)
    expect(["read", "alice", "0", "1"],
           'event seq=1 sender=alice text="你好，Bob"\npage up_to=1 next_after=1\n')
    expect(["read", "alice", "1"],
           r'event seq=2 sender=bob text="Hello \"Alice\"\u000a"' "\n"
           "page up_to=2 next_after=2\n")
    expect(["read", "bob", "2"], "page up_to=2 next_after=2\n")
    expect(["send", "bob", "0", "bad key"],
           stderr="lim_demo: use alice or bob and a valid decimal message key or cursor\n", code=2)
    print("CLI demo verified across independent process invocations", flush=True)


def verify_sqlite_migrations(test, directory):
    for version in (1, 2, 3, 4, 5, 6):
        file = directory / f"schema-v{version}.db"
        with closing(sqlite3.connect(file)) as db:
            db.executescript(migration_fixture(version, False))
        if version == 3:
            with closing(sqlite3.connect(file)) as db, db:
                db.execute("CREATE TABLE lim_identity_key(fixture INTEGER)")
            run([test, "sqlite", file, "migration-reject"])
            with closing(sqlite3.connect(file)) as db, db:
                assert db.execute("SELECT version FROM lim_metadata").fetchone() == (3,)
                assert db.execute("SELECT COUNT(*) FROM lim_event").fetchone() == (2,)
                assert "profile" not in {info[1] for info in
                                         db.execute("PRAGMA table_info(lim_conversation)")}
                db.execute("DROP TABLE lim_identity_key")
        if version == 4:
            with closing(sqlite3.connect(file)) as db, db:
                db.execute("CREATE TABLE lim_account_prefs(fixture INTEGER)")
            run([test, "sqlite", file, "migration-reject"])
            with closing(sqlite3.connect(file)) as db, db:
                assert db.execute("SELECT version FROM lim_metadata").fetchone() == (4,)
                assert "remark" not in {info[1] for info in
                                        db.execute("PRAGMA table_info(lim_contact)")}
                db.execute("DROP TABLE lim_account_prefs")
        if version == 5:
            with closing(sqlite3.connect(file)) as db, db:
                db.execute("CREATE TABLE lim_read_position(fixture INTEGER)")
            run([test, "sqlite", file, "migration-reject"])
            with closing(sqlite3.connect(file)) as db, db:
                assert db.execute("SELECT version FROM lim_metadata").fetchone() == (5,)
                assert not db.execute("SELECT 1 FROM sqlite_schema WHERE name = 'lim_login_email'").fetchall()
                db.execute("DROP TABLE lim_read_position")
        argv = [test, "sqlite", file, "migration"]
        with ThreadPoolExecutor(max_workers=2) as pool:
            list(pool.map(run, (argv, argv)))
        with closing(sqlite3.connect(file)) as db:
            db.execute("PRAGMA foreign_keys=ON")
            queries, forbidden, seed = migration_queries(version, False)
            db.execute(seed)
            for query, expected in queries:
                assert str(db.execute(query).fetchone()[0]) == expected
            assert not db.execute("PRAGMA foreign_key_check").fetchall()
            for query in forbidden:
                try:
                    db.execute(query)
                except sqlite3.IntegrityError:
                    continue
                raise AssertionError(f"SQLite v{version} accepted: {query}")
    print("SQLite v1–v6 → v7 migration, rollback, concurrent open and retained constraints verified",
          flush=True)


def run_sqlite(test, directory, mode):
    file = directory / "lim.db"
    if mode == "server":
        def execute_server_sql(sql):
            with closing(sqlite3.connect(directory / "server.db")) as db, db:
                db.execute(sql)

        @contextmanager
        def hold_database_write():
            with closing(sqlite3.connect(directory / "server.db")) as db, db:
                db.execute("BEGIN IMMEDIATE")
                yield

        run_server(test, directory, "sqlite", execute_sql=execute_server_sql,
                   hold_database_write=hold_database_write)
        recovery = directory / "recovery"
        recovery.mkdir()

        def backup(workspace):
            with closing(sqlite3.connect(workspace / "server.db")) as source:
                with closing(sqlite3.connect(workspace / "restored.db")) as restored:
                    source.backup(restored)
                    restored.executescript("""
                        DROP TABLE lim_passkey_challenge;
                        DROP TABLE lim_passkey;
                        UPDATE lim_metadata SET version = 6;
                    """)

            def block_generation_change(enabled):
                sql = """
                    CREATE TRIGGER block_generation_change BEFORE UPDATE OF generation ON lim_metadata
                    BEGIN
                        SELECT RAISE(ABORT, 'test rejects a generation change');
                    END
                """ if enabled else "DROP TRIGGER block_generation_change"
                with closing(sqlite3.connect(workspace / "restored.db")) as db, db:
                    assert db.execute("SELECT version FROM lim_metadata").fetchone() == (6,)
                    assert not db.execute("SELECT 1 FROM sqlite_schema WHERE name = 'lim_passkey'").fetchall()
                    db.execute(sql)

            return None, block_generation_change

        verify_recovery(test, recovery, "sqlite", backup)
        return
    if mode == "demo":
        run_demo([test, "--sqlite", file])
        return

    def execute(sql):
        with closing(sqlite3.connect(file)) as db, db:
            db.execute(sql)

    run_contract([test, "sqlite", file], execute, """
        CREATE TRIGGER reject_head_update BEFORE UPDATE OF last_seq ON lim_conversation
        BEGIN
            SELECT RAISE(ABORT, 'fixture rejects room head update');
        END
        """, "DROP TRIGGER reject_head_update")

    verify_sqlite_migrations(test, directory)
    run([test, "sqlite", directory / "system-recovery.db", "recovery-system"])


@contextmanager
def postgres_database(directory):
    env = {key: value for key, value in os.environ.items() if not key.startswith("PG")}
    bindir = os.environ.get("LIM_PG_BINDIR")
    if not bindir:
        bindir = subprocess.check_output(["pg_config", "--bindir"], text=True, timeout=10).strip()
    initdb = Path(bindir) / "initdb"
    pg_ctl = Path(bindir) / "pg_ctl"
    psql = Path(bindir) / "psql"
    if not all(tool.is_file() for tool in (initdb, pg_ctl, psql)):
        raise RuntimeError("PostgreSQL server tools are required; set LIM_PG_BINDIR to their directory")
    data = directory / "data"
    log = directory / "postgresql.log"
    run([initdb, "-D", data, "--no-locale", "--encoding=UTF8",
         "--auth-local=trust", "--auth-host=reject", "--username=lim_fixture"], env=env,
        stdout=subprocess.DEVNULL)
    server_options = f"-c listen_addresses='' -k {shlex.quote(str(directory))}"
    try:
        run([pg_ctl, "-D", data, "-l", log, "-o", server_options, "-w", "-t", "15", "start"],
            env=env, stdout=subprocess.DEVNULL)
        env["PGHOST"] = str(directory)
        env["PGPORT"] = "5432"
        env["PATH"] = f"{initdb.parent}{os.pathsep}{env.get('PATH', os.defpath)}"

        def execute(sql, user="lim_app", database="lim_contract"):
            run([psql, "-Xq", "-v", "ON_ERROR_STOP=1", "-U", user, "-d", database, "-c", sql],
                env=env)

        execute("CREATE ROLE lim_app LOGIN", "lim_fixture", "postgres")
        execute("CREATE DATABASE lim_contract OWNER lim_app", "lim_fixture", "postgres")
        yield env, "dbname=lim_contract user=lim_app", execute
    except (subprocess.SubprocessError, OSError, AssertionError):
        if log.exists():
            print(log.read_text(encoding="utf-8", errors="replace"), flush=True)
        raise
    finally:
        if (data / "postmaster.pid").exists():
            run([pg_ctl, "-D", data, "-m", "immediate", "-w", "-t", "15", "stop"],
                env=env, stdout=subprocess.DEVNULL)


def postgres_sql(env, database, sql, *, check=True):
    return subprocess.run(["psql", "-XAtq", "-v", "ON_ERROR_STOP=1", "-U", "lim_app",
                           "-d", database, "-c", sql],
                          env=env, timeout=10, capture_output=True, text=True, check=check)


def verify_postgres_migrations(test, env, execute):
    for version in (1, 2, 3, 4, 5, 6):
        database = f"lim_v{version}"
        execute(f"CREATE DATABASE {database} OWNER lim_app", "lim_fixture", "postgres")
        execute(migration_fixture(version, True), database=database)
        connection = f"dbname={database} user=lim_app"
        if version == 3:
            execute("CREATE TABLE lim_identity_key(fixture INTEGER)", database=database)
            run([test, "postgresql", connection, "migration-reject"], env=env)
            assert postgres_sql(env, database, "SELECT version FROM lim_metadata").stdout.strip() == "3"
            assert postgres_sql(env, database, "SELECT COUNT(*) FROM lim_event").stdout.strip() == "2"
            assert postgres_sql(env, database, "SELECT profile FROM lim_conversation",
                                check=False).returncode != 0
            execute("DROP TABLE lim_identity_key", database=database)
        if version == 4:
            execute("CREATE TABLE lim_account_prefs(fixture INTEGER)", database=database)
            run([test, "postgresql", connection, "migration-reject"], env=env)
            assert postgres_sql(env, database, "SELECT version FROM lim_metadata").stdout.strip() == "4"
            assert postgres_sql(env, database, "SELECT remark FROM lim_contact",
                                check=False).returncode != 0
            execute("DROP TABLE lim_account_prefs", database=database)
        if version == 5:
            execute("CREATE TABLE lim_read_position(fixture INTEGER)", database=database)
            run([test, "postgresql", connection, "migration-reject"], env=env)
            assert postgres_sql(env, database, "SELECT version FROM lim_metadata").stdout.strip() == "5"
            assert postgres_sql(env, database, "SELECT to_regclass('lim_login_email')").stdout.strip() == ""
            execute("DROP TABLE lim_read_position", database=database)
        argv = [test, "postgresql", connection, "migration"]
        with ThreadPoolExecutor(max_workers=2) as pool:
            list(pool.map(lambda args: run(args, env=env), (argv, argv)))
        queries, forbidden, seed = migration_queries(version, True)
        execute(seed, database=database)
        for query, expected in queries:
            assert postgres_sql(env, database, query).stdout.strip() == expected
        for query in forbidden:
            rejected = postgres_sql(env, database, query, check=False)
            assert rejected.returncode != 0 and "ERROR:" in rejected.stderr, query
    print("PostgreSQL v1–v6 → v7 migration, rollback, concurrent open and retained constraints verified",
          flush=True)


def wait_for_lock(env, application, wait_event=None):
    query = ("SELECT COUNT(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock' "
             f"AND application_name = '{application}'")
    if wait_event:
        query += f" AND wait_event = '{wait_event}'"
    deadline = monotonic() + 1.5
    while monotonic() < deadline:
        if postgres_sql(env, "lim_contract", query).stdout.strip() == "1":
            return
        sleep(0.02)
    raise AssertionError(f"{application} did not reach the expected lock")


def verify_postgres_locking(test, env, conninfo, execute):
    def argv(scenario, application):
        return [test, "postgresql", f"{conninfo} application_name={application}", scenario]

    run(argv("lock-prepare", "lim_lock_prepare"), env=env)
    room_a = sql_id(6000, True)
    execute(f"""
        CREATE FUNCTION hold_room_a() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            IF NEW.id = {room_a} THEN
                PERFORM pg_advisory_xact_lock(1279872258);
            END IF;
            RETURN NEW;
        END;
        $$;
        CREATE TRIGGER hold_room_a BEFORE UPDATE OF last_seq ON lim_conversation
        FOR EACH ROW EXECUTE FUNCTION hold_room_a();
    """)
    with subprocess.Popen(["psql", "-XAtq", "-v", "ON_ERROR_STOP=1", "-U", "lim_app",
                           "-d", "lim_contract"], env=env, stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, text=True) as holder:
        holder.stdin.write("SELECT pg_advisory_lock(1279872258);\n\\echo locked\n")
        holder.stdin.flush()
        assert holder.stdout.readline() == "\n" and holder.stdout.readline() == "locked\n"
        with subprocess.Popen(argv("lock-write-a", "lim_room_a"), env=env) as writer:
            try:
                wait_for_lock(env, "lim_room_a", "advisory")
                run(argv("lock-write-b", "lim_room_b"), env=env)
                assert writer.poll() is None, "room B did not finish while room A held its lock"
                with subprocess.Popen(argv("lock-revoke", "lim_revoke"), env=env) as revoke:
                    try:
                        wait_for_lock(env, "lim_revoke")
                    finally:
                        holder.stdin.write("\\q\n")
                        holder.stdin.flush()
                    assert revoke.wait(timeout=5) == 0
            finally:
                if holder.poll() is None:
                    holder.terminate()
            assert writer.wait(timeout=5) == 0
    run(argv("lock-after-revoke", "lim_after_revoke"), env=env)
    execute("DROP FUNCTION hold_room_a() CASCADE")
    print("PostgreSQL room B writes while room A is blocked; revocation waits and takes effect",
          flush=True)


def run_postgres(test, directory, mode):
    with postgres_database(directory) as (env, conninfo, execute):
        if mode == "server":
            @contextmanager
            def hold_database_write():
                with subprocess.Popen(
                        ["psql", "-XAtq", "-v", "ON_ERROR_STOP=1", "-U", "lim_app",
                         "-d", "lim_contract"], env=env, stdin=subprocess.PIPE,
                        stdout=subprocess.PIPE, text=True) as holder:
                    try:
                        holder.stdin.write(
                            "BEGIN; SELECT singleton FROM lim_metadata FOR UPDATE;\n")
                        holder.stdin.flush()
                        assert holder.stdout.readline() == "1\n"
                        yield
                    finally:
                        holder.communicate("ROLLBACK;\n", timeout=5)
                    assert holder.returncode == 0

            run_server(test, directory, "postgresql", env, conninfo, execute_sql=execute,
                       hold_database_write=hold_database_write)
            execute("CREATE DATABASE lim_recovery OWNER lim_app", "lim_fixture", "postgres")

            def backup(workspace):
                archive = workspace / "snapshot.dump"
                run(["pg_dump", "-Fc", "-U", "lim_app", "-f", archive, "lim_recovery"], env=env)
                execute("CREATE DATABASE lim_restored OWNER lim_app", "lim_fixture", "postgres")
                run(["pg_restore", "--exit-on-error", "--no-owner", "-U", "lim_app",
                     "-d", "lim_restored", archive], env=env)
                execute("DROP TABLE lim_passkey_challenge; DROP TABLE lim_passkey; "
                        "UPDATE lim_metadata SET version = 6", database="lim_restored")

                def block_generation_change(enabled):
                    sql = """
                        CREATE FUNCTION block_generation_change() RETURNS trigger LANGUAGE plpgsql AS $$
                        BEGIN
                            RAISE EXCEPTION 'test rejects a generation change';
                        END;
                        $$;
                        CREATE TRIGGER block_generation_change BEFORE UPDATE OF generation ON lim_metadata
                        FOR EACH ROW EXECUTE FUNCTION block_generation_change();
                    """ if enabled else "DROP FUNCTION block_generation_change() CASCADE"
                    assert postgres_sql(env, "lim_restored", "SELECT version FROM lim_metadata").stdout.strip() == "6"
                    assert postgres_sql(env, "lim_restored", "SELECT to_regclass('lim_passkey')").stdout.strip() == ""
                    execute(sql, database="lim_restored")

                return "dbname=lim_restored user=lim_app", block_generation_change

            verify_recovery(test, directory, "postgresql", backup, env,
                            "dbname=lim_recovery user=lim_app")
            return
        if mode == "demo":
            env["LIM_DEMO_PG"] = conninfo
            run_demo([test, "--postgresql"], env=env)
            return
        verify_postgres_migrations(test, env, execute)
        verify_postgres_locking(test, env, conninfo, execute)
        execute("CREATE DATABASE lim_system_recovery OWNER lim_app", "lim_fixture", "postgres")
        run([test, "postgresql", "dbname=lim_system_recovery user=lim_app", "recovery-system"],
            env=env)
        run_contract([test, "postgresql", conninfo], execute, """
            CREATE FUNCTION reject_head_update() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                RAISE EXCEPTION 'fixture rejects room head update';
            END;
            $$;
            CREATE TRIGGER reject_head_update BEFORE UPDATE OF last_seq ON lim_conversation
            FOR EACH ROW EXECUTE FUNCTION reject_head_update();
            """, "DROP TRIGGER reject_head_update ON lim_conversation", env=env)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("backend", choices=("sqlite", "postgresql"))
    parser.add_argument("test", type=Path)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--demo", dest="mode", action="store_const", const="demo")
    modes.add_argument("--server", dest="mode", action="store_const", const="server")
    args = parser.parse_args()
    # Use a short path for PostgreSQL's UNIX-domain socket on macOS and Linux.
    with TemporaryDirectory(prefix="lim-test-", dir="/tmp") as workspace:
        directory = Path(workspace)
        if args.backend == "sqlite":
            run_sqlite(args.test, directory, args.mode)
        else:
            run_postgres(args.test, directory, args.mode)


if __name__ == "__main__":
    main()
