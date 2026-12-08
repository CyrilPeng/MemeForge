FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim
ARG MEME_FORGE_VERSION
ENV NODE_ENV=production \
    MEME_FORGE_MODE=container \
    MEME_FORGE_VERSION=${MEME_FORGE_VERSION} \
    PORT=8787 \
    DATA_DIR=/data

RUN apt-get update \
    && apt-get install -y --no-install-recommends fontconfig fonts-noto-cjk \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -o node -g node /data

WORKDIR /app
COPY --from=build --chown=node:node /app/package.json ./
COPY --from=build --chown=node:node /app/package-lock.json /app/LICENSE /app/THIRD_PARTY_NOTICES.md ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/server ./server
COPY --from=build --chown=node:node /app/shared ./shared
RUN node --version > node-version.txt \
    && dpkg-query -W -f='${binary:Package} ${Version} ${source:Package} ${source:Version}\n' > debian-packages.txt

USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "server/healthcheck.mjs"]
CMD ["node", "server/index.mjs"]
