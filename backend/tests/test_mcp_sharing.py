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
import tempfile
import unittest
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
from app.database.connection_store import ConnectionProfile, ConnectionStore
from app.plugins.loader import load_plugins

PASSWORD = "s3cret-pw-value"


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


class McpSharingTests(unittest.TestCase):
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
        self.client = TestClient(app)
        self.addCleanup(self.client.close)
        self.payload = dict(name="demo", type="sqlite", database=self.db, host="localhost", port=0, username="")
        self.connection_id = self.client.post("/api/connections", json=self.payload).json()["id"]
        self.expected = {"host": "localhost", "port": 0, "username": "", "database": self.db, "parameters": {}}

    def share(self, **body: object) -> object:
        body = {"access": "read", "expected": self.expected, **body}
        return self.client.put(f"/api/connections/{self.connection_id}/mcp", json=body)

    def accounts(self) -> set[str]:
        return {account for _, account in self.keyring.entries}

    def test_grant_sets_fields_and_new_id_per_grant(self) -> None:
        first = self.share(password=PASSWORD)
        self.assertEqual(first.status_code, 200, first.text)
        profile = first.json()
        self.assertEqual((profile["mcpAccess"], profile["mcpLabel"]), ("read", "sqlite connection 1"))
        self.assertRegex(profile["mcpId"], r"[0-9a-f]{16}")
        self.assertEqual(self.keyring.entries, {("SQLStudio2", profile["mcpId"]): PASSWORD})
        self.assertEqual(self.store.get(self.connection_id).mcpId, profile["mcpId"])
        second = self.share(password=PASSWORD).json()
        self.assertNotEqual(second["mcpId"], profile["mcpId"])
        self.assertEqual(second["mcpLabel"], "sqlite connection 1")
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
        self.assertEqual(mcp_secrets.resolve_password(first), "inside")
        self.assertEqual(mcp_secrets.resolve_password(other), PASSWORD)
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

    def test_client_configuration_is_paths_only(self) -> None:
        import sys
        script = Path(__file__).resolve().parents[1] / "mcp_server.py"
        self.share(password=PASSWORD)
        for folder in ("", str(self.store.path.parent)):
            with patch.dict("os.environ", {"ENDLESS_DATA_DIR": folder, "ENDLESS_CONNECTIONS_FILE": "secret",
                                           "SQLSTUDIO_PASSWORD_dummy": PASSWORD}):
                config = self.client.get("/api/mcp/client-config").json()
            expected = {"command": sys.executable, "args": ["-I", str(script)]}
            if folder:
                expected["env"] = {"ENDLESS_DATA_DIR": str(Path(folder).resolve())}
            self.assertEqual(config, {"mcpServers": {"sqlstudio2": expected}})

    def test_passwordless_grant_stores_nothing(self) -> None:
        self.assertEqual(self.share().json()["mcpAccess"], "read")
        self.assertEqual(self.keyring.entries, {})

    def test_revoke_clears_profile_and_entry(self) -> None:
        self.share(password=PASSWORD)
        response = self.client.put(f"/api/connections/{self.connection_id}/mcp", json={"access": "none"})
        profile = response.json()
        self.assertEqual((profile["mcpAccess"], profile["mcpLabel"], profile["mcpId"]), ("none", "", ""))
        self.assertEqual(self.keyring.entries, {})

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


class SavedGrantTests(unittest.TestCase):
    def setUp(self) -> None:
        self.path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "connection.json"
        self.profile = ConnectionProfile("saved", "Reporting", "postgresql", "db.internal.example", 5432,
                                         mcpAccess="write", mcpId="1" * 16, mcpLabel="Legacy")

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

    def test_malformed_legacy_labels_are_discarded(self) -> None:
        for label in ({"a": 1}, ["x"], 5, True, None, "\ud800"):
            profile = ConnectionProfile.from_json({**self.profile.to_json(), "mcpLabel": label})
            self.assertEqual(profile.mcpLabel, "")
            self.assertEqual(profile.mcpId, self.profile.mcpId)


if __name__ == "__main__":
    unittest.main()
