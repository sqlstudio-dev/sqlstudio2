"""MariaDB connector using its compatible wire protocol."""

from plugins.mysql_connector import MySqlConnector


class MariaDBConnector(MySqlConnector):
    administration = None
    id = "mariadb"
    name = "MariaDB"
    watermark = "mariadb"

    def modeling_versions(self) -> tuple[dict[str, str], ...]:
        return tuple(v for v in super().modeling_versions() if v["id"].startswith("mariadb-"))


plugin = MariaDBConnector()
