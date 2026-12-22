FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f
WORKDIR /app

# The server starts with Node directly and has no runtime npm dependencies.
# Apply Alpine's security patches even when the pinned Node base lags them.
RUN apk upgrade --no-cache \
 && rm -rf /usr/local/lib/node_modules/npm \
 && rm -f /usr/local/bin/npm /usr/local/bin/npx \
 && node --version

ARG TARGETARCH
ARG YTDLP_VERSION=2026.12.12
ARG YTDLP_SHA256=64dc23fcd1838b1c085d20b4e60c63add7d8847f93348f58f28dc91ddf9a07cf
ARG ALASS_VERSION=v2.0.0
ARG ALASS_SHA256=7bd0b9ae7e035d3ba940eacffb21243614df36231d47f21f0b4ce42001ab7fcd

# ffmpeg sidecar (remux/transcode path) + su-exec for the PUID/PGID privilege drop +
# yt-dlp for Music playback + ytmusicapi for faster YouTube Music catalog/search metadata.
# yt-dlp is the official zipapp (needs python3). The downloaded binaries are pinned and
# SHA-256 verified so a rebuild cannot silently consume a changed upstream artifact.
# gcompat lets the prebuilt (glibc x86_64) alass binary run on Alpine/musl (amd64 only;
# arm64 skips the x86_64 ELF cleanly so it never fails with ENOEXEC at runtime).
RUN apk add --no-cache ffmpeg su-exec python3 py3-pip \
 && python3 -m pip install --no-cache-dir --break-system-packages ytmusicapi==1.12.4 \
 && wget -qO /usr/local/bin/yt-dlp "https://github.com/yt-dlp/yt-dlp/releases/download/${YTDLP_VERSION}/yt-dlp" \
 && echo "${YTDLP_SHA256}  /usr/local/bin/yt-dlp" | sha256sum -c - \
 && chmod +x /usr/local/bin/yt-dlp \
 && /usr/local/bin/yt-dlp --version \
 && if [ "${TARGETARCH:-amd64}" = "amd64" ]; then \
      apk add --no-cache gcompat \
      && wget -qO /usr/local/bin/alass "https://github.com/kaegi/alass/releases/download/${ALASS_VERSION}/alass-linux64" \
      && echo "${ALASS_SHA256}  /usr/local/bin/alass" | sha256sum -c - \
      && chmod +x /usr/local/bin/alass; \
    fi

# The official phone app opens the server website. Ship Jellyfin's own page
# (the same 10.11.11 the door claims to be) so that window is not Triboon.
ARG JELLYFIN_WEB_URL=https://repo.jellyfin.org/files/server/debian/stable/v10.11.11/amd64/jellyfin-web_10.11.11+deb12_all.deb
ARG JELLYFIN_WEB_SHA256=f289b91e47cb44e52630c6a4262f3bdfe67a53c05db8f560edf479300ed0a37a
RUN apk add --no-cache --virtual .jf-deps dpkg xz \
 && wget -qO /tmp/jellyfin-web.deb "${JELLYFIN_WEB_URL}" \
 && echo "${JELLYFIN_WEB_SHA256}  /tmp/jellyfin-web.deb" | sha256sum -c - \
 && mkdir -p /tmp/jfweb \
 && dpkg-deb -x /tmp/jellyfin-web.deb /tmp/jfweb \
 && mkdir -p /usr/share/jellyfin-web \
 && cp -a /tmp/jfweb/usr/share/jellyfin/web/. /usr/share/jellyfin-web/ \
 && rm -rf /tmp/jfweb /tmp/jellyfin-web.deb \
 && apk del .jf-deps
ENV TRIBOON_JELLYFIN_WEB=/usr/share/jellyfin-web

COPY package.json ./
COPY LICENSE THIRD-PARTY-NOTICES.md ./
COPY server ./server
COPY web ./web
COPY docker/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

# Persistent state (users, settings, watch, verdict cache) lives here — mount a volume.
# Ownership is taken at runtime by the entrypoint (PUID/PGID, Unraid-style; default 99:100),
# and 0775 allows non-root --user / Kubernetes / ElfHosted pods with matching GID to write cleanly.
# HOME/XDG/PYTHONDONTWRITEBYTECODE keep yt-dlp, ytmusicapi, ffmpeg, and alass strictly inside /tmp
# when running under readOnlyRootFilesystem: true with arbitrary non-root UIDs (e.g. 568:568).
RUN mkdir -p /data && chmod 0775 /data
ENV TRIBOON_DATA=/data \
    HOME=/tmp \
    TMPDIR=/tmp \
    XDG_CACHE_HOME=/tmp/.cache \
    XDG_CONFIG_HOME=/tmp/.config \
    PYTHONDONTWRITEBYTECODE=1 \
    PORT=7777
EXPOSE 7777

# Container health: the public /api/server endpoint needs no auth (respects custom PORT).
HEALTHCHECK --interval=30s --timeout=4s --start-period=15s \
  CMD sh -c 'wget -qO- "http://127.0.0.1:${PORT:-7777}/api/server" >/dev/null 2>&1 || exit 1'

ENTRYPOINT ["/entrypoint.sh"]
CMD ["node", "server/index.js"]
