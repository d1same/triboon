# =============================================================================
# Dockerfile — Appbox.co Wrapper Image for Triboon
# =============================================================================
# Wraps the official multi-arch Triboon image (Node 24 Alpine + ffmpeg + yt-dlp +
# ytmusicapi + alass + su-exec) with the Appbox lifecycle entrypoint, platform
# installed callback helper, and mandatory /moduser.sh password reset script.

FROM ghcr.io/d1same/triboon:3.6.5

RUN apk add --no-cache bash curl su-exec \
 && mkdir -p /data \
 && chown -R 1000:1000 /data

COPY appbox-installed-callback /usr/local/bin/appbox-installed-callback
COPY entrypoint.sh /entrypoint.sh
COPY moduser.sh /moduser.sh

RUN chmod 755 /usr/local/bin/appbox-installed-callback /entrypoint.sh /moduser.sh

ENTRYPOINT ["/entrypoint.sh"]
CMD ["node", "server/index.js"]
EXPOSE 7777
