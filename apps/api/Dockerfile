# Same image runs the cloud API and the Branch Node (DEPLOYMENT_MODE=cloud|node),
# and serves the web app, so a branch server needs nothing else on the LAN.
# Build from the repository root:  docker build -f apps/api/Dockerfile -t lims-api .

FROM node:22-alpine AS build
WORKDIR /repo
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
# Listed so the lockfile matches; the Device Agent is not part of this image.
COPY apps/agent/package.json apps/agent/
RUN npm ci --workspace apps/api --workspace apps/web
COPY apps/api apps/api
COPY apps/web apps/web
RUN npm run build -w apps/api && npm run build -w apps/web \
 && npm prune --omit=dev --workspace apps/api

FROM node:22-alpine
ENV NODE_ENV=production
# PDF reports are rendered by headless Chromium (spec RPT-001); Noto fonts cover Latin and Urdu.
RUN apk add --no-cache chromium font-noto font-noto-arabic
ENV CHROMIUM_PATH=/usr/bin/chromium-browser
WORKDIR /app
RUN addgroup -S lims && adduser -S lims -G lims && mkdir /data && chown lims:lims /data
COPY --from=build /repo/node_modules ./node_modules
COPY --from=build /repo/apps/api/dist ./apps/api/dist
COPY --from=build /repo/apps/api/migrations ./apps/api/migrations
COPY --from=build /repo/apps/api/package.json ./apps/api/
# Static export of the web app; the API serves it (src/bootstrap.ts).
COPY --from=build /repo/apps/web/out ./apps/web/out
USER lims
WORKDIR /app/apps/api
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s --retries=4 CMD wget -qO- http://127.0.0.1:3000/api/v1/health || exit 1
CMD ["node", "dist/main.js"]
