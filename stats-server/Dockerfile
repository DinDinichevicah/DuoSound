FROM node:20-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY . .
RUN node scripts/copy-three.mjs
CMD ["node", "server.js"]
