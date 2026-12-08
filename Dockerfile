FROM oven/bun:1.4.4-alpine

# Pull in Alpine security fixes the base image predates; the Trivy scan
# fails on fixable HIGH/CRITICAL OS packages.
RUN apk upgrade --no-cache

WORKDIR /app

# --ignore-scripts skips the "prepare" script (husky), a dev-only git hook setup.
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts

COPY tsconfig.json index.html styles.css openapi.yaml ./
COPY src ./src

USER bun
EXPOSE 3000
CMD ["bun", "src/app.ts"]
