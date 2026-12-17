# Contracts proposal: unreadable source handling

Status: Implemented in PR1 on branch `fix/resume-extract-unreadable` (based on `origin/develop` @ 38c513b4).

## Verified problem

- `services/ai/src/app/ingest/pdf_text.py:19-31` extracts with pypdf 7.2.0. On the QA file
  `/Volumes/Untitled/push-qa-assets/resume-hanseoyun-text.pdf`: pypdf gives 1,292 chars with
  **34.3% control chars, 0% Hangul**; pdfplumber 0.11.11 gives 1,297 chars with **0% control chars,
  37.9% Hangul** (pdftotext also clean, 2,302 bytes). Extraction is the root cause.
- `services/ai/src/app/api/routers/evidence.py:30-40` returns 200 for any extraction, including empty.
  `services/ai/src/app/domain/profile_draft.py:15-16` returns a blank draft for empty text, and the
  label-only parser (`profile_draft.py:3,56-60`) returns blank for readable-but-unlabeled resumes.
- `services/ai/src/app/domain/services/evidence.py:108-131` `_source_text` returns `""` for a valid PDF
  with no text; `evidence.py:146-164` turns that into `NEEDS_INPUT` for `career-evidence/import`.
  That import behavior must stay.
- `services/core-api/src/routes/documents.ts:847-864` `convertOwnedSource` creates a HUB_PROFILE shell
  and enqueues ingest for PDF/DOCX. `services/ai/src/app/workers/handlers/ingest.py:87-111`
  `_fill_profile_document` writes a version from `source["text"]` with no emptiness check, and
  `ingest.py:127-134` indexes source text with no check. A blank profile is the result.
- `sources` (`db/migrations/0001_init.sql:61-71`) has only `status` (default `STORED`), written at
  `services/core-api/src/routes/sources.ts:63-84`; payloads mapped at `sources.ts:93-103,156-172`.
- `services/ai/src/app/harness/personal/resume/tools.py:90-105` `parse_attachment` queries only
  `career_evidence` and `conversation_attachments`, never `sources`.
- Gateway needs no change: `services/gateway/src/routes/owner.ts:35` already routes profile-draft to
  python and `owner.ts:100` routes `POST /documents/{id}/profile` to core.

## Final contract names

### 1. `textQuality` (API) / `text_quality` (DB)

Enum values, final:

| value | meaning |
|---|---|
| `UNKNOWN` | not assessed yet: every pre-migration row, and a fresh upload before ingest finishes. Clients treat it as pending, never as an error. |
| `READABLE` | extraction passed the quality gate |
| `UNREADABLE` | no usable text: empty, too short, garbled, or extraction failed |

Added to these payloads:

- `Source` — `packages/contracts/spec/documents.ts:594-602` (GET `/sources/{id}`).
- `DocumentsSourceUpload` — `documents.ts:603-611` (POST `/sources` response; always `UNKNOWN` at creation).
- `DocumentsLibraryItem` — `documents.ts:612-623` (GET `/sources`, PATCH rename). Upload rows carry the
  stored value; AI-origin rows report `READABLE` (native JSON, no extraction).
- `DocumentsProfileDraft` — `documents.ts:624-631` **unchanged**. A 200 is only returned when the text
  is READABLE; the 422 error carries `details.textQuality = "UNREADABLE"`.

`textQuality`, not `parseStatus`: `sources.status` already means storage lifecycle (`STORED`). Keeping
the extraction outcome separate leaves PR2 free to add a parse status without overloading `status`.

### 2. Error: HTTP 422 `UNREADABLE_SOURCE`

Returned by both:

- `GET /api/v1/sources/{id}/profile-draft` (`documents.ts:360-366`).
- `POST /api/v1/documents/{id}/profile` (`documents.ts:104-113`) when `{id}` is an uploaded source with
  `text_quality = 'UNREADABLE'`.

Body (existing envelope; AI `app/api/errors.py:35-36`, core `http.ts:62-64`):

```json
{
  "error": {
    "code": "UNREADABLE_SOURCE",
    "message": "the source has no readable text",
    "requestId": "req_...",
    "details": { "field": "sourceId", "textQuality": "UNREADABLE" }
  }
}
```

- `details.field` is `sourceId` on both endpoints: in this branch the path id is a source id, matching
  the existing profile-draft 422s (`evidence.py:120,126`).
- The existing profile-draft "no stored file" and "PDF cannot be read" 422s become `UNREADABLE_SOURCE`
  too, so the app has one branch. They were `VALIDATION_ERROR` with `details: {field}`; tests at
  `services/ai/tests/test_profile_draft.py:161-172` are updated.
- `career-evidence/import` keeps its behavior: a valid PDF with empty text still returns 202
  `NEEDS_INPUT` (`evidence.py:146-164`). Only the no-file/corrupt-PDF raises change code, still 422.
- `UNKNOWN` on `POST /documents/{id}/profile` is allowed (202 for pdf/docx, 200 for text) because core
  cannot parse PDFs synchronously. The fill job is the backstop: it fails `UNREADABLE_SOURCE` and
  writes no version, so a blank profile cannot be produced. App flow: upload, poll
  `GET /sources/{id}` until `textQuality != UNKNOWN`, then convert.

### 3. Quality rule (one shared AI module)

New `services/ai/src/app/ingest/text_quality.py`:

- `normalize(text) = "".join(text.split())` — all Unicode whitespace removed.
- `UNREADABLE` when any of:
  - `len(normalize(text)) < 20` (`MIN_TEXT_CHARS = 20`), or
  - control/format/private-use/unassigned ratio `> 0.05` (`MAX_CONTROL_RATIO = 0.05`; Unicode categories
    Cc/Cf/Cs/Co/Cn, excluding whitespace), or
  - U+FFFD replacement ratio `> 0.01` (`MAX_REPLACEMENT_RATIO = 0.01`).
- Otherwise `READABLE`. `assess_text_quality(text) -> str` returns only READABLE/UNREADABLE;
  `UNKNOWN` is a DB/API state for "not assessed".
- Why 20: below any usable profile, above page numbers, watermarks and stray glyphs. It intentionally
  rejects "name only" PDFs that would still produce an empty profile.
- Why 5% / 1%: measured separation on the QA PDF (pypdf 34.3% control vs pdfplumber 0%). No
  language/script heuristics in PR1, to avoid false positives on multilingual resumes. Accepted limit:
  a shifted-letter-only garbling with no control chars could pass; pdfplumber fixes the known
  font-mapping case.

### 4. Ingest records the status

Yes, the ingest job writes `sources.text_quality`:

- `services/ai/src/app/rag/readers.py:28-41` `read_source` returns `text_quality` from
  `assess_text_quality` for PDF, DOCX and text. (`readers.py` has no pypdf usage; it already delegates
  to `read_pdf_text`.)
- `services/ai/src/app/workers/handlers/ingest.py:127-134` source branch persists the quality. If
  UNREADABLE it calls `ingest_text(..., "")` (clears stale nodes, `rag/pipeline.py:50-67`) and returns
  `{"nodes": 0, "textQuality": "UNREADABLE"}`; the job succeeds, no garbage embeddings.
- `ingest.py:87-111` `_fill_profile_document` persists quality first; if UNREADABLE it raises
  `JobFailed({"code": "UNREADABLE_SOURCE", "message": "the source has no readable text"})` before
  `md_to_doc`, so no `document_versions` row is written.
- `ingest.py:40-43` reindex source step persists quality too, so an admin reindex backfills legacy rows.
- `services/ai/src/app/infrastructure/store_evidence.py:59-82` gains `SourceStore.set_text_quality`.
  The profile-draft route persists its assessment as well, so one read moves a legacy row out of
  `UNKNOWN`.

### 5. DB migration and who runs it

`db/migrations/0103_source_text_quality.sql`:

```sql
ALTER TABLE sources ADD COLUMN text_quality text NOT NULL DEFAULT 'UNKNOWN';
ALTER TABLE sources ADD CONSTRAINT sources_text_quality_chk
  CHECK (text_quality IN ('UNKNOWN', 'READABLE', 'UNREADABLE'));
```

- Existing rows: `UNKNOWN`. No SQL backfill; lazy assessment on read/ingest, or bulk via reindex.
- `RUN_MIGRATIONS=0` on staging (`infra/vps/compose.staging.yaml:53`) and production
  (`infra/vps/compose.yaml:60`). Migrations run only through `.github/workflows/migrate.yml`.
- Order for PR1: `gh workflow run migrate.yml --ref fix/resume-extract-unreadable -f transport=tcp
  -f environment=staging` **before merge** (the workflow checks out the selected ref, so the branch
  migration is applied). Merge then deploys develop to staging.
- Production: not touched by this worker. Owner runs
  `gh workflow run migrate.yml --ref develop -f transport=tcp -f environment=production` before the
  production deploy, per `infra/vps/README.md:84`.
- Skew safety: core reads `COALESCE(to_jsonb(sources)->>'text_quality','UNKNOWN')` (same pattern as
  `doc_kind` at `services/core-api/src/routes/sources.ts:130,169`) and AI `SourceStore.get` uses the
  same expression, so code deployed before the migration returns `UNKNOWN` instead of 500. The
  `set_text_quality` UPDATE needs the column, so the migration must precede the AI deploy that calls it.

### 6. Bot attachment lookup (`parse_attachment`)

`services/ai/src/app/harness/personal/resume/tools.py:90-105`:

- Lookup order: `career_evidence` -> `sources` -> `conversation_attachments`.
- New query:

  ```sql
  SELECT file_name, mime_type, content FROM sources WHERE id = $1 AND user_id = $2
  ```

- PDF -> `read_pdf_text`; text mime or `.txt/.md/.markdown` -> UTF-8 decode with
  `errors="replace"`; other types -> `{"error": "UNSUPPORTED_TYPE"}` (same as conversation
  attachments).
- Extraction failure or `assess_text_quality` UNREADABLE -> `{"error": "UNREADABLE_SOURCE"}` so the
  bot can tell the user instead of returning an empty resume. Success ->
  `{"title": file_name, "text": text[:20000]}`.
- The tool is Tier.READ; it must not write `text_quality`.

## File:line change map (PR1)

Contracts

- `packages/contracts/spec/documents.ts:104-113` — POST `/documents/{id}/profile` description: add 422
  `UNREADABLE_SOURCE`.
- `packages/contracts/spec/documents.ts:360-366` — profile-draft description: add 422
  `UNREADABLE_SOURCE` and the details shape.
- `packages/contracts/spec/documents.ts:594-611` — `textQuality` on `Source` and
  `DocumentsSourceUpload`.
- `packages/contracts/spec/documents.ts:612-623` — `textQuality` on `DocumentsLibraryItem`.
- `packages/contracts/spec/documents.ts:624-631` — `DocumentsProfileDraft` unchanged (documented why).
- `packages/contracts/src/schema.ts` — regenerate with `npm run contracts`.

Core (`services/core-api`)

- `src/routes/sources.ts:63-84` — upload response adds `textQuality: "UNKNOWN"`; DB default fills the
  column.
- `src/routes/sources.ts:89-103` — `LibraryItem` type, `sourceItem`, `documentLibraryItem` add
  `textQuality` (AI rows `READABLE`).
- `src/routes/sources.ts:129-133` — list SELECT adds the skew-safe `text_quality` expression.
- `src/routes/sources.ts:156-172` — GET and rename responses include `textQuality`.
- `src/routes/documents.ts:847-864` — `convertOwnedSource` selects `text_quality` and throws
  `new HttpError(422, "UNREADABLE_SOURCE", "the source has no readable text",
  { field: "sourceId", textQuality: "UNREADABLE" })` before creating a document.
- `src/jobs/ingest.ts` — unchanged.
- `test/documents.test.ts` (near 493-511) — UNREADABLE source -> 422 and no inserts; UNKNOWN -> still
  202; text source UNKNOWN -> 200. Add `textQuality` assertions on GET/list/upload payloads.

Gateway

- No code change. `services/gateway/src/routes/owner.ts:35,100` already route both endpoints.
  Existing `services/gateway/test/owner-crud-moves.test.ts:29` and `owner-deny.test.ts:19` stay green.

AI (`services/ai`)

- `pyproject.toml:10` — add `pdfplumber>=0.11.11`. Keep `pypdf>=7.2.0`: `infrastructure/doc_render.py:116`
  and `harness/personal/resume/profile_document.py:74` use it for stamping/page counts, not extraction.
- `uv.lock` — regenerate (`uv lock`).
- `src/app/ingest/pdf_text.py:19-31` — pdfplumber extraction; update comments at :11 and :37. Child
  process isolation, page/char caps and deadline unchanged.
- `src/app/ingest/text_quality.py` — new `assess_text_quality`, constants.
- `src/app/rag/readers.py:28-41` — `read_source` adds `text_quality`.
- `src/app/domain/errors.py` — `UNREADABLE_SOURCE` constant + `unreadable_source()` helper
  (422, `details {field, textQuality}`).
- `src/app/domain/entities/evidence.py:52-61` — `Source.text_quality: str = "UNKNOWN"`.
- `src/app/infrastructure/store_evidence.py:59-82` — skew-safe `text_quality` SELECT + `set_text_quality`.
- `src/app/domain/services/evidence.py:108-131` — no-file/PDF-read failures raise `unreadable_source`;
  a valid PDF with empty text still returns `""` so import stays `NEEDS_INPUT`.
- `src/app/api/routers/evidence.py:30-40` — assess, persist, 422 if UNREADABLE, else parse.
- `src/app/workers/handlers/ingest.py:40-43,87-111,127-134` — persist quality, block fill, clear nodes.
- `src/app/harness/personal/resume/tools.py:90-105` — `sources` lookup.
- Tests:
  - `tests/test_text_quality.py` (new) — threshold boundary (19 vs 20 non-whitespace chars), control
    ratio, U+FFFD ratio, whitespace normalization.
  - `tests/test_cov_ingest_pdf_text.py` — pdfplumber extraction; the non-PDF exception is pdfplumber's
    `PdfminerException` (it wraps pdfminer's `PDFSyntaxError`).
  - `tests/test_pdf_text_extraction.py` — add the QA PDF as a fixture and assert `한서윤` is extracted
    and no `\x01` (no reportlab dependency, so it runs in the test-only CI job).
  - `tests/test_profile_draft.py` — blank PDF now 422 `UNREADABLE_SOURCE`; garbled text source 422;
    short text 422; readable unlabeled PDF still 200 blank (PR2 fixes parsing); import empty PDF still
    `NEEDS_INPUT`.
  - `tests/test_cov_svc_evidence.py` — import with empty PDF text stays `NEEDS_INPUT`; no-file/corrupt
    PDF now `UNREADABLE_SOURCE`.
  - `tests/test_cov_rag_readers.py` — `read_source` returns `text_quality`.
  - `tests/test_harness_resume_tools.py` — `parse_attachment` finds a `sources` PDF; unreadable source
    returns `{"error": "UNREADABLE_SOURCE"}`; unknown id still `NOT_FOUND`.

## PR2: LLM profile draft (implemented on this branch)

`GET /api/v1/sources/{id}/profile-draft` parses readable text with the managed model instead of only
the label parser.

- `services/ai/src/app/framework/profile_draft_llm.py`: `levers_for("PERSONAL", user.plan, config)`
  -> `chat_model_for` (text only, no web search, no reasoning, temperature 0) ->
  `astructured_reply` with a pydantic schema. Staging sets `MODEL_FREE/PRO/ULTRA` to
  `deepseek/deepseek-v4.1-flash-1017`, so every plan uses that default there.
- Fields: `displayName` (the model may answer `name`), `headline`, `tenureYears`, `intro`,
  `careers` (`company`, `title`, `start`, `end`), `projects` (`name`, `description`, `start`, `end`),
  `skills`.
- `DocumentsProfileDraft.projects` is additive and optional (`documents.ts`); existing fields stay
  required. Gateway/core need no change: the gateway already proxies this route to the AI service
  and passes the JSON through.
- Guardrails: 20s timeout; any failure, timeout or invalid JSON falls back to the label parser, never
  a 500. Output is stripped, length-capped, unknown keys dropped, empty career/project entries and
  duplicate skills removed. The prompt forbids inventing facts, and resume text is passed through
  `as_data`.
- PR1 `UNREADABLE_SOURCE` behavior is unchanged.

## Verification (after PR1 merges to develop)

1. Before merge: `gh workflow run migrate.yml --ref fix/resume-extract-unreadable -f transport=tcp
   -f environment=staging`.
2. Read the staging bearer from `/Volumes/Untitled/push-qa-assets/secret/staging-pro-token.json` in the
   shell only; never print it.
3. Upload `resume-hanseoyun-text.pdf`: `GET /sources/{id}` -> `textQuality: READABLE`;
   `GET /sources/{id}/profile-draft` -> 200. (Label parser may return mostly blank fields until PR2;
   that is expected.)
4. Upload `resume-hanseoyun.pdf` (image-only, pdfplumber extracts 0 chars): `textQuality: UNREADABLE`;
   `GET /sources/{id}/profile-draft` -> 422 `UNREADABLE_SOURCE`; `POST /documents/{id}/profile` -> 422
   `UNREADABLE_SOURCE`; no `document_versions` row for the source.
5. PR2: profile-draft for the text PDF shows displayName `한서윤`, 2 careers, 2 projects, skills.

## Non-goals

- No PyMuPDF (AGPL). No pypdf fallback for extraction.
- No change to `career-evidence/import` empty -> `NEEDS_INPUT` semantics.
- No script/language-based garble detection.
- No `textQuality` on the bot `read_sources` tool output; `parse_attachment` only.
- No production deploys, production migrations, or production secrets.