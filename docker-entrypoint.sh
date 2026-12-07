#!/bin/sh
# Starts the proxy as the unprivileged `bun` user. Started as root (the default),
# it first hands the database directory to that user, because volumes written by
# older images, which ran as root, are owned by root. Started with --user, it
# runs as given.
set -e

if [ "$(id -u)" = "0" ]; then
  case "$DB_PATH" in
    /*)
      data_dir=$(dirname "$DB_PATH")
      if [ -d "$data_dir" ] && [ -n "$(find "$data_dir" ! -user bun | head -n 1)" ]; then
        echo "Giving $data_dir to the bun user"
        chown -R bun:bun "$data_dir" || echo "WARNING: could not chown $data_dir; the database may not be writable" >&2
      fi
      ;;
  esac
  exec su-exec bun "$@"
fi

exec "$@"
