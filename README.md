# mediabot

A web app that manages a media library of movies and TV shows: it matches each file to TheMovieDB, keeps an `info.yaml` in every title's folder, finds and downloads English subtitles, and copies media between the library, USB drives and other computers (the Backup tab).

## Before you start

You need:

- **Docker** with Compose v2 (`docker compose version` should print a version). On Windows, Docker Desktop.
- A **TMDB API key** (free, from themoviedb.org).
- For subtitles, an **OpenSubtitles API key** (optional; without it subtitles are not downloaded).
- For USB drives: a **Linux** host, since the automount scripts use udev and systemd. Windows reads USB drives through WSL (see below).

You don't need Node.js to run the app with Docker. The image installs ffmpeg, mkvtoolnix and ffsubsync itself.

## 1. Get the code

```sh
git clone <this repository> mediabot
cd mediabot
```

## 2. Create `.env`

`.env` holds the settings and keys. It is not in git, so create it on each server:

```sh
cat > .env <<'EOF'
TMDB_API_KEY=your-tmdb-key
OPENSUBTITLES_API_KEY=your-opensubtitles-key
BACKUP_SOURCE_BASE=/mnt/MEDIA
BACKUP_MOUNT_BASE=/mnt/usb
SERVER_LABEL=homebase
EOF
```

| Setting | What it does |
| --- | --- |
| `TMDB_API_KEY` | Needed for matching titles. |
| `OPENSUBTITLES_API_KEY` | Needed for downloading subtitles. Several keys can be given separated by commas; when one is used up, the next is used. |
| `OPENSUBTITLES_USERNAME`, `OPENSUBTITLES_PASSWORD` | Optional. Give a higher daily download limit. |
| `BACKUP_SOURCE_BASE` | The media drive: the folder holding the library. Default `/mnt/MEDIA`. |
| `BACKUP_MOUNT_BASE` | Where USB drives are mounted, one folder per drive. Default `/mnt/usb`. |
| `SERVER_LABEL` | This computer's name in the `filter:` section of each title's `info.yaml`. Letters, digits and underscores only. See [Filters](#filters). |
| `PORT` | Port the web app listens on. Default `3000`. |
| `PUID`, `PGID` | The user and group that own the media files. Default `1000`. Must be the user that ran `auto_usb/set-up.sh`. |
| `TZ` | Time zone, for example `Europe/London`. |
| `DAEMON` | Set to `off` to stop the background subtitle jobs. |
| `BACKUP_SSH_DIR` | Folder with the SSH keys for backups to other computers. Default `./ssh`. |

Don't commit `.env`.

## 3. Choose this server's compose file

The repository has one compose file per kind of server:

| File | For |
| --- | --- |
| `compose.base.yaml` | The shared settings. Not run on its own. |
| `compose.homebase.yaml` | The main server: the media drive is mounted, and it's on `homebase_network`. |
| `compose.lattepanda.yaml` | A LattePanda (Linux): no media drive mount. |
| `compose.windows.yaml` | Windows with Docker Desktop. Run with `-f`, see below. |

On Linux, make `compose.yaml` either a copy or a link to the server's file. Docker Compose only runs `compose.yaml`, and that file is not in git (so each server can keep its own):

```sh
ln -s compose.homebase.yaml compose.yaml      # or: cp compose.homebase.yaml compose.yaml
```

Each server file extends `compose.base.yaml`, so changes to the shared settings go there.

## 4. Start it

On Linux:

```sh
docker compose up -d --build
docker compose logs -f        # watch the log; Ctrl+C stops watching, not the app
```

On Windows, use the Windows file directly (the `-f` flag is required):

```sh
docker compose -f compose.windows.yaml up -d --build
```

Open `http://localhost:3000` (or the `PORT` you set). Stop with `docker compose down`.

## 5. Set up the library

In the web app, open the review page and set the folders for the four libraries: movies (adults), movies (kids), TV (adults), and TV (kids). These are saved in `data/review-config.json`. Then match each title to TheMovieDB from the app.

Each title gets an `info.yaml` in its folder, which the app keeps up to date.

## USB drives (Linux only)

The USB scripts run on the host, not in the container. Install them once, with sudo:

```sh
sudo ./auto_usb/set-up.sh
```

This installs the udev rules and systemd units that mount a USB drive under `/mnt/usb/<label>` when it's plugged in. Check it with:

```sh
journalctl -t usb-mount -f
```

The user who runs the script is the one allowed to mount USB drives. Set `PUID` and `PGID` in `.env` to that user, so the copied files are owned by them.

**Windows:** USB drives are shared into the container by hand. Edit the drive line in `compose.windows.yaml`, for example `- /mnt/host/d:/mnt/usb/JK_MEDIA` (the drive letter in lower case, as WSL shows it). Plug the drive in *before* Docker Desktop starts. If it's missing later, quit Docker Desktop, run `wsl --shutdown`, and start it again.

## Backups to other computers (SSH)

The Backup tab can copy to and from other computers over SSH. The keys are in `ssh/` (or `BACKUP_SSH_DIR`), which is mounted into the container:

1. Make a key without a passphrase, or use the **Create SSH key** button in the Backup tab.
2. Add the other computer to `ssh/known_hosts`, after checking its fingerprint:
   ```sh
   ssh-keyscan HOST >> ssh/known_hosts
   ```
3. Optionally, write `ssh/config` so the host has a short name.

If a key has a passphrase, set `SUPERCOPY_SSH_PASSPHRASE` in `.env`. For password logins, use `SUPERCOPY_SSH_PASSWORD`.

## Filters

A title can be kept off a server. In the web app, open a title's popup and click **Filters**, then add the server's label. This writes into the title's `info.yaml`:

```yaml
filter:
  lattepanda: false
```

A server with `false` under its `SERVER_LABEL` doesn't copy that title into its media drive. This applies to copies from USB drives and from other computers. Copies onto USB drives are not filtered.

If the server already has a held title, the next backup run on it removes that title from its media drive. This happens for a run that isn't a dry run, and only when the listings were complete. The filter can be in the source's `info.yaml` or in the copy's own. Use a preview first if you're not sure what will go.

## Running without Docker (development)

You need Node.js 22, ffmpeg, and ffsubsync (`pip install ffsubsync==0.5.1`), since they are not installed for you.

```sh
npm ci
npm run dev      # restarts the server when the code changes
npm test         # runs the tests
```

`npm start` runs it without the restart. Put the settings from `.env` in the environment, or in `.env` itself: `npm start` reads that file.

## Troubleshooting

- **The app doesn't start:** `docker compose logs` shows the error. A `SERVER_LABEL` with a dash or a space is refused at startup.
- **"Cannot read the source" / a drive is missing:** check the drive is mounted (`findmnt /mnt/usb/<label>`), and that `BACKUP_MOUNT_BASE` matches where it is mounted.
- **Copies are owned by the wrong user:** set `PUID` and `PGID` in `.env`, then recreate the container.
- **Titles are missing subtitles:** check `OPENSUBTITLES_API_KEY` is set, and that `DAEMON` is not `off`.
- **`docker compose` says no `compose.yaml`:** create it as in step 3.
