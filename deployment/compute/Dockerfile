FROM node:24-alpine
LABEL org.agentnet.compute="builtin-v1"
WORKDIR /app
COPY lib/protocol.mjs ./lib/protocol.mjs
COPY agents/skills.mjs ./agents/skills.mjs
COPY deployment/compute/contract.mjs deployment/compute/entrypoint.mjs ./deployment/compute/
USER 65532:65532
ENTRYPOINT ["/usr/local/bin/node", "--max-old-space-size=64", "/app/deployment/compute/entrypoint.mjs"]
