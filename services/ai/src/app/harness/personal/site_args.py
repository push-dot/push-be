"""What the model gives each site tool."""

from __future__ import annotations

from typing import Literal
from uuid import UUID

from pydantic import BaseModel, Field

from app.harness.personal.vault import SiteArg


class SiteOpenArgs(BaseModel):
    site: SiteArg


class SiteClickArgs(BaseModel):
    i: int


class SiteTypeArgs(BaseModel):
    i: int
    text: str = Field(max_length=2000)


class SiteSelectArgs(BaseModel):
    i: int
    value: str


class SiteUploadArgs(BaseModel):
    i: int
    file_id: UUID


class SiteSubmitField(BaseModel):
    label: str
    value: str = Field(description="file이면 site_upload 결과의 파일 이름")
    kind: Literal["text", "select", "file", "secret"]


class SiteSubmitArgs(BaseModel):
    i: int
    label: str
    url: str
    fields: list[SiteSubmitField]


class SiteFillSecretArgs(BaseModel):
    secret_ref: UUID
    i: int
    field: Literal["password", "username", "otp"]


class SiteCloseArgs(BaseModel):
    pass


class FillFormArgs(BaseModel):
    snapshot_id: str = Field(min_length=8, max_length=80)
    fields: dict[str, str]


class SubmitFormArgs(BaseModel):
    snapshot_id: str = Field(min_length=8, max_length=80)
    label: str = Field(min_length=1, max_length=80)
    form_hash: str = Field(pattern=r"^[0-9a-f]{64}$")


class ViewPageArgs(BaseModel):
    pass


class LiveViewArgs(BaseModel):
    pass
