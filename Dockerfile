# Build / Base Image
FROM node:22-alpine AS base
WORKDIR /app

# Production dependencies stage
FROM base AS dependencies
COPY package*.json ./
RUN npm ci --omit=dev

# Production Runner stage
FROM base AS runner
ENV NODE_ENV=production

WORKDIR /app

# Copy production dependencies, migrations, and application source
COPY --from=dependencies /app/node_modules ./node_modules
COPY package*.json ./
COPY drizzle.config.js ./
COPY drizzle ./drizzle
COPY server.js ./
COPY src ./src

# Use non-root user for security
USER node

EXPOSE 5000

CMD ["node", "server.js"]
