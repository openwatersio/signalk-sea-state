#!/bin/bash
# Records raw NMEA 2000 frames needed to analyse and validate sea state:
# heave (127252), attitude (127257), heading (127250), position rapid
# (129025) and COG/SOG rapid (129026), from every source.
#
# Writes candump -L logs, gzipped, one file per UTC hour:
#   $DIR/YYYY-MM-DD/YYYYMMDDTHHZ.log.gz
# A restart mid-hour appends another gzip member to the same file, which
# zcat reads as one stream. Files older than $KEEP_DAYS are deleted.
set -u
IFACE=${IFACE:-can0}
DIR=${DIR:-$HOME/data/sea-state-raw}
KEEP_DAYS=${KEEP_DAYS:-90}

# id:mask on the 18 PGN bits (DP, PF, PS); priority and source are ignored
FILTERS=$IFACE,01F11400:03FFFF00,01F11900:03FFFF00,01F11200:03FFFF00,01F80100:03FFFF00,01F80200:03FFFF00

while true; do
  now=$(date -u +%s)
  end=$(( (now / 3600 + 1) * 3600 ))
  day=$(date -u -d @"$now" +%Y-%m-%d)
  file=$DIR/$day/$(date -u -d @"$now" +%Y%m%dT%HZ).log.gz
  mkdir -p "$DIR/$day"
  # on stop, end candump only so gzip flushes and closes its member cleanly
  timeout $(( end - now )) candump -L "$FILTERS" | gzip >> "$file" &
  trap 'pkill -TERM -P $$ -x timeout; wait; exit 0' TERM INT
  wait
  find "$DIR" -name '*.log.gz' -mtime +"$KEEP_DAYS" -delete
  find "$DIR" -mindepth 1 -type d -empty -delete
  sleep 1
done
