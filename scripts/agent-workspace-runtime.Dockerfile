FROM node:24-bookworm-slim
RUN npm install --global @openai/codex@0.179.0-alpha.5.1
USER node
WORKDIR /tmp
