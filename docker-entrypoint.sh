#!/bin/sh
set -e

# If running as root, ensure /app/data is owned by tele-s3 user and drop privileges
if [ "$(id -u)" = '0' ]; then
    mkdir -p /app/data
    chown -R tele-s3:tele-s3 /app/data 2>/dev/null || true
    exec su-exec tele-s3 "$@"
fi

exec "$@"
