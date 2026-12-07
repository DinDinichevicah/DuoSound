FROM node:20-alpine
WORKDIR /app

COPY stats-server/package*.json ./
RUN npm install --omit=dev

COPY stats-server/ ./
RUN mkdir -p public
COPY index.html youtube.html forest3d.html app.html music-core.js manifest.webmanifest sw.js ./public/
COPY icons/ ./public/icons/
RUN node scripts/copy-three.mjs

ENV NODE_ENV=production
EXPOSE 10000
CMD ["node", "server.js"]
