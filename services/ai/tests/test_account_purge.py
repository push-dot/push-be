import os

from app.account_purge import remove_images
from app.infrastructure.images import image_dir


def test_remove_images_deletes_only_listed_keys(tmp_path):
    directory = image_dir(str(tmp_path))
    os.makedirs(directory)
    for name in ("a.png", "b.png"):
        open(os.path.join(directory, name), "wb").close()
    outside = tmp_path / "secret.txt"
    outside.write_text("x")

    remove_images(str(tmp_path), ["a.png", "missing.png", "../secret.txt"])

    assert sorted(os.listdir(directory)) == ["b.png"]
    assert outside.exists()


def test_an_image_that_could_not_be_removed_is_removed_by_a_later_pass(tmp_path, monkeypatch):
    directory = image_dir(str(tmp_path))
    os.makedirs(directory)
    for name in ("a.png", "b.png"):
        open(os.path.join(directory, name), "wb").close()
    real, refused = os.unlink, []

    def remove(path, **kwargs):
        if str(path).endswith("a.png") and len(refused) < 2:
            refused.append(path)
            raise PermissionError(path)
        real(path, **kwargs)

    monkeypatch.setattr(os, "unlink", remove)
    remove_images(str(tmp_path), ["a.png"])
    # Later passes have no key of their own for it: the account is gone.
    remove_images(str(tmp_path), [])
    assert sorted(os.listdir(directory)) == ["a.png", "b.png"]
    remove_images(str(tmp_path), [])
    assert os.listdir(directory) == ["b.png"]
    assert sorted(os.listdir(tmp_path)) == ["images"]
