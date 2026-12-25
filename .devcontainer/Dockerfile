# An exact version, so that Renovate can update it. See .github/renovate.json5.
FROM mcr.microsoft.com/devcontainers/typescript-node:4.0.10-24-bookworm

# A Docker engine of its own, for the tests in test/containers, and GitHub CLI.
# weka doesn't support dev container features, so they are installed here.
RUN install -m 0755 -d /etc/apt/keyrings \
  && curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian bookworm stable" \
    > /etc/apt/sources.list.d/docker.list \
  && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/github-cli.gpg \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/github-cli.gpg] https://cli.github.com/packages stable main" \
    > /etc/apt/sources.list.d/github-cli.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends \
    containerd.io docker-buildx-plugin docker-ce docker-ce-cli docker-compose-plugin gh iptables \
  && rm -rf /var/lib/apt/lists/* \
  && usermod -aG docker node

# For `weka claude`.
RUN npm install -g @anthropic-ai/claude-code && npm cache clean --force

COPY start-docker.sh /usr/local/bin/start-docker
COPY weka.sh /usr/local/bin/weka
RUN chmod +x /usr/local/bin/start-docker /usr/local/bin/weka
