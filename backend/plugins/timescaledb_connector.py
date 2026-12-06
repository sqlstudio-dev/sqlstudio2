"""TimescaleDB connector using the PostgreSQL wire protocol."""

from plugins.postgresql_connector import PostgreSqlConnector


class TimescaleDBConnector(PostgreSqlConnector):
    id = "timescaledb"
    name = "TimescaleDB"
    watermark = "timescaledb"
    aliases = ("timescale",)


plugin = TimescaleDBConnector()
