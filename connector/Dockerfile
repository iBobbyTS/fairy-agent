FROM node:24-bookworm-slim
WORKDIR /srv/connector
RUN mkdir -p /data && chown node:node /data
COPY --chown=node:node package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --chown=node:node src/ ./src/
USER node
ENV CONNECTOR_HOST=0.0.0.0 CONNECTOR_PORT=8789 CONNECTOR_DB_PATH=/data/connector.sqlite
EXPOSE 8789
CMD ["node", "src/server.mjs"]
