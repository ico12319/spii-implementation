FROM node:20-alpine

WORKDIR /app

COPY package*.json ./
RUN npm ci --only=production

COPY index.js .

ENV PORT=3000
ENV CROSS_TENANT_DELAY_SECONDS=120

EXPOSE 3000

CMD ["node", "index.js"]
