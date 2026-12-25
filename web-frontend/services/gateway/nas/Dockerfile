FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
WORKDIR /app
COPY --chmod=0444 gateway.mjs relay.mjs ./
USER node
RUN test -r gateway.mjs && test -r relay.mjs
CMD ["node", "gateway.mjs"]
