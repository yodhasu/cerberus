FROM node:24-slim

WORKDIR /opt/harness
COPY package.json ./
RUN npm install --omit=dev
COPY src ./src
COPY public ./public

RUN mkdir -p /data/harness

ENV HARNESS_HOST=0.0.0.0
ENV HARNESS_PORT=4100
ENV HARNESS_DATA_DIR=/data/harness

EXPOSE 4100

CMD ["node", "/opt/harness/src/server.ts"]
