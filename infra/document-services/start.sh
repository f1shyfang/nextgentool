#!/bin/sh
set -eu
mkdir -p /var/lib/clamav /run/clamav
chown clamav:clamav /var/lib/clamav /run/clamav
# Refuse to start without real signatures; freshclam continues updating them.
if [ ! -s /var/lib/clamav/daily.cvd ] && [ ! -s /var/lib/clamav/daily.cld ]; then
  freshclam --stdout
fi
exec supervisord -n -c /etc/supervisor/conf.d/document-services.conf
