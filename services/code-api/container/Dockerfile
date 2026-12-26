# The Code session sandbox: OpenCode plus the tools a coding agent reaches for.
# CodeSession starts it per session (src/sandbox.ts) and runs every command as `agent`, not root.

# opencode-ai installs one ~216 MB native binary per x64 variant (plain and AVX2-less baseline) and
# its postinstall links the one this CPU runs to bin/opencode.exe. Only that file goes to the image.
FROM node:24-trixie-slim AS opencode
# Pinned: src/agent.ts reads the JSON events of this version (`opencode run --format json`).
RUN npm install --global opencode-ai@1.19.6 \
 && /usr/local/lib/node_modules/opencode-ai/bin/opencode.exe --version

# node runs the agent.ts helper scripts and push-action; npm and yarn stay for the agent.
FROM node:24-trixie-slim
COPY --from=opencode /usr/local/lib/node_modules/opencode-ai/bin/opencode.exe /usr/local/bin/opencode
# git clones over https (ca-certificates) with a token from an env credential helper, so no ssh client.
# bash runs agent.ts's scripts; ripgrep is OpenCode's search tool; the rest is for the agent's own commands.
RUN apt-get update \
 && apt-get install -y --no-install-recommends bash ca-certificates curl git jq less procps python3 python3-pip python3-venv ripgrep unzip \
 && apt-get clean \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/* /var/log/apt /var/log/dpkg.log \
 && opencode --version \
 && useradd --create-home --uid 1001 --shell /bin/bash agent \
 && mkdir -p /workspace \
 && chown agent:agent /workspace

# The last gate before a file tool writes (guard.ts). Root owns it, so the agent cannot change it.
# sensitive-numbers.ts and sensitive-fold.ts are copies of packages/contracts/src: test/model-gate.test.ts fails when they differ.
COPY guard.ts guard-plugin.ts sensitive-numbers.ts sensitive-fold.ts /usr/local/share/push/

WORKDIR /workspace
USER agent
CMD ["sleep", "infinity"]
