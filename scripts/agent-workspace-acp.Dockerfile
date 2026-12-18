FROM node:24-bookworm-slim
WORKDIR /opt/tunnel-workspace
RUN npm install --global --allow-scripts=@opencode/cli @opencode/cli@2.3.2 && npm install @modelcontextprotocol/sdk@1.32.2 zod@4.6.7
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/* \
    && curl -fsSL https://antigravity.google/cli/install.sh -o /tmp/agy-install.sh \
    && bash /tmp/agy-install.sh --dir /usr/local/bin \
    && rm /tmp/agy-install.sh
COPY agent-workspace-mcp.mjs ./agent-workspace-mcp.mjs
COPY agent-workspace-fixture-model.mjs ./agent-workspace-fixture-model.mjs
USER node
WORKDIR /tmp
