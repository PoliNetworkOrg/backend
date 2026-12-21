FROM oven/bun:1-alpine AS base
WORKDIR /app

FROM base AS build
WORKDIR /build
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY . .
RUN bun run build

FROM base AS release
COPY --from=build /build/dist ./
# Sharp loads platform-specific native modules at runtime.
COPY --from=build /build/node_modules/sharp ./node_modules/sharp
COPY --from=build /build/node_modules/@img ./node_modules/@img
COPY --from=build /build/node_modules/detect-libc ./node_modules/detect-libc
COPY --from=build /build/node_modules/semver ./node_modules/semver
# The commit this image was built from (.github/workflows/docker.yaml passes the short SHA): the release label on every
# metric and error event. Not deployment configuration.
ARG BUILD_COMMIT=unknown
ENV BUILD_COMMIT=$BUILD_COMMIT
USER bun
EXPOSE 3000
ENTRYPOINT ["bun", "run", "server.js"]
