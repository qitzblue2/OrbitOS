import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Network } from '../server/network.js';

// A pretend NetworkManager: records every nmcli call and answers like the real one.
function fakeNm({ modem = 'gsm', wifiState = 'connected', home = 'HomeWifi' } = {}) {
  const calls = []; const conns = new Set(['HomeWifi']); let hotspotUp = false;
  const run = async (cmd, args) => {
    calls.push(args.join(' '));
    if (args.join(' ') === '-t -f DEVICE,TYPE,STATE,CONNECTION device') {
      const rows = [`wlan0:wifi:${hotspotUp ? 'connected' : wifiState}:${hotspotUp ? 'ORBIT Hotspot' : home}`, 'eth0:ethernet:unavailable:'];
      if (modem === 'gsm') rows.push('cdc-wdm0:gsm:disconnected:');
      if (modem === 'hilink') rows.push('usb0:ethernet:connected:Wired connection 2');
      return { ok: true, out: rows.join('\n') };
    }
    if (args[0] === 'connection' && args[1] === 'show') return { ok: true, out: [...conns].join('\n') };
    if (args[0] === 'connection' && args[1] === 'add') { conns.add(args[args.indexOf('con-name') + 1]); return { ok: true, out: '' }; }
    if (args.join(' ') === 'connection up ORBIT Hotspot') hotspotUp = true;
    if (args.join(' ') === 'connection down ORBIT Hotspot') hotspotUp = false;
    return { ok: true, out: '' };
  };
  return { run, calls };
}
const sysfs = (driver) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sysnet-'));
  fs.mkdirSync(path.join(d, 'usb0', 'statistics'), { recursive: true });
  fs.mkdirSync(path.join(d, 'drivers', driver), { recursive: true });
  fs.mkdirSync(path.join(d, 'usb0', 'device'), { recursive: true });
  fs.symlinkSync(path.join(d, 'drivers', driver), path.join(d, 'usb0', 'device', 'driver'));
  const set = (rx, tx) => { fs.writeFileSync(path.join(d, 'usb0/statistics/rx_bytes'), String(rx)); fs.writeFileSync(path.join(d, 'usb0/statistics/tx_bytes'), String(tx)); };
  set(0, 0);
  return { dir: d, set };
};
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-net-'));

test('mobile data with a modem stick: creates "ORBIT Mobile", turns on and off', async () => {
  const nm = fakeNm({ modem: 'gsm' }); const n = new Network(tmp(), { run: nm.run });
  let r = await n.setMobile(true);
  assert.match(r.note, /on/);
  assert.ok(nm.calls.some((c) => c.startsWith('connection add type gsm ifname * con-name ORBIT Mobile')));
  assert.ok(nm.calls.includes('connection modify ORBIT Mobile connection.autoconnect yes'));
  assert.ok(nm.calls.includes('connection up ORBIT Mobile'));
  r = await n.setMobile(false);
  assert.match(r.note, /Wi-Fi/);
  assert.ok(nm.calls.includes('connection modify ORBIT Mobile connection.autoconnect no'));
  assert.equal((await n.status()).mobile, false);
});

test('mobile data with a HiLink stick (e.g. Huawei E3372h): connects the USB network device', async () => {
  const nm = fakeNm({ modem: 'hilink' }); const fsx = sysfs('cdc_ether');
  const n = new Network(tmp(), { run: nm.run, sysfs: fsx.dir });
  const st = await n.status();
  assert.deepEqual(st.modem, { device: 'usb0', kind: 'hilink', connected: true });
  await n.setMobile(false);
  assert.ok(nm.calls.includes('device set usb0 autoconnect no') && nm.calls.includes('device disconnect usb0'));
  await n.setMobile(true);
  assert.ok(nm.calls.includes('device connect usb0'));
});

test('hotspot: your name and password, validation, on and off', async () => {
  const nm = fakeNm(); const n = new Network(tmp(), { run: nm.run });
  await assert.rejects(n.setHotspot({ on: true, ssid: 'Mine', password: 'short' }), /8 to 63/);
  await assert.rejects(n.setHotspot({ on: true, ssid: '' }), /1 to 32/);
  const r = await n.setHotspot({ on: true, ssid: 'Pocket WiFi', password: 'supersecret' });
  assert.match(r.note, /"Pocket WiFi" is on/);
  const add = nm.calls.find((c) => c.startsWith('connection add type wifi'));
  assert.match(add, /ssid Pocket WiFi .*802-11-wireless\.mode ap .*ipv4\.method shared .*wifi-sec\.psk supersecret/);
  let st = await n.status();
  assert.equal(st.hotspot.on, true); assert.equal(st.hotspot.ssid, 'Pocket WiFi'); assert.equal(st.hotspot.hasPassword, true);
  assert.equal(JSON.stringify(st).includes('supersecret'), false, 'the password is never sent back');
  await n.setHotspot({ on: false });
  st = await n.status();
  assert.equal(st.hotspot.on, false); assert.equal(st.wifi.network, 'HomeWifi');
});

test('data used this month is counted through the 4G stick', async () => {
  const nm = fakeNm({ modem: 'hilink' }); const fsx = sysfs('cdc_ether');
  const n = new Network(tmp(), { run: nm.run, sysfs: fsx.dir });
  await n.status();                       // first reading
  fsx.set(1.5e9, 0.5e9); await n.status(); // +2 GB
  fsx.set(100, 0); await n.status();       // stick replugged: counter restarted
  fsx.set(1e9 + 100, 0); await n.status(); // +1 GB
  assert.equal((await n.status()).usage.gb, 3);
});

test('no NetworkManager: a plain message instead of a crash', async () => {
  const n = new Network(tmp(), { run: async () => ({ ok: false, out: '', err: 'spawn nmcli ENOENT' }) });
  const st = await n.status();
  assert.equal(st.available, false); assert.match(st.error, /not installed/);
});
