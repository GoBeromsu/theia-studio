"""IC0 Python side: generated Pydantic models import and accept the schema fixtures; migrations 0001 and 0002 apply."""

from __future__ import annotations

import json
import re
import sqlite3
from pathlib import Path

import jsonschema
import pydantic
import pytest
import studio_contracts

CONTRACTS = Path(__file__).resolve().parent.parent
BUNDLE = json.loads((CONTRACTS / "gen/bundle.schema.json").read_text())
MIGRATION = CONTRACTS / "db/migrations/0001_init.sql"
MIGRATIONS = sorted((CONTRACTS / "db/migrations").glob("[0-9][0-9][0-9][0-9]_*.sql"))


def bundle_validator(title: str) -> jsonschema.protocols.Validator:
    schema = {"$ref": f"#/$defs/{title}", "$defs": BUNDLE["$defs"]}
    return jsonschema.Draft202012Validator(schema, format_checker=jsonschema.Draft202012Validator.FORMAT_CHECKER)


def model(title: str) -> type[pydantic.BaseModel]:
    cls = getattr(studio_contracts, title)
    assert issubclass(cls, pydantic.BaseModel), title
    return cls


def examples() -> list[tuple[str, str, object]]:
    out = []
    for path in sorted((CONTRACTS / "examples").glob("*/*.json")):
        out.append((path.parent.name, path.stem, json.loads(path.read_text())))
    return out


def test_every_bundle_object_type_has_a_python_model() -> None:
    # Primitive aliases (Sha256, CardName, ...) are collapsed into field types (--collapse-root-models).
    objects = [name for name, d in BUNDLE["$defs"].items() if "properties" in d]
    missing = [name for name in objects if not hasattr(studio_contracts, name)]
    assert missing == []
    assert len(objects) > 80


@pytest.mark.parametrize(("title", "name", "value"), examples(), ids=lambda v: v if isinstance(v, str) else "")
def test_example(title: str, name: str, value: object) -> None:
    errors = list(bundle_validator(title).iter_errors(value))
    if name.startswith("valid"):
        assert errors == []
        parsed = model(title).model_validate(value)
        assert parsed.model_dump(mode="json", by_alias=True, exclude_unset=True) == value
    else:
        assert errors, f"{title}/{name} should be rejected"


def test_manifests_parse_as_models() -> None:
    cards = studio_contracts.CardManifest.model_validate_json((CONTRACTS / "cards.json").read_text())
    assert len(cards.cards) == 16
    studio_contracts.StateMachine.model_validate_json((CONTRACTS / "state-machine.json").read_text())
    routes = studio_contracts.RouteList.model_validate_json((CONTRACTS / "routes.json").read_text())
    assert len(routes.routes) > 30


def test_tool_models_round_trip() -> None:
    raw = json.loads((CONTRACTS / "examples/ToolRenderOut/valid.json").read_text())
    out = studio_contracts.ToolRenderOut.model_validate(raw)
    assert out.duration_ms == 57500
    with pytest.raises(pydantic.ValidationError):
        studio_contracts.ToolRenderIn.model_validate({**raw, "schema": "tool.render.in/1"})


EXPECTED_TABLES = {
    "videos", "orders", "cards", "card_edges", "attempts", "draft_gate", "selections", "owner_edits",
    "candidates", "owner_defaults", "diagnosis_findings", "confirmations", "approvals", "blocker_decisions",
    "publish_actions", "quota_ledger", "privacy_watch", "channels", "ref_videos", "ref_video_snapshots",
    "my_video_stats", "folders", "folder_items", "channel_suggestions", "topic_suggestions",
    "style_suggestions", "settings",
}


@pytest.fixture
def db() -> sqlite3.Connection:
    conn = sqlite3.connect(":memory:")
    for migration in MIGRATIONS:
        conn.executescript(migration.read_text())
    return conn


def test_migrations_are_numbered_without_gaps() -> None:
    assert [m.name[:4] for m in MIGRATIONS] == [f"{i:04d}" for i in range(1, len(MIGRATIONS) + 1)]
    assert len(MIGRATIONS) == 5


def test_migration_creates_the_c4_tables(db: sqlite3.Connection) -> None:
    tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    assert tables == EXPECTED_TABLES
    assert db.execute("PRAGMA user_version").fetchone()[0] == len(MIGRATIONS)


def test_every_table_names_its_writer() -> None:
    sql = MIGRATION.read_text()
    blocks = re.split(r"\n(?=-- writer:)", sql)
    tables_with_writer = set()
    for block in blocks:
        if block.startswith("-- writer:"):
            tables_with_writer.update(re.findall(r"CREATE TABLE (\w+)", block))
    assert tables_with_writer == EXPECTED_TABLES


def test_settings_seed_is_a_valid_settings_object(db: sqlite3.Connection) -> None:
    settings = {k: json.loads(v) for k, v in db.execute("SELECT key, value_json FROM settings")}
    assert list(bundle_validator("Settings").iter_errors(settings)) == []
    parsed = studio_contracts.Settings.model_validate(settings)
    assert parsed.draft_gate_timeout_ms == 120 * 60 * 1000
    assert parsed.budget.order_cap_calls == 60
    assert parsed.transcribe_language == "ko"


def test_card_name_check_matches_the_schema_enum(db: sqlite3.Connection) -> None:
    db.execute("INSERT INTO videos VALUES ('vid_X', NULL, 'producing', '/r.mov', NULL, NULL, 't', 't', 'ko')")
    for i, card in enumerate(BUNDLE["$defs"]["CardName"]["enum"]):
        db.execute("INSERT INTO cards (id, video_id, card, state, updated_at) VALUES (?, 'vid_X', ?, 'blocked', 't')", (f"card_{i}", card))
    with pytest.raises(sqlite3.IntegrityError):
        db.execute("INSERT INTO cards (id, video_id, card, state, updated_at) VALUES ('card_x', 'vid_X', 'edit', 'blocked', 't')")
    for state in BUNDLE["$defs"]["CardState"]["enum"]:
        db.execute("UPDATE cards SET state = ? WHERE id = 'card_0'", (state,))


def test_selection_slot_check(db: sqlite3.Connection) -> None:
    db.execute("INSERT INTO videos VALUES ('vid_X', NULL, 'producing', '/r.mov', NULL, NULL, 't', 't', 'ko')")
    for slot in ["captions.style", "motion.seg.0", "motion.seg.12", "thumbnail.pick", "meta.title"]:
        db.execute("INSERT INTO selections (id, video_id, slot, value, created_at) VALUES (?, 'vid_X', ?, NULL, 't')", (slot, slot))
    for bad in ["motion.seg.", "motion.seg.x", "motion.seg.1a", "captions"]:
        with pytest.raises(sqlite3.IntegrityError):
            db.execute("INSERT INTO selections (id, video_id, slot, value, created_at) VALUES (?, 'vid_X', ?, NULL, 't')", (bad, bad))


def test_blocker_decisions_are_append_only(db: sqlite3.Connection) -> None:
    db.execute("INSERT INTO videos VALUES ('vid_X', NULL, 'producing', '/r.mov', NULL, NULL, 't', 't', 'ko')")
    db.execute("INSERT INTO blocker_decisions VALUES ('bd_1', 'hb_1', 'vid_X', 'no', NULL, 'abc', 't1')")
    db.execute("INSERT INTO blocker_decisions VALUES ('bd_2', 'hb_1', 'vid_X', 'yes', 'ok', 'abc', 't2')")
    with pytest.raises(sqlite3.IntegrityError, match="append-only"):
        db.execute("UPDATE blocker_decisions SET decision = 'yes' WHERE id = 'bd_1'")
    with pytest.raises(sqlite3.IntegrityError, match="append-only"):
        db.execute("DELETE FROM blocker_decisions")
    with pytest.raises(sqlite3.IntegrityError):
        db.execute("INSERT INTO blocker_decisions VALUES ('bd_3', 'hb_1', 'vid_X', 'maybe', NULL, 'abc', 't3')")
    latest = db.execute(
        "SELECT decision FROM blocker_decisions WHERE blocker_id = 'hb_1' AND sha256 = 'abc' ORDER BY created_at DESC LIMIT 1"
    ).fetchone()[0]
    assert latest == "yes"


def test_publish_action_kinds_match_the_schema(db: sqlite3.Connection) -> None:
    db.execute("INSERT INTO videos VALUES ('vid_X', NULL, 'producing', '/r.mov', NULL, NULL, 't', 't', 'ko')")
    for i, kind in enumerate(BUNDLE["$defs"]["PublishActionKind"]["enum"]):
        db.execute(
            "INSERT INTO publish_actions (id, video_id, kind, status, request_json, created_at) VALUES (?, 'vid_X', ?, 'pending', '{}', 't')",
            (f"act_{i}", kind),
        )
    with pytest.raises(sqlite3.IntegrityError):
        db.execute("INSERT INTO publish_actions (id, video_id, kind, status, request_json, created_at) VALUES ('act_x', 'vid_X', 'make_public', 'pending', '{}', 't')")
