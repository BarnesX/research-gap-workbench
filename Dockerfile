FROM node:22-slim

ENV NODE_ENV=production \
    PORT=8080 \
    DATA_DIR=/tmp/rgw-data

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY app ./app

RUN useradd --create-home --uid 10001 appuser \
    && chown -R appuser:appuser /app

USER appuser

EXPOSE 8080

CMD ["node", "app/server.js"]
