# Build stage
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json* ./
COPY shared/package.json shared/
COPY server/package.json server/
COPY client/package.json client/
RUN npm ci
COPY prisma ./prisma
COPY prisma.config.ts ./
RUN npx prisma generate
COPY shared ./shared
COPY server ./server
COPY client ./client
RUN npm run build -w server && npm run build -w client

# Runtime stage
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json* ./
COPY shared/package.json shared/
COPY server/package.json server/
COPY client/package.json client/
RUN npm ci --omit=dev
COPY prisma ./prisma
COPY prisma.config.ts ./
RUN npx prisma generate
COPY shared ./shared
COPY --from=build /app/server/dist ./server/dist
COPY --from=build /app/client/dist ./client/dist
# Everything above stays root-owned and read-only to the app. Attachments and
# receipts live in Postgres, so the server needs no writable paths of its own.
USER node
EXPOSE 3001
# /healthz checks the database too. The start period covers migrations.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3001)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
# exec hands PID 1 to Node, so docker stop's SIGTERM reaches the server and it
# can finish in-flight work instead of being killed (server/src/lib/shutdown.ts).
CMD ["sh", "-c", "npx prisma migrate deploy && exec node server/dist/index.js"]
