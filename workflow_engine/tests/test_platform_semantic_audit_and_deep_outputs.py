"""G4 (semantic reads audit the object ids returned) and G5 (deep worker output checks)."""

from __future__ import annotations

import uuid

import pytest

from workflow_engine.tests.test_portal_record_editors import _lit, _make_user, _psql, editor_env  # noqa: F401


def _audited_semantic_setup(env: dict[str, str], *, object_id_key: str | None = None) -> dict[str, str]:
    from workflow_engine.tests.helpers.portal_session_test_helpers import open_session_token

    ns = "g4" + uuid.uuid4().hex[:8]
    perm = "meta.schema.read"
    user_id, _org, scope_id = _make_user(env, "G4")
    role_id = int(
        _psql(f"""INSERT INTO "RBAC"."Roles" ("Name", "BypassScope") VALUES ('{ns}_role', false) RETURNING "ID" """, env)
    )
    _psql(
        f"""INSERT INTO "RBAC"."Role_Permissions" ("RoleID", "PermissionID")
            SELECT {role_id}, "ID" FROM "RBAC"."Permissions" WHERE "Name" = {_lit(perm)}""",
        env,
    )
    _psql(
        f"""INSERT INTO "RBAC"."UserRoleGrants" ("UserID", "RoleID", "GrantType", "ScopeID", "Active", "GrantedAtUtc")
            VALUES ({user_id}, {role_id}, 'DIRECT', {scope_id}, true, now())""",
        env,
    )
    class_id = int(
        _psql(
            f"""INSERT INTO "Meta"."Classes" ("Name", "ParentID", "AuditReads")
                SELECT '{ns}/Audited', "ID", true FROM "Meta"."Classes" WHERE "Name" = 'platform/Entity' RETURNING "ID" """,
            env,
        )
    )
    _psql("""SELECT "Meta".sp_backfill_all_class_hierarchies()""", env)
    # Rows 900001 and 900002 carry an object id; the third row has none (counted as unidentified).
    fn = f"public.{ns}_rows"
    _psql(
        f"""CREATE FUNCTION {fn}(p_user integer, p_params jsonb, p_limit integer)
            RETURNS TABLE (obj_id integer, alt_key integer, label text)
            LANGUAGE sql AS $f$
              VALUES (900001, 7001, 'a'), (900002, 7002, 'b'), (NULL::integer, NULL::integer, 'c')
            $f$""",
        env,
    )
    _psql(f"CALL portal.sp_semantic_register_entity({_lit(ns)}, 'audited', 'Audited', '', 's', '1', '', NULL, {class_id})", env)
    entity_id = _psql(f"SELECT id FROM portal.semantic_entity WHERE namespace = {_lit(ns)}", env)
    if object_id_key is not None:
        _psql(f"UPDATE portal.semantic_entity SET audit_object_id_key = {_lit(object_id_key)} WHERE id = {entity_id}", env)
    _psql(
        f"""INSERT INTO portal.semantic_request (request_code, version, namespace, entity_id, target_kind, target_name,
              row_type, params_schema, result_schema, content_hash, required_permission, max_rows)
            VALUES ('{ns}.audited.list', '1', {_lit(ns)}, {entity_id}, 'function', {_lit(fn)},
              'portal.inv_stock_lot_row'::regtype, '{{}}', '{{}}', '', {_lit(perm)}, 10)""",
        env,
    )
    _psql(f"""SELECT count(*) FROM "Meta".sp_grant_semantic_entity_class_read({_lit(ns)})""", env)
    psql = lambda sql: _psql(sql, env)  # noqa: E731
    token = open_session_token(psql, user_id, scope_id=scope_id, role_id=role_id)
    return {"ns": ns, "token": token, "class_id": str(class_id), "user": str(user_id)}


def _run_and_audit(env: dict[str, str], s: dict[str, str]) -> tuple[str, str]:
    rows = _psql(
        f"SELECT count(*) FROM portal.sp_run_semantic_request({_lit(s['token'])}, '{s['ns']}.audited.list', '1', '{{}}'::jsonb)",
        env,
    )
    audit = _psql(
        f"""SELECT object_ids::text || '|' || row_count || '|' || unidentified_row_count || '|' || access_route
            FROM portal.access_audit
            WHERE class_id = {s['class_id']} AND actor_user_id = {s['user']}
            ORDER BY audit_id DESC LIMIT 1""",
        env,
    )
    return rows, audit


def test_semantic_read_audit_records_returned_object_ids(editor_env: dict[str, str]) -> None:
    env = editor_env
    s = _audited_semantic_setup(env)
    rows, audit = _run_and_audit(env, s)
    assert rows == "3"
    assert audit == "{900001,900002}|3|1|semantic.request"
    assert _psql("SELECT count(*) FROM portal.fn_ledger_verify('portal.access_audit')", env) == "0"


def test_semantic_read_audit_honours_entity_object_id_key(editor_env: dict[str, str]) -> None:
    env = editor_env
    s = _audited_semantic_setup(env, object_id_key="alt_key")
    rows, audit = _run_and_audit(env, s)
    assert rows == "3"
    assert audit == "{7001,7002}|3|1|semantic.request"


def test_semantic_row_object_id_rejects_non_integer_ids(editor_env: dict[str, str]) -> None:
    env = editor_env
    assert _psql("""SELECT portal.fn_semantic_row_object_id('{"obj_id": "12"}'::jsonb)""", env) == "12"
    assert _psql("""SELECT portal.fn_semantic_row_object_id('{"obj_id": "x1"}'::jsonb) IS NULL""", env) == "t"
    assert _psql("""SELECT portal.fn_semantic_row_object_id('{"obj_id": 99999999999}'::jsonb) IS NULL""", env) == "t"
    assert _psql("""SELECT portal.fn_semantic_row_object_id('{"ID": 5, "obj_id": 6}'::jsonb)""", env) == "6"
    assert _psql("""SELECT portal.fn_semantic_row_object_id('[1]'::jsonb) IS NULL""", env) == "t"


_NESTED_SCHEMA = """{
  "type": "object", "additionalProperties": false, "required": ["status", "items"],
  "properties": {
    "status": {"type": "string", "enum": ["OK", "WARN"]},
    "items": {
      "type": "array", "maxItems": 2,
      "items": {
        "type": "object", "additionalProperties": false, "required": ["code"],
        "properties": {
          "code": {"type": "string", "maxLength": 4},
          "count": {"type": "integer"},
          "meta": {"type": "object", "additionalProperties": false,
                   "properties": {"tag": {"type": "string", "pattern": "^[a-z]+$"}}}
        }
      }
    }
  }
}"""


@pytest.mark.parametrize(
    ("doc", "message"),
    [
        ('{"status":"OK","items":[{"code":"A1","leak":"patient"}]}', "unexpected output field items[0].leak"),
        ('{"status":"OK","items":[{"count":1}]}', "missing required output field items[0].code"),
        ('{"status":"OK","items":[{"code":"TOOLONG"}]}', "output field items[0].code exceeds maxLength 4"),
        ('{"status":"OK","items":[{"code":"A","count":1.5}]}', "output field items[0].count has type number"),
        ('{"status":"OK","items":[{"code":"A","count":"1"}]}', "output field items[0].count has type string"),
        ('{"status":"OK","items":[{"code":"A","meta":{"tag":"BAD"}}]}', "output field items[0].meta.tag does not match pattern"),
        ('{"status":"OK","items":[{"code":"A","meta":{"tag":"ok","x":1}}]}', "unexpected output field items[0].meta.x"),
        ('{"status":"OK","items":[{"code":"A"},{"code":"B"},{"code":"C"}]}', "output field items exceeds maxItems 2"),
        ('{"status":"OK","items":{"code":"A"}}', "output field items has type object"),
        ('{"status":"NO","items":[]}', "output field status value not in allowed enum"),
        ('{"status":"OK","items":[],"extra":1}', "unexpected output field extra not declared"),
    ],
)
def test_nested_worker_output_is_checked_at_every_level(editor_env: dict[str, str], doc: str, message: str) -> None:
    with pytest.raises(RuntimeError, match=message.replace("[", r"\[").replace("]", r"\]").replace(".", r"\.")):
        _psql(f"SELECT wf.fn_validate_output_node({_lit(_NESTED_SCHEMA)}::jsonb, {_lit(doc)}::jsonb, '$', 0)", editor_env)


def test_valid_nested_worker_output_passes(editor_env: dict[str, str]) -> None:
    doc = '{"status":"WARN","items":[{"code":"A1","count":2,"meta":{"tag":"ok"}},{"code":"B"}]}'
    assert _psql(f"SELECT wf.fn_validate_output_node({_lit(_NESTED_SCHEMA)}::jsonb, {_lit(doc)}::jsonb, '$', 0)", editor_env) == ""


def test_output_nesting_depth_is_bounded(editor_env: dict[str, str]) -> None:
    schema = '{"type":"object"}'
    doc = "1"
    for _ in range(40):
        doc = '{"a":' + doc + "}"
        schema = '{"type":"object","properties":{"a":' + schema + "}}"
    with pytest.raises(RuntimeError, match="nests deeper than 32 levels"):
        _psql(f"SELECT wf.fn_validate_output_node({_lit(schema)}::jsonb, {_lit(doc)}::jsonb, '$', 0)", editor_env)


def test_output_validation_walks_anyof_oneof_allof_and_defs(editor_env: dict[str, str]) -> None:
    schema = """{
      "$defs": {
        "Detail": {
          "type": "object",
          "additionalProperties": false,
          "required": ["tag"],
          "properties": {"tag": {"type": "string", "pattern": "^[a-z0-9_]+$"}}
        }
      },
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "note": {"anyOf": [{"type": "string", "maxLength": 8}, {"type": "null"}]},
        "sub": {"anyOf": [{"$ref": "#/$defs/Detail"}, {"type": "null"}]}
      }
    }"""
    assert _psql(
        f"""SELECT wf.fn_validate_output_node({_lit(schema)}::jsonb, '{{"note":"ok","sub":{{"tag":"k1"}}}}'::jsonb, '$', 0)""",
        editor_env,
    ) == ""
    assert _psql(
        f"""SELECT wf.fn_validate_output_node({_lit(schema)}::jsonb, '{{"note":null,"sub":null}}'::jsonb, '$', 0)""",
        editor_env,
    ) == ""
    with pytest.raises(RuntimeError, match="exceeds maxLength 8"):
        _psql(
            f"""SELECT wf.fn_validate_output_node({_lit(schema)}::jsonb, '{{"note":"toolongvalue"}}'::jsonb, '$', 0)""",
            editor_env,
        )
    with pytest.raises(RuntimeError, match="unexpected output field sub\\.extra"):
        _psql(
            f"""SELECT wf.fn_validate_output_node({_lit(schema)}::jsonb, '{{"sub":{{"tag":"ok","extra":1}}}}'::jsonb, '$', 0)""",
            editor_env,
        )


def test_storage_credential_issuance_scope_and_quiet_reconciliation(editor_env: dict[str, str]) -> None:
    from workflow_engine.rest.db.base import WorkerCallAuth
    from workflow_engine.rest.db.postgres import PostgresGatewayDb
    from workflow_engine.tests.helpers.pg_integration import seed_minimal_workflow, start_instance

    env = editor_env
    dsn = f"postgresql://{env['PGUSER']}:{env['PGPASSWORD']}@{env['PGHOST']}:{env['PGPORT']}/{env['PGDATABASE']}"
    ep_bound = f"ep-bound-{uuid.uuid4().hex[:6]}"
    ep_other = f"ep-other-{uuid.uuid4().hex[:6]}"
    for ep in (ep_bound, ep_other):
        _psql(
            f"""INSERT INTO cfg.credential (name, status, content_hash, provider, auth_mode, secret_json)
                VALUES ('{ep}', 'published', md5('{ep}'), 's3', 'vault_ref',
                        jsonb_build_object('authMode', 'vault_ref', 'secretRef', 'kv:storage/{ep}'));
                INSERT INTO cfg.storage_endpoint (name, status, content_hash, provider, location_json, credential_name)
                VALUES ('{ep}', 'published', md5('{ep}'), 's3', '{{"bucket":"b","prefix":"p/"}}'::jsonb, '{ep}');""",
            env,
        )

    version_id, worker_id, identity = seed_minimal_workflow(dsn)
    instance_id = start_instance(dsn, version_id)
    node_exec = int(_psql(f"SELECT id FROM wf.node_execution WHERE workflow_instance_id = {instance_id} ORDER BY id LIMIT 1", env))
    _psql(
        f"""DELETE FROM wf.task_lease WHERE node_execution_id = {node_exec};
            INSERT INTO wf.task_lease (node_execution_id, worker_id, lease_expires_at_utc)
            VALUES ({node_exec}, {worker_id}, now() + interval '10 minutes');
            UPDATE wf.node_execution
            SET input_json = jsonb_build_object('storageEndpointName', '{ep_bound}')
            WHERE id = {node_exec};""",
        env,
    )

    db = PostgresGatewayDb(dsn)
    try:
        opened = db.worker_open_session(identity, "127.0.0.1")
        token = str(opened["session_token"])
        # Bound endpoint succeeds.
        ref = _psql(
            f"""SELECT secret_ref FROM wf.sp_worker_storage_credential_issue(
                  {worker_id}, {_lit(token)}, {_lit(identity)}, '127.0.0.1',
                  {_lit(ep_bound)}, {node_exec}, 'corr-bound-0001')""",
            env,
        )
        assert ref == f"kv:storage/{ep_bound}"

        # Unbound published vault_ref endpoint is refused with 42501.
        with pytest.raises(RuntimeError, match="not authorized"):
            _psql(
                f"""SELECT secret_ref FROM wf.sp_worker_storage_credential_issue(
                      {worker_id}, {_lit(token)}, {_lit(identity)}, '127.0.0.1',
                      {_lit(ep_other)}, {node_exec}, 'corr-other-0001')""",
                env,
            )

        # Unissued access on ep_other is caught even though ep_other had zero issuances in the window.
        auth = WorkerCallAuth(
            worker_id=worker_id,
            session_token=token,
            identity_token=identity,
            client_ip="127.0.0.1",
        )
        db.worker_record_storage_access(
            auth,
            storage_endpoint_name=ep_other,
            provider="s3",
            operation="read",
            bucket_or_container="b",
            object_key="p/x.bin",
            correlation_id="quiet-other-0001",
            workflow_instance_id=instance_id,
            node_execution_id=node_exec,
        )
        finding = _psql(
            f"""SELECT finding FROM portal.fn_storage_credential_reconciliation()
                WHERE storage_endpoint_name = {_lit(ep_other)} AND correlation_id = 'quiet-other-0001'""",
            env,
        )
        assert finding == "access_without_issuance"
    finally:
        db.close()
