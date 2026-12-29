#!/bin/sh
# Booking backend beside nginx. If it stops it is restarted; the static site keeps serving either way.
( while true; do node /app/index.js; sleep 3; done ) &
exec nginx -g 'daemon off;'
