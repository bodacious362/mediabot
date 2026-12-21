FROM node:22-trixie-slim

# ffmpeg/ffprobe: media info and screenshots.
# python3: ffsubsync, which fits downloaded subtitles to a video.
# mkvtoolnix: marks the language of subtitles inside .mkv files.
# util-linux, udev, systemd: the Backup tab's findmnt/lsblk, udevadm and systemctl.
# (systemd is only used as a client of the host's; it doesn't run in here.)
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates ffmpeg mkvtoolnix util-linux udev systemd python3 python3-venv \
 && rm -rf /var/lib/apt/lists/*

RUN python3 -m venv /opt/ffsubsync \
 && /opt/ffsubsync/bin/pip install --no-cache-dir ffsubsync==0.5.1 \
 && ln -s /opt/ffsubsync/bin/ffsubsync /usr/local/bin/ffsubsync

ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server.js ./
COPY lib ./lib
COPY public ./public

# configs/, data/ and ssh/ are bind-mounted by compose.yaml.
USER node
EXPOSE 3000
CMD ["node", "server.js"]
