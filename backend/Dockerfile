FROM node:22-alpine AS builder
WORKDIR /app/backend

COPY backend/package*.json ./
RUN npm ci

COPY backend/tsconfig.json ./
COPY backend/src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine AS runner
WORKDIR /app/backend
ENV NODE_ENV=production

COPY --from=builder /app/backend/package*.json ./
COPY --from=builder /app/backend/node_modules ./node_modules
COPY --from=builder /app/backend/dist ./dist
COPY backend/credential_update.js ./
COPY shared /app/shared
COPY ["emp list", "/app/emp list"]

RUN mkdir -p /app/backend/uploads/campaigns

EXPOSE 2006
CMD ["node", "dist/server.js"]

