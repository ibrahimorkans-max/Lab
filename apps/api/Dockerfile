# Same image runs the cloud API and the Branch Node (DEPLOYMENT_MODE=cloud|node).
# Build from the repository root:  docker build -f apps/api/Dockerfile -t lims-api .

FROM node:22-alpine AS build
WORKDIR /repo
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
RUN npm ci --workspace apps/api
COPY apps/api apps/api
RUN npm run build -w apps/api && npm prune --omit=dev --workspace apps/api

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
USER lims
WORKDIR /app/apps/api
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s --retries=4 CMD wget -qO- http://127.0.0.1:3000/api/v1/health || exit 1
CMD ["node", "dist/main.js"]
