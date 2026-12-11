"""G5: the CI output-schema policy walks nested objects and array items, not only top-level keys."""

from __future__ import annotations

from typing import Any

from goliath_app.actions.output_schema_policy import validate_output_schema_policy


def _catalog(schema: dict[str, Any]) -> dict[str, Any]:
    return {"actions": {"demo.act": {"schemas": {"output": {"schema_json": schema}}}}}


def _closed(**props: Any) -> dict[str, Any]:
    return {"type": "object", "additionalProperties": False, "properties": props}


def test_nested_open_object_is_a_violation() -> None:
    schema = _closed(rows={"type": "array", "items": {"type": "object", "properties": {}}})
    assert validate_output_schema_policy(_catalog(schema)) == [
        "demo.act.rows[]: nested output object must set additionalProperties=false"
    ]


def test_nested_unbounded_string_is_a_violation() -> None:
    schema = _closed(meta=_closed(note={"type": "string"}))
    assert validate_output_schema_policy(_catalog(schema)) == [
        "demo.act.meta.note: output string field lacks enum/pattern/maxLength/format or recorded exemption"
    ]


def test_fully_closed_and_bounded_nested_schema_passes() -> None:
    schema = _closed(
        rows={"type": "array", "items": _closed(code={"type": "string", "maxLength": 8})},
        meta=_closed(kind={"type": "string", "enum": ["a", "b"]}),
    )
    assert validate_output_schema_policy(_catalog(schema)) == []


def test_nested_exemption_needs_a_reason_and_the_exact_path() -> None:
    schema = _closed(rows={"type": "array", "items": {"type": "object"}})
    assert validate_output_schema_policy(
        _catalog(schema), {"exempt_properties": {"demo.act.rows[]": {"reason": "adapter-defined records"}}}
    ) == []
    assert validate_output_schema_policy(
        _catalog(schema), {"exempt_properties": {"demo.act.rows[]": {"reason": "  "}}}
    ) != []
    assert validate_output_schema_policy(
        _catalog(schema), {"exempt_properties": {"demo.act.rows": {"reason": "wrong path"}}}
    ) != []


def test_top_level_open_output_exemption_does_not_open_nested_objects() -> None:
    schema = {"type": "object", "properties": {"inner": {"type": "object", "properties": {}}}}
    violations = validate_output_schema_policy(
        _catalog(schema), {"exempt_open_outputs": {"demo.act": {"reason": "legacy"}}}
    )
    assert violations == ["demo.act.inner: nested output object must set additionalProperties=false"]


def test_runaway_nesting_is_refused() -> None:
    node: dict[str, Any] = {"type": "string", "maxLength": 1}
    for _ in range(20):
        node = _closed(n=node)
    violations = validate_output_schema_policy(_catalog(node))
    assert any("nests deeper than 16 levels" in v for v in violations)


def test_anyof_oneof_allof_and_defs_refs_are_walked() -> None:
    schema_bad_anyof = _closed(
        detail={"anyOf": [{"type": "string"}, {"type": "null"}]}
    )
    assert validate_output_schema_policy(_catalog(schema_bad_anyof)) == [
        "demo.act.detail: output string field lacks enum/pattern/maxLength/format or recorded exemption"
    ]

    schema_good_anyof = _closed(
        detail={"anyOf": [{"type": "string", "maxLength": 64}, {"type": "null"}]}
    )
    assert validate_output_schema_policy(_catalog(schema_good_anyof)) == []

    schema_refs_bad = {
        "$defs": {
            "Sub": {"type": "object", "properties": {"note": {"type": "string"}}}
        },
        **_closed(sub={"$ref": "#/$defs/Sub"}),
    }
    assert validate_output_schema_policy(_catalog(schema_refs_bad)) == [
        "demo.act.sub: nested output object must set additionalProperties=false",
        "demo.act.sub.note: output string field lacks enum/pattern/maxLength/format or recorded exemption",
    ]

    schema_refs_good = {
        "$defs": {
            "Sub": _closed(note={"type": "string", "maxLength": 32}),
        },
        **_closed(
            sub={"$ref": "#/$defs/Sub"},
            combo={"oneOf": [{"type": "string", "maxLength": 8}, {"type": "integer"}]},
            merged={"allOf": [_closed(tag={"type": "string", "pattern": "^[a-z]+$"})]},
        ),
    }
    assert validate_output_schema_policy(_catalog(schema_refs_good)) == []

    schema_bad_ref = _closed(sub={"$ref": "#/$defs/DoesNotExist"})
    assert validate_output_schema_policy(_catalog(schema_bad_ref)) == [
        "demo.act.sub: unresolved output schema $ref '#/$defs/DoesNotExist'"
    ]

    schema_cyclic_ref = {
        "$defs": {
            "Node": _closed(
                name={"type": "string", "maxLength": 16},
                next={"anyOf": [{"$ref": "#/$defs/Node"}, {"type": "null"}]},
            )
        },
        **_closed(head={"$ref": "#/$defs/Node"}),
    }
    assert validate_output_schema_policy(_catalog(schema_cyclic_ref)) == []
