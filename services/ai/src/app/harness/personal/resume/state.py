from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field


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
    inputs: dict = Field(default_factory=dict)
    analysis: dict = Field(default_factory=dict)
    strategy: dict = Field(default_factory=dict)
    drafts: dict = Field(default_factory=dict)
    review: dict = Field(default_factory=dict)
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
    blueprints: dict = Field(default_factory=dict)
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
