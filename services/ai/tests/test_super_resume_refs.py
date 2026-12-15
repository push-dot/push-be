from __future__ import annotations

import hashlib
from pathlib import Path

_ROOT = Path(__file__).resolve().parents[1] / "src" / "app" / "resources" / "super-resume"
_SHA = "225e303689f3986b01dff16323c31d37c867400a"
_PUSH_EDITS = frozenset({
    "orchestrator.md",
    "skills/approach-selector.md",
    "skills/blueprint-generator.md",
    "skills/github-explorer.md",
    "skills/input-collector.md",
    "skills/job-analyzer.md",
    "skills/pdf-publisher.md",
    "skills/result-presenter.md",
    "skills/resume-designer.md",
    "skills/resume-parser.md",
    "skills/score-booster.md",
})
_UPSTREAM_BLUEPRINT = "855855a634ab5d5456d79f10d3693415bd49fb6730717aa3de47db5d9e4bb8ab"
_MATCH = {
    "references/checklist-formulas.md": "228c6e468bdeb3c276ae076601ce96582c1eb12a524a2d1b018b8199dddcb83e",
    "references/competency-signals.md": "ba27e144d0759a0a78ef1e7922d07145d6a25da9e0b4b41caeb0f4e77ed045c5",
    "references/core.md": "00f3983516e9fdb25f95bd3d9cc46c8a5964e52d3e088a87dfe0d89188e03450",
    "references/experience-blueprints.md": "8a0774f4fa3be7eaecf7a0626af6c1a72c6bdf0491efa499e8ad49b45f327451",
    "references/portfolio.md": "d21970e232d076d79fea9ede73c01ad01c514564df7e8f3373ef05bb37f60430",
    "references/projects.md": "18b1fa21e28e4bf4bb85c56220f82ba3d6d606ace8263aef3d179180eadf1dc1",
    "references/writing-voice.md": "772e8eca9b24f5aad9ec7e982d3c8ef572453382ecd4c50cc16dd7dcd2d944af",
    "skills/bottleneck-validator.md": "c6dade1dd2064bc4045650da72ba0d06258e204cf88228e1efeccc013fc72a23",
    "skills/content-craft.md": "c9ae1c005ff20475c9805e5739444e54f6129ef8e77a29ee30356d813ba2e690",
    "skills/content-strategy.md": "2858e710f5c6bc34e3ea90d04ee5d1e1765dda64f298f0d123eedca2ccb9362d",
    "skills/quality-review.md": "50fd25b1eabf3257b80ef3b1b806fb8cdc0fef66166b88562af0252a9d9b8c77",
}


def _digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def test_vendored_files_match_upstream_except_push_edits():
    assert (_ROOT / "UPSTREAM").read_text().strip() == _SHA
    present = {path.relative_to(_ROOT).as_posix() for path in _ROOT.rglob("*.md")}
    assert present == set(_MATCH) | _PUSH_EDITS
    for rel, digest in _MATCH.items():
        assert _digest(_ROOT / rel) == digest, rel
    blueprint = _ROOT / "skills/blueprint-generator.md"
    assert _digest(blueprint) != _UPSTREAM_BLUEPRINT
    text = blueprint.read_text()
    assert "채팅 응답 본문에 마크다운 그대로 출력한다" in text
    assert "# file:" in text
    assert "_workspace/06_experience_blueprints/" not in text


def test_writing_voice_has_verb_led_rule():
    text = (_ROOT / "references/writing-voice.md").read_text()
    assert "이력서·포트폴리오 문장은 행동 동사로 시작한다." in text
