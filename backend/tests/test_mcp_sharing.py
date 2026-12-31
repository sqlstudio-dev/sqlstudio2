# Copyright (c) 2026 dev4fun. All rights reserved.
#
# This program is free software; you can redistribute it and/or modify
# it under the terms of the GNU General Public License, version 2.0,
# as published by the Free Software Foundation.
#
# This program is designed to work with certain software (including
# but not limited to OpenSSL) that is licensed under separate terms, as
# designated in a particular file or component or in included license
# documentation.  The authors of MySQL hereby grant you an additional
# permission to link the program and your derivative works with the
# separately licensed software that they have either included with
# the program or referenced in the documentation.
# This program is distributed in the hope that it will be useful,  but
# WITHOUT ANY WARRANTY; without even the implied warranty of
# MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See
# the GNU General Public License, version 2.0, for more details.
#
# You should have received a copy of the GNU General Public License
# along with this program; if not, write to the Free Software Foundation, Inc.,
# 51 Franklin St, Fifth Floor, Boston, MA 02110-1301 USA

import json
import sys
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
import threading
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient
from keyring.backends import fail, null
from keyring.errors import KeyringError
from keyring.errors import PasswordDeleteError

from app.api.connections import create_connections_router
from app.database import mcp_secrets
from app.database.connection_store import MAX_MCP_KEYS, ConnectionProfile, ConnectionStore, mcp_key_hash
from app.desktop_credential import HEADER, require_credential
from app.mcp_db.access import configured_connection
from app.mcp_db.errors import McpToolError
from app.plugins.loader import load_plugins

PASSWORD = "s3cret-pw-value"
PAGE = {HEADER: "page-credential-" * 3}
AGENT = {HEADER: "f" * 64}


class FakeKeyring:
    """In-memory stand-in for the ``keyring`` module functions used by ``mcp_secrets``."""

    def __init__(self) -> None:
        self.entries: dict[tuple[str, str], str] = {}

    def set_password(self, service: str, account: str, password: str) -> None:
        self.entries[(service, account)] = password

    def delete_password(self, service: str, account: str) -> None:
        if (service, account) not in self.entries:
            raise PasswordDeleteError("not found")
        del self.entries[(service, account)]

    def get_password(self, service: str, account: str) -> str | None:
        return self.entries.get((service, account))

    def get_keyring(self) -> object:
        return object()


class McpSharingBase(unittest.TestCase):
    def setUp(self) -> None:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.keyring = FakeKeyring()
        patcher = patch.object(mcp_secrets, "keyring", self.keyring)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.store = ConnectionStore(Path(directory.name) / "connection.json")
        self.db = str(Path(directory.name) / "demo.sqlite")
        app = FastAPI()
        app.include_router(create_connections_router(self.store, load_plugins()))
        self.client = TestClient(require_credential(app, PAGE[HEADER], mcp_token=AGENT[HEADER]), headers=PAGE)
        self.addCleanup(self.client.close)
        self.payload = dict(name="demo", type="sqlite", database=self.db, host="localhost", port=0, username="")
        self.connection_id = self.client.post("/api/connections", json=self.payload).json()["id"]
        self.expected = {"host": "localhost", "port": 0, "username": "", "database": self.db, "parameters": {}}

    def share(self, **body: object) -> object:
        body = {"access": "read", "expected": self.expected, **body}
        return self.client.put(f"/api/connections/{self.connection_id}/mcp", json=body)

    def accounts(self) -> set[str]:
        return {account for _, account in self.keyring.entries}


class McpSharingTests(McpSharingBase):
    def test_grant_sets_fields_and_new_id_per_grant(self) -> None:
        first = self.share(password=PASSWORD)
        self.assertEqual(first.status_code, 200, first.text)
        profile = first.json()
        self.assertEqual((profile["mcpAccess"], profile["mcpLabel"]), ("read", "sqlite connection"))
        self.assertRegex(profile["mcpId"], r"[0-9a-f]{16}")
        self.assertEqual(self.accounts(), {profile["mcpId"]})
        self.assertEqual(mcp_secrets.resolve_password(profile["mcpId"], self.store.get(self.connection_id)), PASSWORD)
        self.assertEqual(self.store.get(self.connection_id).mcpId, profile["mcpId"])
        second = self.share(password=PASSWORD).json()
        self.assertNotEqual(second["mcpId"], profile["mcpId"])
        self.assertEqual(second["mcpLabel"], "sqlite connection")
        self.assertEqual(self.accounts(), {second["mcpId"]})

    def test_independent_credentials_and_endpoint_cleanup(self) -> None:
        url = f"/api/connections/{self.connection_id}"
        assistant = {"access": "read", "expected": self.expected, "password": "inside"}
        first = self.client.put(url + "/assistant", json=assistant).json()["assistantId"]
        external = self.share(label=" Reports ", password=PASSWORD).json()
        self.assertEqual(external["mcpLabel"], "Reports")
        self.assertEqual(external["assistantId"], first)
        other = external["mcpId"]
        self.assertNotEqual(first, other)
        self.assertEqual(mcp_secrets.resolve_password(first, self.store.get(self.connection_id)), "inside")
        self.assertEqual(mcp_secrets.resolve_password(other, self.store.get(self.connection_id)), PASSWORD)
        self.client.put(url + "/assistant", json={"access": "none"})
        self.assertEqual(self.accounts(), {other})
        self.assertEqual(self.store.load()[0].mcpId, other)
        second = self.client.put(url + "/assistant", json=assistant).json()["assistantId"]
        self.client.put(url + "/mcp", json={"access": "none"})
        self.assertEqual(self.accounts(), {second})
        self.assertEqual(self.store.load()[0].assistantId, second)
        self.share(password=PASSWORD)
        self.assertEqual(len(self.accounts()), 2)
        moved = self.client.put(url, json={**self.payload, "database": self.db + ".new"}).json()
        self.assertEqual((moved["assistantId"], moved["mcpId"], moved["mcpLabel"]), ("", "", ""))
        self.assertEqual(self.accounts(), set())
        self.expected["database"] = moved["database"]
        self.share(password=PASSWORD)
        self.client.put(url + "/assistant", json=assistant)
        self.assertEqual(len(self.accounts()), 2)
        self.assertEqual(self.client.delete(url).status_code, 204)
        self.assertEqual(self.accounts(), set())

    def test_passwordless_grant_stores_nothing(self) -> None:
        self.assertEqual(self.share().json()["mcpAccess"], "read")
        self.assertEqual(self.keyring.entries, {})

    def test_windows_credential_size_counts_utf16_and_is_independent_of_endpoint_length(self) -> None:
        profile = ConnectionProfile("saved", "Test", "postgresql", "host", 5432, database="x" * 4096)
        password = "🔒:" + "x" * 1200
        with patch.object(mcp_secrets.sys, "platform", "win32"):
            mcp_secrets.store_password("grant", profile, password)
            entry = self.keyring.get_password("SQLStudio2", "grant")
            self.assertLessEqual(len(entry.encode("utf-16-le")), 2560)
            self.assertEqual(mcp_secrets.resolve_password("grant", profile), password)
            with self.assertRaisesRegex(mcp_secrets.KeychainUnavailableError, "too long"):
                mcp_secrets.store_password("grant", profile, "🔒" * 640)
            self.assertEqual(self.keyring.get_password("SQLStudio2", "grant"), entry)

    def test_revoke_clears_profile_and_entry(self) -> None:
        self.share(password=PASSWORD)
        response = self.client.put(f"/api/connections/{self.connection_id}/mcp", json={"access": "none"})
        profile = response.json()
        self.assertEqual((profile["mcpAccess"], profile["mcpLabel"], profile["mcpId"]), ("none", "", ""))
        self.assertEqual(self.keyring.entries, {})

    def test_revoke_ignores_a_username_on_a_file_engine(self) -> None:
        for username in ("reader", "bad\nname", "a" * 129, None):
            with self.subTest(username=username):
                self.assertEqual(self.share(password=PASSWORD).status_code, 200)
                response = self.share(access="none", username=username)
                self.assertEqual(response.status_code, 200, response.text)
                self.assertEqual(response.json()["mcpAccess"], "none")
                self.assertFalse(self.accounts())

    def test_endpoint_edit_and_delete_remove_entry(self) -> None:
        self.share(password=PASSWORD)
        renamed = self.client.put(f"/api/connections/{self.connection_id}", json={**self.payload, "name": "other"})
        self.assertEqual(renamed.json()["mcpAccess"], "read")
        self.assertEqual(len(self.keyring.entries), 1)
        moved = self.client.put(f"/api/connections/{self.connection_id}", json={**self.payload, "database": self.db + ".new"})
        self.assertEqual(moved.json()["mcpAccess"], "none")
        self.assertEqual(self.keyring.entries, {})
        self.share(password=PASSWORD)
        self.assertEqual(self.client.delete(f"/api/connections/{self.connection_id}").status_code, 204)
        self.assertEqual(self.keyring.entries, {})

    def test_invalid_requests(self) -> None:
        write = self.client.put(f"/api/connections/{self.connection_id}/mcp", json={"access": "write"})
        self.assertEqual(write.status_code, 422)
        self.assertEqual(self.store.get(self.connection_id).mcpAccess, "none")
        bogus = self.client.put(f"/api/connections/{self.connection_id}/mcp", json={"access": "admin"})
        self.assertEqual(bogus.status_code, 422)
        missing = self.client.put("/api/connections/nope/mcp", json={"access": "read"})
        self.assertEqual(missing.status_code, 404)

    def test_unusable_keychain_with_password_leaves_profile_unshared(self) -> None:
        with patch.object(self.keyring, "get_keyring", lambda: fail.Keyring()):
            response = self.share(password=PASSWORD)
            self.assertEqual(response.status_code, 503)
            self.assertNotIn(PASSWORD, response.text)
            self.assertEqual(self.store.get(self.connection_id).mcpAccess, "none")
            self.assertEqual(self.store.get(self.connection_id).mcpId, "")
            self.assertEqual(self.share().status_code, 200)  # no password: no keychain needed

    def test_password_never_in_responses_or_file(self) -> None:
        response = self.share(password=PASSWORD)
        self.assertNotIn(PASSWORD, response.text)
        self.assertNotIn(PASSWORD, self.client.get("/api/connections").text)
        self.assertNotIn(PASSWORD, self.store.path.read_text(encoding="utf-8"))

    def test_failed_delete_does_not_fail_the_action(self) -> None:
        self.share(password=PASSWORD)
        with patch.object(self.keyring, "delete_password", side_effect=mcp_secrets.KeyringError("locked")):
            with self.assertLogs(mcp_secrets.logger, "WARNING") as logs:
                response = self.client.put(f"/api/connections/{self.connection_id}/mcp", json={"access": "none"})
        self.assertEqual(response.status_code, 200)
        self.assertNotIn(PASSWORD, "\n".join(logs.output))

    def test_null_and_empty_chainer_keychains_are_unusable(self) -> None:
        from keyring.backends import chainer
        empty = chainer.ChainerBackend()
        with patch.object(chainer.ChainerBackend, "backends", []):
            for backend in (null.Keyring(), fail.Keyring(), empty):
                with self.subTest(backend=type(backend).__name__), patch.object(self.keyring, "get_keyring", lambda b=backend: b):
                    self.assertEqual(self.share(password=PASSWORD).status_code, 503)
                    self.assertEqual(self.store.get(self.connection_id).mcpAccess, "none")

    def test_keychain_os_error_is_translated(self) -> None:
        with patch.object(self.keyring, "set_password", side_effect=OSError(PASSWORD)):
            response = self.share(password=PASSWORD)
        self.assertEqual(response.status_code, 503)
        self.assertNotIn(PASSWORD, response.text)
        self.assertEqual(self.store.get(self.connection_id).mcpAccess, "none")

    def test_validation_errors_never_echo_the_password(self) -> None:
        url = f"/api/connections/{self.connection_id}/mcp"
        for body in ({"access": "read", "password": PASSWORD * 500}, {"password": PASSWORD}, {"access": "read", "password": PASSWORD, "x": 1}):
            with self.subTest(body=list(body)):
                response = self.client.put(url, json=body)
                self.assertEqual(response.status_code, 422)
                self.assertNotIn(PASSWORD, response.text)
        self.assertEqual(self.client.put(url, content=b"{", headers={"content-type": "application/json"}).status_code, 422)

    def test_stale_endpoint_is_rejected_and_nothing_is_stored(self) -> None:
        response = self.share(password=PASSWORD, expected={**self.expected, "database": self.db + ".other"})
        self.assertEqual(response.status_code, 409)
        self.assertIn("reopen the dialog", response.json()["detail"])
        self.assertEqual(self.keyring.entries, {})
        self.assertEqual(self.store.get(self.connection_id).mcpAccess, "none")
        self.assertEqual(self.share(expected={**self.expected, "parameters": {"a": "b"}}).status_code, 409)
        self.assertEqual(self.share(expected=None).status_code, 409)

    def test_grant_is_not_published_before_the_keychain_write(self) -> None:
        seen: list[str] = []
        original = self.keyring.set_password

        def spying(service: str, account: str, password: str) -> None:
            seen.append(self.store.get(self.connection_id).mcpAccess)
            original(service, account, password)

        with patch.object(self.keyring, "set_password", spying):
            self.assertEqual(self.share(password=PASSWORD).status_code, 200)
        self.assertEqual(seen, ["none"])

    def test_failed_save_removes_the_new_entry_and_keeps_the_old_grant(self) -> None:
        old = self.share(password=PASSWORD).json()
        with patch.object(self.store, "save", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                self.share(password="other-pw")
        self.assertEqual(self.accounts(), {old["mcpId"]})
        self.assertEqual(self.store.get(self.connection_id).mcpId, old["mcpId"])

    def test_revoke_waits_for_a_grant_in_progress(self) -> None:
        in_write, release = threading.Event(), threading.Event()
        original = self.keyring.set_password

        def blocking(service: str, account: str, password: str) -> None:
            in_write.set()
            release.wait(5)
            original(service, account, password)

        results: dict[str, int] = {}
        url = f"/api/connections/{self.connection_id}/mcp"
        with patch.object(self.keyring, "set_password", blocking):
            grant = threading.Thread(target=lambda: results.update(grant=self.share(password=PASSWORD).status_code))
            grant.start()
            self.assertTrue(in_write.wait(5))
            revoke = threading.Thread(target=lambda: results.update(revoke=self.client.put(url, json={"access": "none"}).status_code))
            revoke.start()
            revoke.join(0.3)
            self.assertTrue(revoke.is_alive())  # queued behind the grant
            release.set()
            grant.join(5)
            revoke.join(5)
        self.assertEqual(results, {"grant": 200, "revoke": 200})
        self.assertEqual(self.store.get(self.connection_id).mcpAccess, "none")
        self.assertEqual(self.keyring.entries, {})

    def test_failed_earlier_grant_does_not_wipe_a_newer_grant(self) -> None:
        newer = self.share(password=PASSWORD).json()
        with patch.object(self.keyring, "set_password", side_effect=KeyringError("locked")):
            self.assertEqual(self.share(password="x").status_code, 503)
        current = self.store.get(self.connection_id)
        self.assertEqual((current.mcpAccess, current.mcpId), ("read", newer["mcpId"]))
        self.assertEqual(self.accounts(), {newer["mcpId"]})

    def test_denied_deletion_is_logged_not_raised(self) -> None:
        self.share(password=PASSWORD)
        with patch.object(self.keyring, "delete_password", side_effect=PasswordDeleteError("denied")):
            with self.assertLogs(mcp_secrets.logger, "WARNING") as logs:
                response = self.client.put(f"/api/connections/{self.connection_id}/mcp", json={"access": "none"})
        self.assertEqual(response.status_code, 200)
        self.assertIn("PasswordDeleteError", "\n".join(logs.output))

    def test_missing_entry_deletion_is_silent(self) -> None:
        self.share()
        with self.assertNoLogs(mcp_secrets.logger, "WARNING"):
            self.assertEqual(self.client.put(f"/api/connections/{self.connection_id}/mcp", json={"access": "none"}).status_code, 200)

    def test_expected_endpoint_has_no_length_or_count_limits(self) -> None:
        host = "h" * 300
        parameters = {f"p{i}": "v" for i in range(40)}
        self.store.update(ConnectionProfile.from_json({**self.store.get(self.connection_id).to_json(), "host": host, "parameters": parameters}))
        expected = {**self.expected, "host": host, "parameters": parameters}
        self.assertEqual(self.share(expected=expected).status_code, 200)

    def test_failed_regrant_says_whether_the_previous_grant_is_kept(self) -> None:
        with patch.object(self.keyring, "set_password", side_effect=KeyringError("locked")):
            first = self.share(password="x")
        self.assertEqual(first.status_code, 503)
        self.assertIn("The connection was not shared.", first.json()["detail"])
        self.share(password=PASSWORD)
        with patch.object(self.keyring, "set_password", side_effect=KeyringError("locked")):
            again = self.share(password="x")
        self.assertEqual(again.status_code, 503)
        self.assertIn("The previous grant is unchanged.", again.json()["detail"])
        self.assertNotIn("was not shared", again.json()["detail"])

    def test_successful_deletion_never_reads_the_secret(self) -> None:
        self.share(password=PASSWORD)
        with patch.object(self.keyring, "get_password", side_effect=AssertionError("secret read")):
            self.assertEqual(self.client.put(f"/api/connections/{self.connection_id}/mcp", json={"access": "none"}).status_code, 200)
        self.assertEqual(self.keyring.entries, {})

    def test_refused_deletion_of_an_existing_entry_warns(self) -> None:
        self.share(password=PASSWORD)
        with patch.object(self.keyring, "delete_password", side_effect=PasswordDeleteError("denied")):
            with self.assertLogs(mcp_secrets.logger, "WARNING") as logs:
                mcp_secrets.delete_password(self.store.get(self.connection_id).mcpId)
        self.assertIn("PasswordDeleteError", "\n".join(logs.output))
        self.assertNotIn(PASSWORD, "\n".join(logs.output))

    def test_store_rejects_write_grant(self) -> None:
        with self.assertRaises(ValueError):
            self.store.set_mcp_access(self.connection_id, "write")
        self.assertIsNone(self.store.set_mcp_access("nope", "read"))
        self.assertIsInstance(self.store.get(self.connection_id), ConnectionProfile)


class ClientConfigurationTests(McpSharingBase):
    """Every copied configuration has its own random key, and the app keeps only hashes of them."""

    def setUp(self) -> None:
        super().setUp()
        self.url = f"/api/connections/{self.connection_id}"

    def copy(self, connection_id: str | None = None) -> tuple[str, dict[str, object]]:
        response = self.client.post(f"/api/connections/{connection_id or self.connection_id}/mcp/client-config")
        self.assertEqual(response.status_code, 200, response.text)
        [(name, config)] = response.json()["mcpServers"].items()
        return name, config

    def copied_key(self, connection_id: str | None = None) -> str:
        return self.copy(connection_id)[1]["env"]["ENDLESS_MCP_KEY"]

    def reached(self, key: str, store: ConnectionStore | None = None) -> str | None:
        """The grant ID a key reaches."""
        try:
            [connection] = configured_connection(store or self.store, key)["connections"]
        except McpToolError:
            return None
        return connection["id"]

    def works(self, key: str) -> bool:
        """In the running app and after a restart."""
        live, restarted = self.reached(key), self.reached(key, ConnectionStore(self.store.path))
        self.assertEqual(live, restarted)
        return live is not None

    def test_configuration_has_paths_and_a_new_key_outside_the_arguments(self) -> None:
        script = Path(__file__).resolve().parents[1] / "mcp_server.py"
        self.share(password=PASSWORD)
        keys, names = set(), set()
        for folder in ("", str(self.store.path.parent)):
            with patch.dict("os.environ", {"ENDLESS_DATA_DIR": folder, "ENDLESS_CONNECTIONS_FILE": "secret",
                                           "SQLSTUDIO_PASSWORD_dummy": PASSWORD}):
                name, config = self.copy()
            key = config["env"].pop("ENDLESS_MCP_KEY")
            self.assertRegex(key, r"^[0-9a-f]{64}$")
            self.assertEqual(config, {"command": sys.executable, "args": ["-I", str(script)],
                                      "env": {"ENDLESS_DATA_DIR": str(Path(folder).resolve())} if folder else {}})
            self.assertNotIn(name.rpartition("-")[2], key)
            keys.add(key)
            names.add(name)
        self.assertEqual((len(keys), len(names)), (2, 2))
        self.assertTrue(all(self.works(key) for key in keys))

    def test_configuration_hides_an_imported_id_that_contains_the_host(self) -> None:
        self.store.add(ConnectionProfile("mysql-db.internal-3306", "Payroll", "mysql", "db.internal", 3306, "admin", "hr"))
        self.store.set_mcp_access("mysql-db.internal-3306", "read")
        text = json.dumps(self.copy("mysql-db.internal-3306"))
        for private in ("internal", "Payroll", "payroll", "admin", "hr\""):
            self.assertNotIn(private, text)

    def test_server_names_are_readable_unique_and_short_enough_for_clients(self) -> None:
        for label, readable in (("Sales & Reports", "sales-reports"), ("", "sqlite-connectio"), ("販売", "sqlite"), ("x" * 120, "x" * 16)):
            with self.subTest(label=label):
                self.store.set_mcp_access(self.connection_id, "read", label)
                names = {self.copy()[0] for _ in range(3)}
                self.assertEqual(len(names), 3)
                for name in names:
                    self.assertRegex(name, rf"^sqlstudio2-{readable}-[0-9a-f]{{12}}$")
                    self.assertLessEqual(len(f"mcp__{name}__list_connections"), 64)

    def test_creating_a_key_needs_saved_external_access_and_the_page_credential(self) -> None:
        url = self.url + "/mcp/client-config"
        self.client.put(self.url + "/assistant", json={"access": "read", "expected": self.expected})
        self.assertEqual(self.client.post(url).status_code, 409)
        self.assertEqual(self.client.post("/api/connections/missing/mcp/client-config").status_code, 404)
        self.share()
        for headers in ({HEADER: ""}, AGENT):
            self.assertEqual(self.client.post(url, headers=headers).status_code, 401)
        self.assertEqual(self.client.get(url).status_code, 405)
        standalone = FastAPI()  # the development API has no guard
        standalone.include_router(create_connections_router(self.store, load_plugins()))
        with TestClient(standalone) as unguarded:
            self.assertEqual(unguarded.post(url).status_code, 401)
        self.assertEqual(self.store.get(self.connection_id).mcpKeys, ())
        self.copy()
        self.client.put(self.url + "/mcp", json={"access": "none"})
        self.assertEqual(self.client.post(url).status_code, 409)

    def test_only_hashes_are_stored_and_no_other_response_or_log_has_them(self) -> None:
        with self.assertLogs(level="DEBUG") as logs:
            self.share(password=PASSWORD)
            keys = [self.copied_key(), self.copied_key()]
            responses = [self.share(label="Other", keepPassword=True), self.client.get("/api/connections"),
                         self.client.put(self.url, json={**self.payload, "name": "renamed"})]
        hashes = [mcp_key_hash(self.connection_id, key) for key in keys]
        file = self.store.path.read_text(encoding="utf-8")
        self.assertEqual(json.loads(file)["connections"][0]["mcpKeys"], hashes)
        elsewhere = "".join(response.text for response in responses) + str(logs.output) + repr(self.store.list())
        for key, digest in zip(keys, hashes, strict=True):
            for folder_file in self.store.path.parent.iterdir():
                self.assertNotIn(key.encode(), folder_file.read_bytes())
            self.assertNotIn(key, elsewhere)
            self.assertNotIn(digest, elsewhere)
            self.assertIsNone(self.reached(digest))

    def test_copies_work_side_by_side_until_access_is_turned_off_for_good(self) -> None:
        self.share(password=PASSWORD)
        keys = [self.copied_key(), self.copied_key()]
        self.share(label="Renamed", keepPassword=True)
        self.share(label="Renamed", password="other")
        self.client.put(self.url, json={**self.payload, "name": "renamed"})
        self.store.touch(self.connection_id)
        with patch.object(self.keyring, "set_password", side_effect=KeyringError("locked")):
            self.assertEqual(self.share(password="x").status_code, 503)
        self.assertEqual([self.works(key) for key in keys], [True, True])
        self.client.put(self.url + "/mcp", json={"access": "none"})
        self.assertEqual([self.works(key) for key in keys], [False, False])
        self.assertNotIn(mcp_key_hash(self.connection_id, keys[0]), self.store.path.read_text(encoding="utf-8"))
        self.share()
        self.assertEqual([self.works(key) for key in keys], [False, False])
        self.assertTrue(self.works(self.copied_key()))

    def test_endpoint_edit_ends_all_copies(self) -> None:
        self.share()
        key = self.copied_key()
        self.client.put(self.url, json={**self.payload, "database": self.db + ".new"})
        self.client.put(self.url, json=self.payload)
        self.share()
        self.assertFalse(self.works(key))

    def test_a_deleted_and_reimported_connection_does_not_accept_old_keys(self) -> None:
        xml = """<data><value type="list"><value type="object" struct-name="db.mgmt.Connection" id="{SAME-ID}">
            <link type="object" key="driver">com.mysql.rdbms.mysql.driver.native</link>
            <value type="string" key="name">Imported</value>
            <value type="list" key="mcpKeys">%s</value>
            <value type="dict" key="parameterValues"><value type="string" key="hostName">db.internal</value>
            <value type="string" key="mcpKeys">%s</value></value></value></value></data>"""
        key = "0" * 64
        for _ in range(2):
            stored = mcp_key_hash("same-id", key)
            imported = self.client.post("/api/connections/import", json={"xml": xml % (stored, stored)})
            self.assertEqual(imported.json()["imported"], 1, imported.text)
            self.assertEqual(self.store.get("same-id").mcpKeys, ())
            self.store.set_mcp_access("same-id", "read")
            self.assertFalse(self.works(key))
            key = self.copied_key("same-id")
            self.assertTrue(self.works(key))
            self.assertEqual(self.client.delete("/api/connections/same-id").status_code, 204)
            self.assertFalse(self.works(key))

    def test_the_oldest_copy_gives_way_beyond_the_bound(self) -> None:
        self.share()
        keys = [self.copied_key() for _ in range(MAX_MCP_KEYS + 1)]
        self.assertEqual([self.works(key) for key in keys], [False] + [True] * MAX_MCP_KEYS)
        self.assertEqual(len(self.store.get(self.connection_id).mcpKeys), MAX_MCP_KEYS)

    def test_a_failed_save_creates_no_key(self) -> None:
        self.share()
        key = self.copied_key()
        with patch.object(self.store, "save", side_effect=OSError("disk full")), self.assertRaises(OSError):
            self.copy()
        self.assertEqual(self.store.get(self.connection_id).mcpKeys, (mcp_key_hash(self.connection_id, key),))

    def test_a_failed_deletion_keeps_the_connection_its_password_and_its_keys(self) -> None:
        self.share(password=PASSWORD)
        key = self.copied_key()
        before = self.store.list()
        with patch.object(self.store, "save", side_effect=OSError("disk full")), self.assertRaises(OSError):
            self.client.delete(self.url)
        self.assertEqual(self.store.list(), before)
        self.assertEqual(self.store.load(), before)
        self.assertEqual(self.accounts(), {before[0].mcpId})
        self.assertTrue(self.works(key))
        self.assertEqual(self.client.delete(self.url).status_code, 204)
        self.assertFalse(self.works(key))

    def test_a_copied_file_entry_does_not_accept_the_original_key(self) -> None:
        self.share()
        key = self.copied_key()
        data = json.loads(self.store.path.read_text(encoding="utf-8"))
        data["connections"].append({**data["connections"][0], "id": "copy", "mcpId": "e" * 16})
        self.store.path.write_text(json.dumps(data), encoding="utf-8")
        self.store.load()
        self.assertEqual(self.reached(key), self.store.get(self.connection_id).mcpId)
        self.client.put(self.url + "/mcp", json={"access": "none"})
        self.assertFalse(self.works(key))

    def test_malformed_stored_hashes_are_dropped(self) -> None:
        good = "a" * 64
        entry = {"id": "c", "type": "sqlite", "mcpAccess": "read", "mcpId": "1" * 16}
        for stored, kept in (([good, 5, None, "x", "A" * 64, good + "\n"], (good,)), (good, ()), ({good: 1}, ()), (None, ()),
                             ([good] * 50, (good,) * MAX_MCP_KEYS)):
            with self.subTest(stored=stored):
                self.assertEqual(ConnectionProfile.from_json({**entry, "mcpKeys": stored}).mcpKeys, kept)
        for change in ({"mcpAccess": "none"}, {"id": 7}):
            self.assertEqual(ConnectionProfile.from_json({**entry, "mcpKeys": [good], **change}).mcpKeys, ())


class GrantUsernameTests(McpSharingBase):
    def setUp(self) -> None:
        super().setUp()
        self.expected = dict(host="localhost", port=5432, database="main", username="writer")
        self.payload = dict(name="Reports", type="postgresql", **self.expected)
        self.connection_id = self.client.post("/api/connections", json=self.payload).json()["id"]
        self.url = f"/api/connections/{self.connection_id}"

    def test_two_logins_survive_reload_and_clear_on_revoke_or_endpoint_edit(self) -> None:
        inside = dict(access="read", expected=self.expected, username=" inside ", password="app-only")
        self.client.put(self.url + "/assistant", json=inside)
        shared = self.share(username="outside", password=PASSWORD).json()
        self.assertEqual((shared["username"], shared["assistantUsername"], shared["mcpUsername"]),
                         ("writer", "inside", "outside"))
        profile = ConnectionStore(self.store.path).get(self.connection_id)
        for grant, user, secret in ((profile.assistantId, "inside", "app-only"), (profile.mcpId, "outside", PASSWORD)):
            self.assertEqual(mcp_secrets.resolve_password(grant, replace(profile, username=user)), secret)
            with self.assertRaises(mcp_secrets.PasswordBindingError):
                mcp_secrets.resolve_password(grant, profile)
        self.client.put(self.url + "/assistant", json={"access": "none"})
        self.store.load()
        saved = self.store.get(self.connection_id)
        self.assertEqual((saved.assistantUsername, saved.mcpUsername), ("", "outside"))
        self.client.put(self.url + "/assistant", json=inside)
        self.assertEqual(self.share(access="none").json()["mcpUsername"], "")
        self.share(username="outside", password=PASSWORD)
        edited = self.client.put(self.url, json={**self.payload, "username": "other"}).json()
        self.assertEqual((edited["assistantUsername"], edited["mcpUsername"]), ("", ""))
        self.assertFalse(self.accounts())

    def test_only_the_same_effective_user_can_keep_a_password(self) -> None:
        first = self.share(username="reader", password=PASSWORD).json()
        key = self.store.add_mcp_key(self.connection_id)
        for username in ("writer", "", "another"):
            self.assertEqual(self.share(username=username, keepPassword=True).status_code, 409)
        self.assertEqual(self.accounts(), {first["mcpId"]})
        stale = self.share(username="reader", expected={**self.expected, "username": "reader"}, keepPassword=True)
        self.assertEqual(stale.status_code, 409)
        kept = self.share(username=" reader ", label="Reports", keepPassword=True).json()
        self.assertNotEqual(first["mcpId"], kept["mcpId"])
        self.assertEqual(mcp_secrets.resolve_password(kept["mcpId"], replace(self.store.get(self.connection_id),
                                                                             username="reader")), PASSWORD)
        updated = self.share(username="writer", keepPassword=False).json()
        self.assertFalse(self.accounts())
        self.assertNotEqual(kept["mcpId"], updated["mcpId"])
        self.assertEqual(configured_connection(self.store, key)["connections"],
                         [{"id": updated["mcpId"], "name": "postgresql connection", "type": "postgresql"}])
        self.share(username="writer", password=PASSWORD)
        self.assertTrue(self.share(keepPassword=True).json()["mcpPasswordSaved"])

    def test_user_change_during_keychain_read_without_id_change(self) -> None:
        grant = self.share(username="reader", password=PASSWORD).json()["mcpId"]
        original = self.keyring.get_password

        def change_user(service: str, account: str) -> str | None:
            self.store.set_mcp_access(self.connection_id, "read", mcp_id=grant, username="other")
            return original(service, account)

        with patch.object(self.keyring, "get_password", change_user):
            response = self.share(username="reader", keepPassword=True)
        self.assertEqual(response.status_code, 409)
        self.assertEqual(self.store.get(self.connection_id).mcpUsername, "other")
        self.assertEqual(self.accounts(), {grant})

    def test_rejects_bad_names_and_unsupported_engines(self) -> None:
        for user in ("a\n", "\tuser", "a\x00b", "u\x7f", "u\x85", "x" * 129, None, 7):
            with self.subTest(user=user):
                self.assertEqual(self.share(username=user, password=PASSWORD).status_code, 422)
        for engine in ("sqlite", "duckdb", "clickhouse"):
            self.store.add(ConnectionProfile(engine, engine, engine, **self.expected))
            response = self.client.put(f"/api/connections/{engine}/assistant", json={
                "access": "read", "expected": self.expected, "username": "reader", "password": PASSWORD})
            self.assertEqual(response.status_code, 422)
        self.assertFalse(self.accounts())

    def test_legacy_grant_and_empty_user_keep_the_original_binding(self) -> None:
        initial = self.share(password=PASSWORD).json()
        payload = json.loads(self.store.path.read_text(encoding="utf-8"))
        for entry in payload["connections"]:
            del entry["mcpUsername"], entry["assistantUsername"]
        self.store.path.write_text(json.dumps(payload), encoding="utf-8")
        self.store.load()
        legacy = self.store.get(self.connection_id)
        self.assertEqual((legacy.mcpUsername, legacy.assistantUsername), ("", ""))
        self.assertEqual(mcp_secrets.resolve_password(initial["mcpId"], legacy), PASSWORD)
        kept = self.share(username="   ", keepPassword=True).json()
        self.assertEqual(mcp_secrets.resolve_password(kept["mcpId"], legacy), PASSWORD)


class KeepPasswordTests(McpSharingBase):
    """The saved flag of both grants, and saves that carry the stored password over to the new grant id."""

    TARGETS = (("mcp", "mcpId", "mcpPasswordSaved"), ("assistant", "assistantId", "assistantPasswordSaved"))

    def put(self, target: str, **body: object) -> object:
        return self.client.put(f"/api/connections/{self.connection_id}/{target}", json=body)

    def grant(self, target: str, **body: object) -> object:
        return self.put(target, **{"access": "read", "expected": self.expected, **body})

    def saved_flags(self) -> tuple[bool, bool]:
        """Same in the API response and in the file."""
        listed = self.client.get("/api/connections").json()[0]
        stored = json.loads(self.store.path.read_text(encoding="utf-8"))["connections"][0]
        flags = [(entry["mcpPasswordSaved"], entry["assistantPasswordSaved"]) for entry in (listed, stored)]
        self.assertEqual(flags[0], flags[1])
        return flags[0]

    def test_flag_follows_each_grant_separately(self) -> None:
        self.assertEqual(self.saved_flags(), (False, False))
        self.grant("mcp", password=PASSWORD)
        self.assertEqual(self.saved_flags(), (True, False))
        self.grant("assistant", password="inside")
        self.assertEqual(self.saved_flags(), (True, True))
        self.put("mcp", access="none")
        self.assertEqual(self.saved_flags(), (False, True))
        self.assertFalse(self.grant("mcp").json()["mcpPasswordSaved"])  # off and on again starts without a password
        self.assertEqual(len(self.keyring.entries), 1)

    def test_endpoint_edit_clears_the_flags_and_a_rename_does_not(self) -> None:
        url = f"/api/connections/{self.connection_id}"
        for target, _, _ in self.TARGETS:
            self.grant(target, password=PASSWORD)
        self.client.put(url, json={**self.payload, "name": "renamed"})
        self.assertEqual(self.saved_flags(), (True, True))
        self.client.put(url, json={**self.payload, "database": self.db + ".new"})
        self.assertEqual(self.saved_flags(), (False, False))
        self.assertEqual(self.keyring.entries, {})

    def test_keep_carries_the_password_to_the_new_grant_id(self) -> None:
        for target, id_field, flag in self.TARGETS:
            with self.subTest(target=target):
                old = self.grant(target, password=PASSWORD).json()
                response = self.grant(target, label="Renamed", keepPassword=True)
                self.assertEqual(response.status_code, 200, response.text)
                kept = response.json()
                self.assertNotEqual(kept[id_field], old[id_field])
                self.assertTrue(kept[flag])
                self.assertNotIn(old[id_field], self.accounts())
                self.assertEqual(mcp_secrets.resolve_password(kept[id_field], self.store.get(self.connection_id)), PASSWORD)
                self.assertNotIn(PASSWORD, response.text + self.store.path.read_text(encoding="utf-8"))

    def test_new_password_replaces_and_an_explicit_drop_removes(self) -> None:
        self.grant("mcp", password=PASSWORD)
        replaced = self.grant("mcp", password="second").json()
        self.assertEqual(self.accounts(), {replaced["mcpId"]})
        self.assertEqual(mcp_secrets.resolve_password(replaced["mcpId"], self.store.get(self.connection_id)), "second")
        dropped = self.grant("mcp", keepPassword=False).json()
        self.assertEqual((dropped["mcpAccess"], dropped["mcpPasswordSaved"]), ("read", False))
        self.assertEqual(self.keyring.entries, {})

    def test_keep_refuses_a_reloaded_endpoint_or_legacy_entry_without_rebinding(self) -> None:
        for target, _, _ in self.TARGETS:
            self.grant(target, password=PASSWORD)
        data = json.loads(self.store.path.read_text(encoding="utf-8"))
        for legacy in (False, True):
            data["connections"][0]["database"] = self.db if legacy else self.db + ".redirected"
            self.store.path.write_text(json.dumps(data), encoding="utf-8")
            before = self.store.load()[0]
            if legacy:
                for account in self.keyring.entries:
                    self.keyring.entries[account] = PASSWORD
            entries = dict(self.keyring.entries)
            for target, _, _ in self.TARGETS:
                with self.subTest(target=target, legacy=legacy), self.assertNoLogs(level="WARNING"):
                    response = self.grant(target, expected={**self.expected, "database": before.database}, keepPassword=True)
                    self.assertEqual(response.status_code, 422)
                    self.assertIn("AI agent access", response.json()["detail"])
                    self.assertNotIn(PASSWORD, response.text)
                    self.assertNotIn(self.db, response.text)
                    self.assertEqual(before, self.store.get(self.connection_id))
                    self.assertEqual(entries, self.keyring.entries)
        self.assertEqual(self.grant("mcp", password="fresh").status_code, 200)

    def test_ambiguous_or_contradictory_requests_change_nothing(self) -> None:
        self.assertEqual(self.grant("mcp", keepPassword=True).status_code, 409)  # nothing to keep: revoked meanwhile
        self.grant("mcp", password=PASSWORD)
        before, entries = self.store.get(self.connection_id), dict(self.keyring.entries)
        self.assertEqual(self.grant("mcp").status_code, 409)
        self.assertEqual(self.grant("mcp", password="", label="x").status_code, 409)
        both = self.grant("mcp", password="other-secret", keepPassword=True)
        self.assertEqual(both.status_code, 422)
        self.assertNotIn("other-secret", both.text)
        self.assertEqual(self.put("mcp", access="none", keepPassword=True).status_code, 422)
        stale = {**self.expected, "database": "elsewhere"}
        self.assertEqual(self.grant("mcp", expected=stale, keepPassword=True).status_code, 409)
        self.assertEqual(self.store.get(self.connection_id), before)
        self.assertEqual(self.keyring.entries, entries)

    def test_keychain_failures_while_keeping_leave_the_grant_unchanged(self) -> None:
        self.grant("mcp", password=PASSWORD)
        before, entries = self.store.get(self.connection_id), dict(self.keyring.entries)
        failures = {
            "read": patch.object(self.keyring, "get_password", side_effect=RuntimeError(PASSWORD)),
            "write": patch.object(self.keyring, "set_password", side_effect=KeyringError(PASSWORD)),
            "backend": patch.object(self.keyring, "get_keyring", lambda: fail.Keyring()),
        }
        for name, failure in failures.items():
            with self.subTest(failure=name), failure, self.assertNoLogs(level="WARNING"):
                response = self.grant("mcp", label="New", keepPassword=True)
                self.assertEqual(response.status_code, 503)
                self.assertIn("The previous grant is unchanged.", response.json()["detail"])
                self.assertNotIn(PASSWORD, response.text)
            self.assertEqual(self.store.get(self.connection_id), before)
            self.assertEqual(self.keyring.entries, entries)

    def test_entry_deleted_outside_the_app_is_an_error(self) -> None:
        self.grant("mcp", password=PASSWORD)
        before = self.store.get(self.connection_id)
        self.keyring.entries.clear()
        response = self.grant("mcp", keepPassword=True)
        self.assertEqual(response.status_code, 422)
        self.assertIn("no longer in the system keychain", response.json()["detail"])
        self.assertEqual(self.store.get(self.connection_id), before)

    def test_failed_save_while_keeping_removes_only_the_new_entry(self) -> None:
        old = self.grant("mcp", password=PASSWORD).json()
        with patch.object(self.store, "save", side_effect=OSError("disk full")), self.assertRaises(OSError):
            self.grant("mcp", keepPassword=True)
        self.assertEqual(self.accounts(), {old["mcpId"]})
        self.assertTrue(self.store.get(self.connection_id).mcpPasswordSaved)

    def test_older_grants_read_as_not_saved_but_keep_what_the_keychain_holds(self) -> None:
        self.grant("mcp", password=PASSWORD)
        data = json.loads(self.store.path.read_text(encoding="utf-8"))
        for entry in data["connections"]:
            del entry["mcpPasswordSaved"], entry["assistantPasswordSaved"]
        self.store.path.write_text(json.dumps(data), encoding="utf-8")
        self.store.load()
        self.assertFalse(self.client.get("/api/connections").json()[0]["mcpPasswordSaved"])
        kept = self.grant("mcp", keepPassword=True).json()
        self.assertTrue(kept["mcpPasswordSaved"])
        self.assertEqual(mcp_secrets.resolve_password(kept["mcpId"], self.store.get(self.connection_id)), PASSWORD)

    def test_passwordless_grant_can_be_saved_again(self) -> None:
        self.grant("mcp")
        self.assertFalse(self.grant("mcp", keepPassword=True).json()["mcpPasswordSaved"])
        with patch.object(self.keyring, "get_keyring", lambda: fail.Keyring()):
            response = self.grant("mcp", label="No keychain", keepPassword=True)
        self.assertEqual((response.status_code, response.json()["mcpLabel"]), (200, "No keychain"))
        self.assertEqual(self.keyring.entries, {})

    def test_copied_grant_never_carries_its_password_to_another_endpoint(self) -> None:
        self.grant("mcp", password=PASSWORD)
        copy = {**self.store.get(self.connection_id).to_json(), "id": "copy", "database": self.db + ".copy"}
        self.store.add(ConnectionProfile.from_json(copy))
        body = {"access": "read", "expected": {**self.expected, "database": copy["database"]}, "keepPassword": True}
        self.assertEqual(self.client.put("/api/connections/copy/mcp", json=body).status_code, 422)
        self.assertEqual(len(self.keyring.entries), 1)

    def test_listing_connections_never_reads_the_keychain(self) -> None:
        self.grant("mcp", password=PASSWORD)
        with patch.object(self.keyring, "get_password", side_effect=AssertionError("secret read")):
            self.assertTrue(self.client.get("/api/connections").json()[0]["mcpPasswordSaved"])

    def test_change_during_the_keychain_read_wins(self) -> None:
        """The read may wait for a prompt, so it blocks nobody, and the grant is checked again afterwards."""
        url = f"/api/connections/{self.connection_id}"
        changes = {
            "revoke": lambda: self.put("mcp", access="none"),
            "regrant": lambda: self.grant("mcp", password="newer"),
            "endpoint edit": lambda: self.client.put(url, json={**self.payload, "database": self.db + ".new"}),
        }
        for name, change in changes.items():
            with self.subTest(change=name):
                self.client.put(url, json=self.payload)
                self.put("mcp", access="none")
                self.grant("mcp", password=PASSWORD)
                original, statuses, after = self.keyring.get_password, [], []

                def reading(service: str, account: str) -> str | None:
                    password = original(service, account)
                    if not statuses:
                        worker = threading.Thread(target=lambda: statuses.append(change().status_code))
                        worker.start()
                        worker.join(5)  # would time out if the read held mcp_lock
                        after.append((list(statuses), self.store.get(self.connection_id), dict(self.keyring.entries)))
                    return password

                with patch.object(self.keyring, "get_password", reading):
                    response = self.grant("mcp", keepPassword=True)
                self.assertEqual(response.status_code, 409)
                self.assertEqual(after, [([200], self.store.get(self.connection_id), self.keyring.entries)])
                self.assertFalse(any(PASSWORD in entry for entry in self.keyring.entries.values()))


class SavedGrantTests(unittest.TestCase):
    def setUp(self) -> None:
        self.path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "connection.json"
        self.profile = ConnectionProfile("saved", "Reporting", "postgresql", "db.internal.example", 5432,
                                         mcpAccess="write", mcpId="1" * 16, mcpLabel="Legacy")

    def test_malformed_login_disables_only_its_grant(self) -> None:
        entry = {**self.profile.to_json(), "username": "writer", "assistantAccess": "read", "assistantId": "2" * 16,
                 "mcpKeys": ["a" * 64], "mcpPasswordSaved": True, "assistantPasswordSaved": True,
                 "assistantUsername": "inside", "mcpUsername": "outside"}
        for target, other in (("mcp", "assistant"), ("assistant", "mcp")):
            for value in (None, 42, False, [], {}, "\ud800", "u\x00", "x\n", " ", " padded ", "x" * 129):
                with self.subTest(target=target, value=value):
                    saved = ConnectionProfile.from_json({**entry, target + "Username": value})
                    result = saved.to_json()
                    for field, cleared in (("Access", "none"), ("Username", ""), ("Id", ""), ("PasswordSaved", False)):
                        self.assertEqual(result[target + field], cleared)
                        self.assertEqual(result[other + field], entry[other + field])
                    self.assertEqual(bool(saved.mcpKeys), target != "mcp")

    def test_policy_defaults_to_none_survives_edit_and_roundtrip(self) -> None:
        self.path.write_text(json.dumps({"connections": [{"id": "old"}, {"id": "b", "type": "mysql", "mcpAccess": "read"}]}),
                             encoding="utf-8")
        store = ConnectionStore(self.path)
        self.assertEqual([c.mcpAccess for c in store.load()], ["none", "read"])
        edited = store.update(ConnectionProfile.from_json({"id": "b", "name": "Renamed", "mcpAccess": "write"}))
        self.assertEqual(edited.mcpAccess, "read")
        self.assertEqual([c.mcpAccess for c in store.load()], ["none", "read"])

    def test_update_resets_grant_only_when_the_endpoint_or_identity_changes(self) -> None:
        for change in ({"name": "Renamed"}, {"host": "other.example"}, {"port": 5433}, {"username": "someone"},
                       {"database": "other"}, {"parameters": {"path": "/x.db"}}):
            with self.subTest(change=change):
                self.path.write_text(json.dumps({"connections": [self.profile.to_json()]}), encoding="utf-8")
                store = ConnectionStore(self.path)
                store.update(ConnectionProfile.from_json({**self.profile.to_json(), **change}))
                edited = store.load()[0]
                self.assertEqual((edited.mcpAccess, edited.mcpLabel, edited.mcpId),
                                 ("write", "Legacy", "1" * 16) if "name" in change else ("none", "", ""))

    def test_repaired_ids_and_engine_names_never_inherit_grants(self) -> None:
        for field in ("id", "type"):
            for value in (7, "", "\ud800", {"host": "private"}, ["postgresql"], None):
                with self.subTest(field=field, value=value):
                    entry = {**self.profile.to_json(), field: value}
                    self.path.write_text(json.dumps({"connections": [entry]}), encoding="utf-8")
                    store = ConnectionStore(self.path)
                    repaired = store.load()[0]
                    self.assertEqual((repaired.mcpAccess, repaired.mcpLabel, repaired.mcpId), ("none", "", ""))
                    store.save()
                    restored = store.load()[0]
                    self.assertEqual(restored.mcpAccess, "none")
                    if field == "id" and value == 7:
                        self.assertEqual(restored.id, "7")

    def test_saved_flag_needs_a_usable_grant_and_a_real_boolean(self) -> None:
        entry = {**self.profile.to_json(), "mcpPasswordSaved": True}
        self.assertTrue(ConnectionProfile.from_json(entry).mcpPasswordSaved)
        for change in ({"mcpPasswordSaved": "yes"}, {"mcpPasswordSaved": 1}, {"mcpPasswordSaved": None}, {"mcpId": ""},
                       {"mcpAccess": "none"}, {"id": 7}):
            with self.subTest(change=change):
                self.assertIs(ConnectionProfile.from_json({**entry, **change}).mcpPasswordSaved, False)

    def test_malformed_legacy_labels_are_discarded(self) -> None:
        for label in ({"a": 1}, ["x"], 5, True, None, "\ud800"):
            profile = ConnectionProfile.from_json({**self.profile.to_json(), "mcpLabel": label})
            self.assertEqual(profile.mcpLabel, "")
            self.assertEqual(profile.mcpId, self.profile.mcpId)


if __name__ == "__main__":
    unittest.main()
