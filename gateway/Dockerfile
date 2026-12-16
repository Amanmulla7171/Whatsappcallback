FROM node:22-bookworm-slim

WORKDIR /app

# Install production dependencies only
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

# Copy gateway source code
COPY src/ ./src/

# Create persistent directories for Baileys auth session and failed-reply journal
RUN mkdir -p /app/data/session /app/data/journal && \
    chown -R node:node /app

USER node

EXPOSE 3000

ENV NODE_ENV=production
ENV PORT=3000
ENV HOST=0.0.0.0

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/health/live').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "--experimental-strip-types", "src/index.ts"]
