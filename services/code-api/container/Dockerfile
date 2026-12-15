# The Code session sandbox: OpenCode plus the tools a coding agent reaches for.
# CodeSession starts it per session (src/sandbox.ts) and runs every command as `agent`, not root.
FROM node:24-trixie-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends bash ca-certificates curl git jq less openssh-client procps python3 python3-pip python3-venv ripgrep unzip \
 && rm -rf /var/lib/apt/lists/*

# Pinned: src/agent.ts reads the JSON events of this version (`opencode run --format json`).
RUN npm install --global opencode-ai@1.19.6 \
 && npm cache clean --force \
 && opencode --version

RUN useradd --create-home --uid 1001 --shell /bin/bash agent \
 && mkdir -p /workspace \
 && chown agent:agent /workspace

WORKDIR /workspace
USER agent
CMD ["sleep", "infinity"]
