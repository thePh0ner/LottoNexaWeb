# Server + website in one container. No npm install needed (the server has no dependencies).
FROM node:22-slim
WORKDIR /app
COPY server ./server
COPY src/engine ./src/engine
COPY src/data/ny.js ./src/data/ny.js
ENV PORT=8787 DATA_FILE=/data/db.json
EXPOSE 8787
CMD ["node", "server/server.js"]
