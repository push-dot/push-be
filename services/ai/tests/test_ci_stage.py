"""The CI deploy gate: only develop, DEPLOY_BRANCH and STAGING_PREVIEW_REF deploy."""

import os
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
SCRIPT = ROOT / ".github" / "scripts" / "ci-stage.sh"


def decide(event: str, ref: str, deploy_branch: str = "main", preview: str = "") -> dict:
    env = {
        "PATH": os.environ["PATH"],
        "EVENT_NAME": event,
        "REF_NAME": ref,
        "DEPLOY_BRANCH": deploy_branch,
        "STAGING_PREVIEW_REF": preview,
    }
    out = subprocess.run(
        ["bash", str(SCRIPT)], env=env, check=True, capture_output=True, text=True).stdout
    return dict(line.split("=", 1) for line in out.splitlines())


def test_develop_push_is_staging_unless_develop_is_the_production_branch():
    assert decide("push", "develop") == {"stage": "staging", "deploy": "true"}
    assert decide("push", "develop", deploy_branch="develop") == {
        "stage": "production", "deploy": "true"}


def test_production_branch_push_is_production():
    assert decide("push", "main") == {"stage": "production", "deploy": "true"}


def test_preview_branch_push_deploys_staging():
    assert decide("push", "fix/resume-extract-unreadable",
                  preview="fix/resume-extract-unreadable") == {
        "stage": "staging", "deploy": "true"}


def test_preview_branch_without_the_variable_does_not_deploy():
    assert decide("push", "fix/resume-extract-unreadable") == {
        "stage": "production", "deploy": "false"}
    assert decide("push", "fix/resume-extract-unreadable", preview="other") == {
        "stage": "production", "deploy": "false"}


def test_preview_branch_is_staging_even_when_production_is_develop():
    assert decide("push", "fix/resume-extract-unreadable", deploy_branch="develop",
                  preview="fix/resume-extract-unreadable") == {
        "stage": "staging", "deploy": "true"}


def test_production_wins_when_preview_ref_equals_the_production_branch():
    assert decide("push", "main", preview="main") == {
        "stage": "production", "deploy": "true"}
    assert decide("push", "develop", deploy_branch="develop", preview="develop") == {
        "stage": "production", "deploy": "true"}


def test_preview_ref_does_not_deploy_pull_requests():
    assert decide("pull_request", "fix/resume-extract-unreadable",
                  preview="fix/resume-extract-unreadable") == {
        "stage": "production", "deploy": "false"}
