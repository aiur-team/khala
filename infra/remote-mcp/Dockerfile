FROM node:24-slim
RUN apt-get update && apt-get install -y --no-install-recommends socat ca-certificates && rm -rf /var/lib/apt/lists/*
RUN npm install -g khala-cli@0.4.31
# The volume at /data holds the agent's keys and OAuth grants. Saved channels are tied to WORKDIR: never change it.
ENV NODE_ENV=production HOME=/data XDG_STATE_HOME=/data/state
WORKDIR /data
COPY entrypoint.sh /usr/local/bin/khala-remote-mcp
RUN chmod 0755 /usr/local/bin/khala-remote-mcp
CMD ["khala-remote-mcp"]
