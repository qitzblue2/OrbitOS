#!/usr/bin/with-contenv bash
# Starts ORBIT inside Home Assistant: keys, memory and settings live in /data (kept across updates and backups).
export ORBIT_DATA_DIR=/data ORBIT_ENV_FILE=/data/.env ORBIT_HOST=0.0.0.0 ORBIT_PORT=7777 ORBIT_INGRESS=1
export HOME_ASSISTANT_URL=http://supervisor/core HOME_ASSISTANT_TOKEN="${SUPERVISOR_TOKEN}"

# Install or update the "ORBIT" integration (the AI for Home Assistant's voice assistant, Assist),
# and tell it how to reach this App.
if [ -d /homeassistant ]; then
  mkdir -p /homeassistant/custom_components
  rm -rf /homeassistant/custom_components/orbit
  cp -r /opt/orbit/homeassistant/custom_components/orbit /homeassistant/custom_components/orbit
  ( for i in $(seq 1 120); do [ -s /data/admin-token ] && break; sleep 1; done
    printf '{"url": "http://%s:7777", "token": "%s"}\n' "$(hostname)" "$(cat /data/admin-token)" > /homeassistant/custom_components/orbit/connection.json ) &
fi

cd /opt/orbit
exec node server/index.js
