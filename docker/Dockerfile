# Headless E2E for the Bug Collector Obsidian plugin.
#
# Runs the real Obsidian AppImage under Xvfb inside the container, so the E2E
# never opens a window on the host desktop or touches the host's Obsidian. ALL
# setup happens at build time: Electron/Chromium runtime libs, dependency
# install, AppImage extraction, and the plugin/runner build. `docker run` then
# just executes the pre-built E2E.
#
# Build CONTEXT must mirror the monorepo layout (the plugin uses
# `file:../../common/standard-*` deps); docker/build-and-run.sh stages that
# context.
FROM node:24-bookworm-slim

# --- System deps: Xvfb (virtual display) + the Electron/Chromium runtime ---
RUN apt-get update && apt-get install -y --no-install-recommends \
      xvfb \
      fonts-dejavu-core \
      ca-certificates \
      libnss3 libnspr4 \
      libatk1.0-0 libatk-bridge2.0-0 libatspi2.0-0 \
      libcups2 libdbus-1-3 libdrm2 libgbm1 \
      libgtk-3-0 libpango-1.0-0 libpangocairo-1.0-0 libcairo2 \
      libasound2 \
      libx11-6 libx11-xcb1 libxcb1 libxcomposite1 libxcursor1 libxdamage1 \
      libxext6 libxfixes3 libxi6 libxrandr2 libxrender1 libxtst6 \
      libxkbcommon0 libxshmfence1 \
    && rm -rf /var/lib/apt/lists/*

# pnpm 11 to match the host (pnpm-workspace.yaml uses `allowBuilds:`, a
# pnpm 10/11 feature that older pnpm misreads).
RUN npm install -g pnpm@11

WORKDIR /workspace

# Sibling file: deps first (change rarely -> better layer caching). The layout
# under /workspace mirrors the monorepo:
# /workspace/{obsidian/obsidian-bug-collector,common/standard-*}.
COPY common/standard-ts-lib/ ./common/standard-ts-lib/
COPY common/standard-obsidian-lib/ ./common/standard-obsidian-lib/

WORKDIR /workspace/obsidian/obsidian-bug-collector

# Install deps from the manifests first (cached until deps change).
COPY obsidian/obsidian-bug-collector/package.json obsidian/obsidian-bug-collector/pnpm-lock.yaml obsidian/obsidian-bug-collector/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile || pnpm install

# The rest of the plugin repo (includes the fetched Obsidian AppImage).
COPY obsidian/obsidian-bug-collector/ ./

# Extract the AppImage at BUILD time. `--appimage-extract` self-extracts
# without FUSE, so no SYS_ADMIN/--device is needed at run time. Drop the
# ~120MB AppImage afterwards to keep the image smaller.
RUN chmod +x Obsidian-1.12.7.AppImage \
    && ./Obsidian-1.12.7.AppImage --appimage-extract >/dev/null \
    && test -x squashfs-root/obsidian \
    && rm -f Obsidian-1.12.7.AppImage

# Pre-build the plugin (main.js + dist/) and the E2E runner bundle.
RUN npm run build && npm run build:e2e

ENV DISPLAY=:99
COPY obsidian/obsidian-bug-collector/docker/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["node", "tests/e2e_runner.js"]
