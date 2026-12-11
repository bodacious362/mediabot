FROM node:22-trixie-slim

# ffmpeg/ffprobe: media info and screenshots.
# util-linux, udev, systemd: the Backup tab's findmnt/lsblk, udevadm and systemctl.
# (systemd is only used as a client of the host's; it doesn't run in here.)
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates ffmpeg util-linux udev systemd \
 && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server.js ./
COPY lib ./lib
COPY public ./public

# configs/ and data/ are bind-mounted by compose.yaml.
USER node
EXPOSE 3000
CMD ["node", "server.js"]
