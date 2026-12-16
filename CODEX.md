# Working context

## Site and deployment

- Project: `sejbosejbo.fyi`, Node/Express application, current source version `1.45.0`.
- Production Docker host: `192.168.69.29` (user `ldocker`).
- pfSense/HAProxy terminates HTTPS and forwards traffic to the application.
- Primary S3 object storage (`2026-12-13`): migrated to TrueNAS S3 at `http://192.168.69.3:9000`, bucket `sejbosejbobackup`, region `eu-si-lj` (updated in both `/opt/sejbosejbo/.env` and `/opt/sejbosejbo-worker/worker.env`, keeping MEGA S4 as `S3_MIRROR_*`).
- Local workspace moved to `D:\Users\zigav\Documents\PROJECT\SEJBOSEJBO\sejbosejbo.fyi`.
- Do not change the Docker port binding unless the user explicitly revisits it.
- Update this file with useful operational context in every chat (without any secrets or API keys) so other agents can continue safely.

## Recent work — 2026-12-17 (v1.45.0)

1. **Structured upload & write refusal logging (`lib/safety.js`, `lib/posts.js`, `lib/upload.js`, `lib/api.js`, `lib/marketplaceApi.js`, `server.js`)**:
   - All previously silent rejections (ban matches, unsupported MIME types with exact MIME & filename, oversize uploads, missing upload session cookies, rate limits, CSRF Origin blocks, and S3 commit errors) now log immediately to container logs and (throttled per IP/device) into `safety_log`.
   - Fixed `502` storage commit errors in `lib/posts.js` showing `uploadFailedGeneric` instead of `notEnoughBody`.
   - Added startup `[storage] ...` configuration summary log.
2. **Anti-misclick `/admin/safety` UI & ban context (`server.js`, `lib/db.js`, `lib/i18n.js`)**:
   - Safety queries now join post/listing titles and comment previews (`target_label`) directly into `/admin/safety`.
   - Row ban buttons automatically populate `bans.reason` with the target context, include that context in the confirmation prompt, replace already-banned buttons with a `[banned]` badge, and log admin ban/unban actions.
3. **AVIF & `/uploads` streaming hardening (`lib/upload.js`, `lib/storage.js`, `server.js`)**:
   - Enabled `image/avif` uploads across posts and marketplace listings (`sharp` verified decoding AVIF in production).
   - Handled `HEAD /uploads/:filename` and premature client disconnects cleanly without spurious `ERR_STREAM_UNABLE_TO_PIPE` errors.

## Deployment & source control status

- `v1.45.0` built on `192.168.69.29` and deployed live; `/health` reports `{"ok":true,"version":"1.45.0"}`.
- Note: `ldocker`'s Docker Hub login on `192.168.69.29` returned `unauthorized` (token expired since Oct 2026); run `docker login` as `ldocker` on `192.168.69.29` to resume automatic Docker Hub pushes.
- Repository branches: `main` (clean self-hostable template) and `live` (operational server branch with `CODEX.md`).
