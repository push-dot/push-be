"""A thing left out of a file, or left behind of a deleted one, is logged, with error types only."""
from app import account_purge
from app.harness.personal.resume import phase_model
from app.infrastructure import doc_render


def _fail(*_args, **_kwargs):
    raise PermissionError("secret words")


async def _fail_later(*_args, **_kwargs):
    _fail()


def test_an_image_that_could_not_be_removed_is_logged(tmp_path, monkeypatch, caplog):
    monkeypatch.setattr(account_purge.os, "unlink", _fail)
    account_purge.remove_images(str(tmp_path), ["a.png", "b.png"])
    assert "2 images of deleted accounts not removed: PermissionError" in caplog.text
    assert "secret words" not in caplog.text and "a.png" not in caplog.text


def test_an_image_that_is_already_gone_is_not_logged(tmp_path, caplog):
    account_purge.remove_images(str(tmp_path), ["a.png"])
    assert caplog.text == ""


def test_a_photo_left_off_an_export_is_logged(monkeypatch, caplog):
    monkeypatch.setattr(doc_render, "_stamp_photo", _fail)
    assert doc_render.render_pdf(["# a"], "", b"photo").startswith(b"%PDF")
    assert "photo left off a PDF: PermissionError" in caplog.text
    assert "secret words" not in caplog.text


async def test_an_attached_file_left_out_of_a_resume_is_logged(monkeypatch, caplog):
    monkeypatch.setattr(phase_model, "read_source_text", _fail_later)
    assert await phase_model._attached_source_text(None, {"inputs": {"attachments": [{}]}}) == ""
    assert "attached file left out of the resume: PermissionError" in caplog.text
    assert "secret words" not in caplog.text
