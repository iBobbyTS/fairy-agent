ARG DSH_BASE_IMAGE
FROM ${DSH_BASE_IMAGE}
USER root
WORKDIR /app
COPY src /app/src
COPY runtime /app/runtime
# The client of the execution broker, which Chat and Ambient share. Ambient reaches the broker as Chat does. The
# two files come from the Chat checkout through the named build context "chat-executor" (see the README), so the
# image holds the same client as Chat. The links under executor/ serve local development and tests; a build
# context cannot contain a link that points outside it.
COPY --from=chat-executor client.mjs /app/executor/client.mjs
COPY --from=chat-executor broker-target.mjs /app/executor/broker-target.mjs
RUN ln -s /opt/fairy/dsh/node_modules /app/node_modules \
    && mkdir -p /data /workspace && chown node:node /data /workspace
USER node
WORKDIR /workspace
ENV DSH_HOME=/data AMBIENT_HOST=0.0.0.0 DSH_PERMISSION_MODE=read-only
EXPOSE 8784
ENTRYPOINT ["/bin/sh", "/app/runtime/start.sh"]
