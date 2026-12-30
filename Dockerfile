FROM node:22-alpine

WORKDIR /app

COPY package.json server.js config.yml ./
COPY public ./public

RUN mkdir -p /app/data && chown node:node /app/data
USER node

EXPOSE 4321 4322

CMD ["node", "server.js"]
