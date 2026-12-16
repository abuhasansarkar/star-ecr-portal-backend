# Build / Base Image
FROM node:22-alpine AS base
WORKDIR /app

# Production dependencies stage
FROM base AS dependencies
COPY package*.json ./
RUN npm ci --omit=dev

# Production Runner stage
FROM base AS runner
RUN apk add --no-cache libxml2-utils
ENV NODE_ENV=production

WORKDIR /app

# Copy production dependencies, migrations, and application source
COPY --from=dependencies /app/node_modules ./node_modules
COPY package*.json ./
COPY drizzle.config.js ./
COPY drizzle ./drizzle
COPY server.js ./
COPY src ./src
COPY scripts ./scripts
COPY compliance ./compliance

# Writable, persistent storage for generated SAF-T exports (mounted as a volume in docker-compose).
# The app runs as the non-root `node` user, so it must own this directory.
ENV SAFT_STORAGE_DIR=/app/storage/saft-exports
RUN mkdir -p /app/storage/saft-exports && chown -R node:node /app/storage

# Use non-root user for security
USER node

EXPOSE 5000

# Container health = API up and database reachable (GET /api/v1/health checks PostgreSQL).
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||5000)+'/api/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
