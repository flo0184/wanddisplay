#!/usr/bin/with-contenv sh
# Startet das Wanddisplay. Einstellungen, Tokens und Zwischenspeicher liegen in /config
# (im Samba-Share „addon_configs“, Ordner …_wanddisplay) und überstehen Updates.
set -e
mkdir -p /config
[ -f /config/config.json ] || echo '{}' > /config/config.json
chmod 600 /config/config.json
export DASHBOARD_DATA=/config
export DASHBOARD_CONFIG=/config/config.json
export PORT=8090
export HOST=0.0.0.0
echo "Wanddisplay startet – Node $(node --version)"
cd /app
exec node server.js
