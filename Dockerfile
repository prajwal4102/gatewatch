# Gate Watch has no npm dependencies, so the image is just Node plus the source.
FROM node:22-alpine
ENV NODE_ENV=production HOST=0.0.0.0 PORT=5178 CACHE_DIR=/data
WORKDIR /app
COPY package.json server.js push.js feedback.js engine.js ntes.js ntespasses.js osm.js railradar.js ./
COPY public ./public
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 5178
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:5178/health || exit 1
CMD ["node", "server.js"]
