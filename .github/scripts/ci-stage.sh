#!/usr/bin/env bash
# Decide the CI deploy target for one ref. Prints stage= and deploy= lines.
#
# Production: a push to DEPLOY_BRANCH (default main) always deploys production.
# Staging: a push to develop (unless develop is DEPLOY_BRANCH) or to
# STAGING_PREVIEW_REF. When STAGING_PREVIEW_REF equals DEPLOY_BRANCH, the
# production rule wins and the preview branch is not treated as staging.
set -eu

: "${EVENT_NAME:=}"
: "${REF_NAME:=}"
: "${DEPLOY_BRANCH:=main}"
: "${STAGING_PREVIEW_REF:=}"

stage=production
deploy=false
if [ "$EVENT_NAME" = "push" ] && [ "$REF_NAME" != "$DEPLOY_BRANCH" ] \
  && { [ "$REF_NAME" = "develop" ] \
    || { [ -n "$STAGING_PREVIEW_REF" ] && [ "$REF_NAME" = "$STAGING_PREVIEW_REF" ]; }; }; then
  stage=staging
fi
if [ "$EVENT_NAME" = "push" ] \
  && { [ "$REF_NAME" = "$DEPLOY_BRANCH" ] || [ "$stage" = "staging" ]; }; then
  deploy=true
fi
printf 'stage=%s\ndeploy=%s\n' "$stage" "$deploy"