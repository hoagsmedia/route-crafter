FROM node:24.22.1-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY server.mjs ./
COPY lib ./lib
COPY public ./public
RUN mkdir /data /run/route-crafter && chown node:node /data /run/route-crafter && chmod 700 /run/route-crafter
USER node
ENV HOST=0.0.0.0 PORT=3000 DATA_DIR=/data
EXPOSE 3000
CMD ["node", "server.mjs"]
