#!/usr/bin/env bash
# Runs inside the Raspberry Pi OS image (chroot). Installs Node.js, ORBIT, the speech models,
# and a full-screen kiosk that shows ORBIT on boot.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
VARIANT="${VARIANT:-projector}"

apt-get update -qq
apt-get install -y -qq curl ca-certificates gnupg git xz-utils bzip2 jq \
  rsync fonts-dejavu-core pipewire pipewire-pulse wireplumber alsa-utils >/dev/null
[ "$VARIANT" = desktop ] || apt-get install -y -qq cage seatd >/dev/null
# ORBIT Internet: NetworkManager (Raspberry Pi OS default), 4G sticks (ModemManager, usb-modeswitch)
apt-get install -y -qq network-manager modemmanager usb-modeswitch >/dev/null || true
apt-get install -y -qq chromium-browser >/dev/null 2>&1 || apt-get install -y -qq chromium >/dev/null
# Bluetooth speakers and cameras (Pi camera module or USB webcam)
apt-get install -y -qq bluez libspa-0.2-bluetooth fswebcam >/dev/null || true
apt-get install -y -qq rpicam-apps-lite >/dev/null 2>&1 || apt-get install -y -qq libcamera-apps-lite >/dev/null 2>&1 || true

# Node.js 22
curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
apt-get install -y -qq nodejs >/dev/null

# ORBIT and its on-device speech engine (wake word, recognition, voice)
cd /opt/orbit
npm ci --omit=dev --no-audit --no-fund
node app/models.js
chown -R root:root /opt/orbit

# Your login (console, Ctrl+Alt+Delete): user "orbit", password "orbit". Created first so it is the
# Pi's main user (uid 1000); Raspberry Pi OS's first-boot rename then has nothing else to rename.
id orbit >/dev/null 2>&1 || useradd -m -u 1000 -s /bin/bash -G sudo,adm,video,audio,input,plugdev,netdev,dialout orbit 2>/dev/null || useradd -m -s /bin/bash -G sudo orbit
echo 'orbit:orbit' | chpasswd
# "orbitd" runs the ORBIT server; "orbitui" shows it on the screen (no password, no login shell use).
id orbitd >/dev/null 2>&1 || useradd --system --home /var/lib/orbit --shell /usr/sbin/nologin orbitd
mkdir -p /var/lib/orbit && chown orbitd:orbitd /var/lib/orbit && chmod 750 /var/lib/orbit
getent group _seatd >/dev/null && SEAT=,_seatd || SEAT=
id orbitui >/dev/null 2>&1 || useradd -m -s /usr/sbin/nologin -G "video,render,input,audio$SEAT" orbitui
usermod -aG orbitd orbitui   # lets the screen read the dashboard sign-in token
# "orbitagent" is the Pi's own Companion: what ORBIT's AI may do on this Pi (files in its ORBIT Workspace, commands).
id orbitagent >/dev/null 2>&1 || useradd -m -d /var/lib/orbit-companion -s /bin/bash orbitagent
usermod -aG audio orbitagent
usermod -aG bluetooth,video orbitagent 2>/dev/null || true
mkdir -p /var/lib/systemd/linger && touch /var/lib/systemd/linger/orbitui   # sound (PipeWire) for the screen

# Tell Raspberry Pi OS the first user already exists, so its setup wizard never covers ORBIT.
# (If you set a username/password in Raspberry Pi Imager's settings, those are used instead.)
[ -f /boot/firmware/userconf.txt ] || echo "orbit:$(openssl passwd -6 orbit)" > /boot/firmware/userconf.txt
systemctl enable orbit-root-tasks.path

systemctl mask ctrl-alt-del.target || true
usermod -aG systemd-journal orbitd 2>/dev/null || true
# ORBIT may change networking (ORBIT Internet app): mobile data and hotspot through NetworkManager.
usermod -aG netdev orbitd 2>/dev/null || true
systemctl enable ModemManager.service NetworkManager.service 2>/dev/null || true

if [ "$VARIANT" = desktop ]; then
  # A normal desktop: log in as "orbit" automatically, ORBIT runs in the background, apps in the menu.
  systemctl enable orbit.service orbit-companion.service
  usermod -aG orbitd orbit   # the ORBIT apps read the sign-in token
  # Skip Raspberry Pi OS's first-start wizard (the "orbit" user already exists) and log in as orbit.
  apt-get purge -y -qq piwiz >/dev/null 2>&1 || true
  rm -f /etc/xdg/autostart/piwiz.desktop
  id rpi-first-boot-wizard >/dev/null 2>&1 && userdel -r rpi-first-boot-wizard 2>/dev/null || true
  SUDO_USER=orbit raspi-config nonint do_boot_behaviour B4 2>/dev/null || true   # desktop, automatic login
  rm -f /etc/lightdm/lightdm.conf.d/*first-boot* 2>/dev/null || true
  if [ -f /etc/lightdm/lightdm.conf ]; then
    sed -i 's/rpi-first-boot-wizard/orbit/g' /etc/lightdm/lightdm.conf
    sed -i 's/^#\?autologin-user=.*/autologin-user=orbit/' /etc/lightdm/lightdm.conf
    grep -q '^autologin-user=orbit' /etc/lightdm/lightdm.conf || sed -i '/^\[Seat:\*\]/a autologin-user=orbit' /etc/lightdm/lightdm.conf
  fi
  systemctl set-default graphical.target
  rm -f /etc/systemd/system/orbit-kiosk.service /etc/systemd/system/orbit-hotkey.service
else
  systemctl enable orbit.service orbit-companion.service orbit-kiosk.service seatd.service orbit-hotkey.service
  systemctl disable getty@tty1.service || true
  # Quiet, fast boot to the projector
  sed -i 's/$/ quiet loglevel=3 logo.nologo vt.global_cursor_default=0/' /boot/firmware/cmdline.txt
  grep -q '^disable_splash' /boot/firmware/config.txt || echo 'disable_splash=1' >> /boot/firmware/config.txt
  rm -f /usr/share/applications/orbit*.desktop
fi
echo orbit > /etc/hostname
sed -i 's/raspberrypi/orbit/g' /etc/hosts
apt-get clean
