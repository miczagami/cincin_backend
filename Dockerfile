# CinCin API — production image (used by Sevalla; runs anywhere Docker does)
# Keep the Node major version in step with package.json engines.node (which CI reads)
FROM node:22-bookworm-slim

# Prisma's query engine needs OpenSSL
RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
COPY prisma ./prisma
RUN npm ci --omit=dev && npx prisma generate && npm cache clean --force

COPY src ./src
# Support scripts, run from the platform's web terminal (documentation/SUPPORT-ACCOUNT-RESTORE.md)
COPY scripts ./scripts

USER node
# The platform sets PORT; 8080 is only the fallback for a plain `docker run`
ENV PORT=8080
EXPOSE 8080
# Preload error monitoring (src/instrument.js): the Sentry SDK must start before the app loads
CMD ["node", "--import", "./src/instrument.js", "src/server.js"]
