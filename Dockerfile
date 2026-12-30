FROM node:24-alpine

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev

COPY src ./src
COPY policies ./policies
COPY web ./web
COPY eval ./eval
COPY tsconfig.json ./

ENV NODE_ENV=production
ENV PORT=8787
ENV HOST=0.0.0.0
ENV DATA_DIR=/data

EXPOSE 8787
VOLUME ["/data"]

CMD ["node", "src/server.ts"]

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD wget -qO- http://127.0.0.1:8787/health > /dev/null || exit 1
