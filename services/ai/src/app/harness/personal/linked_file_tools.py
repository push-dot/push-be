"""Files of Drive, Notion and GitHub."""
from __future__ import annotations

from typing import Any
from urllib.parse import urlencode

from app.framework.untrusted import as_data
from app.harness.core_client import CoreError, idempotency_key
from app.harness.personal.terms import terms_apply
from app.harness.personal.tool_args import (
    DriveImportArgs,
    EmptyArgs,
    GitHubFilesArgs,
    GitHubReadArgs,
    NotionImportArgs,
)
from app.harness.personal.tool_core import _audit_read, _flag_on
from app.harness.tools import ToolContext


async def _drive_list_files(ctx: ToolContext, _args: EmptyArgs) -> dict[str, Any]:
    if not _flag_on("GOOGLE_DRIVE_ENABLED"):
        return {"error": "FEATURE_DISABLED"}
    result = await ctx.core.call(
        "GET",
        "/api/v1/integrations/drive",
        user_id=ctx.user_id,
        company_id=ctx.company_id,
    )
    # Core answers 200 with enabled false while Drive is off for this user.
    if result.get("enabled") is False:
        return {"error": "FEATURE_DISABLED"}
    if result.get("consentRequired") is True:
        return {"error": "CONNECTION_CONSENT_REQUIRED"}
    raw = result.get("files")
    files = [
        {
            "id": str(item.get("id") or ""),
            "name": str(item.get("name") or ""),
            "mimeType": str(item.get("mimeType") or ""),
            "status": str(item.get("status") or ""),
        }
        for item in raw if isinstance(item, dict)
    ] if isinstance(raw, list) else []
    return {
        "connected": result.get("connected") is True,
        "needsReauth": result.get("needsReauth") is True,
        "files": files,
    }


async def _drive_import_file(ctx: ToolContext, args: DriveImportArgs) -> dict[str, Any]:
    if not _flag_on("GOOGLE_DRIVE_ENABLED"):
        return {"error": "FEATURE_DISABLED"}
    try:
        result = await ctx.core.call(
            "POST",
            "/api/v1/integrations/drive/import",
            user_id=ctx.user_id,
            company_id=ctx.company_id,
            json={"fileId": args.file_id},
            idempotency_key=idempotency_key(ctx.job_id, ctx.tool_call_id),
        )
    except CoreError as err:
        if err.code not in {"FEATURE_DISABLED", "NOT_FOUND", "INTEGRATION_REQUIRED", "NEEDS_REAUTH", "CONNECTION_CONSENT_REQUIRED"}:
            raise
        return {"error": err.code}
    return {
        "text": as_data(str(result.get("text") or ""), "google_drive"),
        "sourceId": result.get("sourceId"),
        "title": result.get("title"),
    }


# The answers of core the model can explain to the user.
_NOTION_ERRORS = {"FEATURE_DISABLED", "NOTION_RECONNECT_REQUIRED", "NOT_CONNECTED", "CONNECTION_CONSENT_REQUIRED", "PAGE_NOT_SELECTED"}


async def _notion_list_pages(ctx: ToolContext, _args: EmptyArgs) -> dict[str, Any]:
    if not _flag_on("NOTION_ENABLED"):
        return {"error": "FEATURE_DISABLED"}
    try:
        result = await ctx.core.call(
            "GET",
            "/api/v1/integrations/notion/pages",
            user_id=ctx.user_id,
            company_id=ctx.company_id,
        )
    except CoreError as err:
        if err.code not in _NOTION_ERRORS:
            raise
        return {"error": err.code}
    return {"pages": [
        {"id": str(page.get("id") or ""), "title": str(page.get("title") or "")}
        for page in result.get("pages") or [] if isinstance(page, dict)]}


async def _notion_import_page(ctx: ToolContext, args: NotionImportArgs) -> dict[str, Any]:
    if not _flag_on("NOTION_ENABLED"):
        return {"error": "FEATURE_DISABLED"}
    try:
        result = await ctx.core.call(
            "POST",
            "/api/v1/integrations/notion/import",
            user_id=ctx.user_id,
            company_id=ctx.company_id,
            json={"pageId": args.page_id},
            idempotency_key=idempotency_key(ctx.job_id, ctx.tool_call_id),
        )
    except CoreError as err:
        if err.code not in _NOTION_ERRORS:
            raise
        return {"error": err.code}
    return {
        "text": as_data(str(result.get("text") or ""), "notion"),
        "sourceId": result.get("sourceId"),
        "title": result.get("title"),
    }


def _items(result: dict[str, Any]) -> list[dict[str, Any]]:
    raw = result.get("data") if isinstance(result.get("data"), list) else result.get("items")
    return [item for item in raw if isinstance(item, dict)] if isinstance(raw, list) else []


async def _github_list_files(ctx: ToolContext, args: GitHubFilesArgs) -> dict[str, Any]:
    # Core does not ask about the terms on repo-files (Code reads it too), so it is asked here.
    if not _flag_on("GITHUB_READ_ENABLED") or not await terms_apply(ctx.db, ctx.user_id):
        return {"error": "FEATURE_DISABLED"}
    result = await ctx.core.call(
        "GET",
        "/api/v1/integrations/github/repo-files?"
        + urlencode({"repo": args.repo, "query": args.query}),
        user_id=ctx.user_id,
        company_id=ctx.company_id,
    )
    files = _items(result)
    text = "\n".join(
        f"- [{item.get('kind') or ''}] {item.get('path') or ''}" for item in files
    ) or "파일이 없어요."
    await _audit_read(ctx, "github.files", "github_list_files", None,
                      {"repo": args.repo, "query": args.query})
    return {"text": as_data(text, "github"), "count": len(files)}


async def _github_read_file(ctx: ToolContext, args: GitHubReadArgs) -> dict[str, Any]:
    if not _flag_on("GITHUB_READ_ENABLED"):
        return {"error": "FEATURE_DISABLED"}
    try:
        result = await ctx.core.call(
            "GET",
            "/api/v1/integrations/github/contents?"
            + urlencode({"repo": args.repo, "path": args.path}),
            user_id=ctx.user_id,
            company_id=ctx.company_id,
        )
    except CoreError as err:
        if err.code != "FEATURE_DISABLED":
            raise
        return {"error": err.code}
    if result.get("kind") == "dir":
        raw_entries = result.get("entries")
        entries: list[Any] = raw_entries if isinstance(raw_entries, list) else []
        body = "\n".join(f"- {name}" for name in entries if isinstance(name, str))
    else:
        body = str(result.get("text") or "")
    await _audit_read(ctx, "github.read", "github_read_file", None,
                      {"repo": args.repo, "path": args.path})
    return {
        "text": as_data(f"{args.repo}/{args.path}\n\n{body}", "github"),
        "path": args.path,
    }
