-- 01_events.sql — схема аналитики (ГДД §19).
-- Похожа на sharded_events у PostHog: событие, distinct-игрок, JSON-properties,
-- гео-энричмент сервером ($geoip_* колонки вместо сырого IP). Движок — чистый
-- MergeTree (без ZooKeeper): PARTITION BY месяц (месяц переживает месячную
-- объёмность игры, меньше партиций — дешевле merges/backup). TTL нет:
-- сырые данные копим без ретеншена (решение владельца 2026-12-31).
-- properties — тип JSON: субколонки (properties.victim и т.п.) доступны как
-- обычные колонки в SELECT, словари/скаляры строит сам ClickHouse.
CREATE DATABASE IF NOT EXISTS analytics;

CREATE TABLE IF NOT EXISTS analytics.events
(
    event_date   Date,
    event_time   DateTime64(3, 'UTC'),
    uuid         UUID DEFAULT generateUUIDv7(),
    event        LowCardinality(String),
    session_id   String,
    player_id    LowCardinality(String),
    room         LowCardinality(String),
    match_id     LowCardinality(String),
    source       LowCardinality(String),
    host         LowCardinality(String) DEFAULT '', -- площадка клиента: location.host (game.hackstrike.net, 127.0.0.1:9999, …)
    ip           String DEFAULT '',
    country_code LowCardinality(String) DEFAULT '',
    city         String DEFAULT '',
    latitude     Float32 DEFAULT 0,
    longitude    Float32 DEFAULT 0,
    properties   JSON
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(event_date)
ORDER BY (event_date, event_time, session_id)
SETTINGS index_granularity = 8192;
