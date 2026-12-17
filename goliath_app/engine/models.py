"""Pydantic models for engine-namespace workflow compute actions."""

from __future__ import annotations

from typing import Optional

from pydantic import BaseModel, ConfigDict, Field

from goliath_app.actions.base_models import BoolValueOutput, IntValueOutput, StringValueOutput


class EngineActionInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    tool: str = Field(default="workflow.compute")


class ConstBoolInput(EngineActionInput):
    value: bool


class ConstIntInput(EngineActionInput):
    value: int


class ConstStringInput(EngineActionInput):
    value: str


class ConstPathInput(EngineActionInput):
    value: str = Field(description="Filesystem path literal")


class JsonPathInput(EngineActionInput):
    document: dict[str, object] = Field(default_factory=dict)
    json_path: str = Field(alias="jsonPath")

    model_config = ConfigDict(extra="forbid", populate_by_name=True)


class FsStatInput(EngineActionInput):
    path: str
    check: str = Field(default="exists", description="exists | is_file | is_dir")


class ConstBoolOutput(BoolValueOutput):
    pass


class ConstIntOutput(IntValueOutput):
    pass


class ConstStringOutput(StringValueOutput):
    pass


class ConstPathOutput(StringValueOutput):
    pass


class JsonPathBoolOutput(BoolValueOutput):
    pass


class JsonPathIntOutput(IntValueOutput):
    pass


class JsonPathStringOutput(StringValueOutput):
    pass


class FsStatOutput(BoolValueOutput):
    detail: Optional[str] = Field(default=None, max_length=256)


class GuidedWorkflowGenerateInput(EngineActionInput):
    namespace: str = Field(min_length=1, max_length=64)
    entity_code: str = Field(min_length=1, max_length=64)
    record_id: Optional[str] = Field(default=None, max_length=128)
    max_depth: int = Field(default=3, ge=1, le=6)


class GuidedWorkflowGenerateOutput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    workflow_name: str = Field(max_length=160)
    spec_hash: str = Field(max_length=128)
    step_count: int = Field(ge=0)
    branch_count: int = Field(ge=0)


class GuidedWorkflowStepInput(EngineActionInput):
    step_key: str = Field(min_length=1, max_length=128)
    step_kind: str = Field(min_length=1, max_length=64)
    entity_namespace: str = Field(min_length=1, max_length=64)
    entity_code: str = Field(min_length=1, max_length=64)
    relation_code: str = Field(default="", max_length=64)
    record_id: str = Field(default="", max_length=128)
    branch_choice: str = Field(default="", max_length=128)


class GuidedWorkflowStepOutput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    step_key: str = Field(max_length=128)
    status: str = Field(max_length=32)
    record_id: Optional[str] = Field(default=None, max_length=128)
    branch_choice: Optional[str] = Field(default=None, max_length=128)

