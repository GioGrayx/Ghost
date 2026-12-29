# YouTube Automation

An operator console that turns a drop folder into a scheduled, auto-published
YouTube channel. Drop a video in `inbox/`, the console writes the title,
description, tags and hashtags, assigns the next free slot from your publishing
calendar, and uploads it to YouTube when that slot arrives.

It is a standalone Node service (no dependencies, no build step) that runs
beside the rest of the monorepo. It does not touch Ghost's code or database.

## How it works

1. **Detect** — every minute, and on demand via *Scan inbox*, video files in
   `inbox/` become queue entries. Supported: `.mp4`, `.mov`, `.m4v`, `.webm`,
   `.mkv`, `.avi`.
2. **Describe** — the title comes from the filename, the tags and hashtags from
   the title, and the description from a small template. An optional sidecar
   file overrides any of it.
3. **Schedule** — each new video takes the next free slot of the publishing
   calendar (default: Monday, Wednesday, Friday at 18:00). A batch of ten
   videos spreads across the next ten slots instead of stacking up.
4. **Publish** — the scheduler checks every 15 seconds. When a slot arrives the
   video is uploaded through the YouTube Data API v3 resumable upload and
   published. Failures retry automatically up to three times with a backoff.
5. **Report** — every step lands in the activity log, with the video id of each
   published upload.

## Sidecar files

`inbox/my-video.mp4.json` overrides the generated metadata:

```json
{
  "title": "Release notes for 6.0",
  "description": "Everything that changed in this release.",
  "tags": ["ghost", "release", "cms"],
  "chapters": [
    {"time": "00:00", "label": "Intro"},
    {"time": "02:14", "label": "What changed"}
  ],
  "privacy": "public",
  "publishAt": "2026-01-07T18:00:00.000Z",
  "thumbnail": "my-video.png"
}
```

Every field is optional. `publishAt` pins the exact publishing time instead of
taking the next free slot. `thumbnail` names an image next to the video; custom
thumbnails need a verified channel, and a rejection is logged without failing
the upload.

## Configuration

| Variable | Purpose |
| --- | --- |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | OAuth client for the YouTube Data API. Without both, uploads are simulated. |
| `PUBLIC_BASE_URL` | Public address of this console, used to build the OAuth redirect (`<url>/auth/youtube/callback`). Derived from the request when unset. |
| `TOKEN_ENCRYPTION_KEY` | 64 hex characters used to encrypt stored OAuth tokens. Generated into `data/encryption.key` when unset. |
| `YOUTUBE_DRY_RUN` | Set to `1` to simulate uploads even with credentials configured. |
| `DATA_DIR`, `INBOX_DIR`, `PORT`, `HOST`, `TZ` | Paths, bind address and the timezone the publishing calendar is evaluated in. |

### Connecting a YouTube channel

1. In the [Google Cloud console](https://console.cloud.google.com/), create (or
   pick) a project and enable **YouTube Data API v3**.
2. Configure the OAuth consent screen. While the app is in *Testing*, add your
   Google account as a test user — otherwise Google refuses the grant.
3. Create an **OAuth client ID** of type *Web application* and add the redirect
   URI `<PUBLIC_BASE_URL>/auth/youtube/callback` (for the sandbox:
   `https://<preview host>/auth/youtube/callback`). Google requires an exact
   match, and the sandbox host changes between environments.
4. Put the client id and secret into the app's secrets, restart, then press
   **Connect channel** and approve the scopes.

Requested scopes: `youtube.upload` and `youtube.readonly`.

## Publishing model

The console is the scheduler: a video whose slot has arrived is uploaded as
**public** straight away. A manual *Upload now* uses the visibility chosen in
the video's details (public, unlisted or private). Clearing the publish date
keeps a video in the queue without a slot.

## Running it

```sh
docker compose -f docker-compose.base44.yml up -d
# console on http://localhost:3000
```

The service bind-mounts this directory and runs `node --watch`, so source edits
restart the server immediately. Without Compose:

```sh
node src/server.js            # needs Node 22+
node --test test/             # unit tests for the metadata and scheduling logic
```

## API

`GET /api/state` · `POST /api/scan` · `POST /api/settings` ·
`PATCH /api/jobs/:id` · `DELETE /api/jobs/:id` ·
`POST /api/jobs/:id/{schedule,unschedule,upload,retry}` ·
`POST /api/channel/disconnect` · `GET /auth/youtube` ·
`GET /auth/youtube/callback`

State lives in `data/state.json` (mode 0600) with tokens encrypted; the
directory is gitignored.

## Notes and limits

- There is no login on the console: it is an operator tool. Put it behind your
  own access control before exposing it to the internet.
- One channel per instance, one upload at a time (well under the API quota of
  10,000 units per day for uploads).
- Google expires refresh tokens after seven days for OAuth clients still in
  *Testing* mode; publish the consent screen for a durable connection.
- Quota, copyright or verification rejections surface in the activity log and
  in the row's error message; nothing is silently dropped.
