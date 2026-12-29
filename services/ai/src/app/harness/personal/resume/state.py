from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field
from typing_extensions import TypedDict


class ResumeState(BaseModel):
    status: Literal["active", "done", "cancelled"] = "active"
    phase: Literal[
        "mode_select",
        "intake",
        "analyze",
        "strategy",
        "craft",
        "review",
        "publish",
        "present",
        "feedback",
        "approach",
        "blueprints",
        "path",
    ] = "mode_select"
    work_mode: Literal["resume_based", "experience_blueprint"] | None = None
    scenario: str | None = None
    inputs: dict[Any, Any] = Field(default_factory=dict)
    analysis: dict[Any, Any] = Field(default_factory=dict)
    strategy: dict[Any, Any] = Field(default_factory=dict)
    drafts: dict[Any, Any] = Field(default_factory=dict)
    review: dict[Any, Any] = Field(default_factory=dict)
    template: str | None = None
    profile_photo: bool = True
    draft_version: int = 1
    artifacts: dict[str, str] = Field(default_factory=dict)
    output_targets: list[str] = Field(default_factory=list)
    tone: str | None = None
    warnings: list[str] = Field(default_factory=list)
    approach: str | None = None
    bottleneck_level: str | None = None
    prevention_categories: list[str] = Field(default_factory=list)
    blueprints: dict[Any, Any] = Field(default_factory=dict)
    chosen_project: str = ""
    blueprint_id: str = ""
    access_path: str | None = None
    access_mode: str = "AUTO"
    conversation_id: str = ""
    user_id: str = ""
    job_id: str = ""
    profile_document_id: str = ""
    profile_unsaved: bool = False
    attachment_left_out: bool = False
    evidence_left_out: bool = False
    source_saved: bool | None = None
    intake_asks: int = 0
    gate_epoch: int = 0
    fit_from: float | None = None
    fit_to: float | None = None


class ResumeGraphState(TypedDict, total=False):
    status: str
    phase: str
    work_mode: str | None
    scenario: str | None
    inputs: dict[str, Any]
    analysis: dict[str, Any]
    strategy: dict[str, Any]
    drafts: dict[str, Any]
    review: dict[str, Any]
    template: str | None
    profile_photo: bool
    draft_version: int
    artifacts: dict[str, Any]
    output_targets: list[Any]
    tone: str | None
    warnings: list[Any]
    access_mode: str
    goto: str
    conversation_id: str
    user_id: str
    job_id: str
    retry: bool
    reply: str
    reply_job: str
    parsed_file: str
    github_file: str
    job_file: str
    approach: str | None
    bottleneck_level: str | None
    prevention_categories: list[Any]
    chosen_project: str | None
    blueprints: dict[str, Any]
    blueprint_id: str
    access_path: str | None
    validation_failures: int
    scores: list[Any]
    boost_acked: int
    boost_parts: dict[str, Any]
    boost_rounds: dict[str, Any]
    boost_stopped: str
    boost_kept: bool
    profile_document_id: str
    profile_unsaved: bool
    attachment_left_out: bool
    evidence_left_out: bool
    source_saved: bool | None
    intake_asks: int
    gate_epoch: int
    fit_from: float | None
    fit_to: float | None
