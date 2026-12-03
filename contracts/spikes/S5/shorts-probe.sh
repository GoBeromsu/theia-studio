#!/usr/bin/env bash
# Spike S5: does https://www.youtube.com/shorts/<id> tell a Short from a regular video?
# No credentials, no Data API quota: plain HTTPS page requests. yt-dlp is used only to list public ids and read
# durations (--flat-playlist / --skip-download); nothing is downloaded.
set -euo pipefail

probe() {
  local id="$1"
  for method in HEAD GET; do
    printf '%s %s %s\n' "$id" "$method" "$(curl -s -o /dev/null -X "$method" -w '%{http_code} %{redirect_url}' --max-time 15 "https://www.youtube.com/shorts/$id")"
  done
}

duration() {
  yt-dlp --skip-download --no-warnings --print '%(id)s %(duration)s %(width)sx%(height)s' "https://www.youtube.com/watch?v=$1"
}

echo "# latest 3 entries of the @YouTube Shorts tab and videos tab"
yt-dlp --flat-playlist --playlist-end 3 --print '%(id)s shorts-tab' 'https://www.youtube.com/@YouTube/shorts'
yt-dlp --flat-playlist --playlist-end 3 --print '%(id)s %(duration)s videos-tab' 'https://www.youtube.com/@YouTube/videos'

echo "# probe (ids measured on 2026-11-14; a Short answers 200, a regular video 303 to /watch)"
for id in YX-6NbnG5hQ VusuCNdgPw4 n0FM32lZA8s LiH-P4rSkLI 8vAPJgyoO9g dD33lDxL9K0 P7GTfHdl5E8 AAAAAAAAAAA; do probe "$id"; done

echo "# durations"
for id in YX-6NbnG5hQ VusuCNdgPw4 n0FM32lZA8s LiH-P4rSkLI 8vAPJgyoO9g; do duration "$id"; done
