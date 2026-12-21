# Olive Uptime
#
# Build stage: install the two runtime dependencies. They are plain JavaScript, so the
# stage runs on the build machine for every target platform.
FROM --platform=$BUILDPLATFORM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && mkdir /data
COPY src ./src
COPY public ./public
COPY config.yaml ./

# Run stage: Node.js and nothing else. No shell, no package manager, not root.
FROM gcr.io/distroless/nodejs24-debian12:nonroot@sha256:14d42e2511532589a7c7e01a753667a74fcc96266e137e8125006b87b0c32d0a
WORKDIR /app
COPY --from=build /app /app
# The check history. Mount a volume here to keep it across deploys.
COPY --from=build --chown=65532:65532 /data /data
# Node.js 24 labels its SQLite module experimental and says so at every start. The README states it once.
ENV NODE_ENV=production \
    NODE_OPTIONS=--disable-warning=ExperimentalWarning \
    DATA_DIR=/data \
    PORT=8080
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["/nodejs/bin/node", "-e", "fetch('http://127.0.0.1:' + process.env.PORT + '/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["src/server.js"]
