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

import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient
from keyring.backends import fail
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

    def share(self, **body: object) -> object:
        return self.client.put(f"/api/connections/{self.connection_id}/mcp", json={"access": "read", **body})

    def accounts(self) -> set[str]:
        return {account for _, account in self.keyring.entries}

    def test_grant_sets_fields_and_new_id_per_grant(self) -> None:
        first = self.share(label="  Analytics  ", password=PASSWORD)
        self.assertEqual(first.status_code, 200, first.text)
        profile = first.json()
        self.assertEqual((profile["mcpAccess"], profile["mcpLabel"]), ("read", "Analytics"))
        self.assertRegex(profile["mcpId"], r"[0-9a-f]{16}")
        self.assertEqual(self.keyring.entries, {("SQLStudio2", profile["mcpId"]): PASSWORD})
        self.assertEqual(self.store.get(self.connection_id).mcpId, profile["mcpId"])
        second = self.share(password=PASSWORD).json()
        self.assertNotEqual(second["mcpId"], profile["mcpId"])
        self.assertEqual(second["mcpLabel"], "sqlite connection 1")
        self.assertEqual(self.accounts(), {second["mcpId"]})

    def test_label_is_limited_to_120_characters(self) -> None:
        self.assertEqual(len(self.share(label="x" * 500).json()["mcpLabel"]), 120)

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
        self.assertNotIn(PASSWORD, self.client.get("/api/mcp/client-config").text)

    def test_failed_delete_does_not_fail_the_action(self) -> None:
        self.share(password=PASSWORD)
        with patch.object(self.keyring, "delete_password", side_effect=mcp_secrets.KeyringError("locked")):
            with self.assertLogs(mcp_secrets.logger, "WARNING") as logs:
                response = self.client.put(f"/api/connections/{self.connection_id}/mcp", json={"access": "none"})
        self.assertEqual(response.status_code, 200)
        self.assertNotIn(PASSWORD, "\n".join(logs.output))

    def test_client_config_shape(self) -> None:
        config = self.client.get("/api/mcp/client-config").json()
        server = config["mcpServers"]["sqlstudio2"]
        self.assertEqual(server["command"], sys.executable)
        self.assertTrue(Path(server["args"][0]).is_absolute())
        self.assertEqual(Path(server["args"][0]).name, "mcp_server.py")
        self.assertTrue(Path(server["args"][0]).is_file())
        self.assertEqual(server["env"], {"ENDLESS_CONNECTIONS_FILE": str(self.store.path.resolve())})

    def test_store_rejects_write_grant(self) -> None:
        with self.assertRaises(ValueError):
            self.store.set_mcp_access(self.connection_id, "write")
        self.assertIsNone(self.store.set_mcp_access("nope", "read"))
        self.assertIsInstance(self.store.get(self.connection_id), ConnectionProfile)


if __name__ == "__main__":
    unittest.main()
