# Senka box: a vendor CLI with ALL its own tools, and nothing of the host
# except a clean clone mounted at /work.
FROM node:24-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
RUN npm install -g @anthropic-ai/claude-code@2.1.280 && npm cache clean --force
# Codex: the same binary is the Codex box's HEAD (the model loop, holding the
# ChatGPT login) and its HANDS (`codex exec-server`, where every command and
# patch runs, holding no login). Pinned: exec-server is experimental, and a new
# version is a different contract.
RUN npm install -g @openai/codex@0.153.4 && npm cache clean --force
# Kimi and DeepSeek in their own CLIs, the versions Senka drives on the host
# (kimi-live.ts, dsh-live.ts): Kimi Code 2.3.1, DeepSeek Harness 0.2.1-rc.2.
RUN npm install -g @moonshot-ai/kimi-code@2.3.1 @deepseek-ai/dsh@0.2.1-rc.2 && npm cache clean --force
# Not root: a tool call cannot change the image or other mounts' ownership.
RUN useradd -m worker
USER worker
WORKDIR /work
