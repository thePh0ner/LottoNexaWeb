# Flat layout: every file sits at the top level of the repo; this file arranges them where the server expects them.
FROM node:22-slim
WORKDIR /app
COPY server.js catalog.json index.html pickEngine.js ny.js ./
RUN mkdir -p server/site src/engine src/data \
 && mv server.js catalog.json server/ \
 && mv index.html server/site/index.html \
 && mv pickEngine.js src/engine/ \
 && mv ny.js src/data/
ENV PORT=8787 DATA_FILE=/data/db.json
EXPOSE 8787
CMD ["node", "server/server.js"]
