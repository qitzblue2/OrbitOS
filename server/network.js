// ORBIT Internet: mobile data (a 4G USB stick or HAT) on/off, and a Wi-Fi hotspot with your own
// name and password. Uses NetworkManager (nmcli), which Raspberry Pi OS uses for all networking.
//
// Mobile data, two kinds of 4G stick:
//  - "modem" sticks (ModemManager, NetworkManager type gsm): a connection "ORBIT Mobile" is created.
//  - "HiLink" sticks such as the Huawei E3372h: they appear as a USB network card; we connect or
//    disconnect that device.
// When mobile data is off the Pi only uses Wi-Fi or a network cable. When it is on, it is preferred.
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { JsonStore } from './store.js';

const HOTSPOT = 'ORBIT Hotspot', MOBILE = 'ORBIT Mobile';
const USB_NET_DRIVERS = /cdc_ether|rndis_host|huawei_cdc_ncm|cdc_ncm|cdc_mbim|qmi_wwan/;
const sh = (cmd, args) => new Promise((resolve) => execFile(cmd, args, { timeout: 20000 }, (e, out, err) => resolve({ ok: !e, out: String(out || ''), err: String(err || e?.message || '').trim() })));
// nmcli -t output: fields separated by ":", with "\:" for a literal colon.
const fields = (line) => line.split(/(?<!\\):/).map((f) => f.replace(/\\:/g, ':'));

export class Network {
  constructor(dataDir, { run = sh, sysfs = '/sys/class/net' } = {}) {
    this.run = run; this.sysfs = sysfs;
    this.store = new JsonStore(dataDir, 'network', { mobile: false, hotspot: { on: false, ssid: 'ORBIT', password: '' }, usage: { month: '', bytes: 0, last: {} } });
  }
  get data() { return this.store.data; }

  async nm(args) {
    const r = await this.run('nmcli', args);
    if (!r.ok) throw new Error(/not authorized|Insufficient privileges/i.test(r.err) ? "ORBIT isn't allowed to change networking on this computer." : /command not found|ENOENT/i.test(r.err) ? 'NetworkManager (nmcli) is not installed here.' : r.err.split('\n')[0] || 'Network change failed.');
    return r.out;
  }

  usbDriver(dev) { try { return fs.realpathSync(`${this.sysfs}/${dev}/device/driver`).split('/').pop(); } catch { return ''; } }

  async devices() {
    const out = await this.nm(['-t', '-f', 'DEVICE,TYPE,STATE,CONNECTION', 'device']);
    return out.trim().split('\n').filter(Boolean).map((l) => { const [device, type, state, connection] = fields(l); return { device, type, state, connection }; });
  }
  // The 4G stick/HAT, if one is plugged in.
  async modem() {
    const devs = await this.devices();
    const gsm = devs.find((d) => d.type === 'gsm');
    if (gsm) return { ...gsm, kind: 'modem' };
    const usb = devs.find((d) => d.type === 'ethernet' && USB_NET_DRIVERS.test(this.usbDriver(d.device)));
    return usb ? { ...usb, kind: 'hilink' } : null;
  }

  async status() {
    let devs = [], modem = null, error = null;
    try { devs = await this.devices(); modem = await this.modem(); } catch (e) { error = e.message; }
    const wifi = devs.find((d) => d.type === 'wifi');
    const hotspotOn = !!devs.find((d) => d.connection === HOTSPOT && /connected/.test(d.state) && !/disconnected/.test(d.state));
    const eth = devs.find((d) => d.type === 'ethernet' && d.device !== modem?.device && d.state === 'connected');
    this.countUsage(modem?.device);
    return {
      available: !error, error,
      modem: modem ? { device: modem.device, kind: modem.kind, connected: modem.state === 'connected' } : null,
      mobile: this.data.mobile,
      wifi: wifi ? { device: wifi.device, connected: wifi.state === 'connected' && !hotspotOn, network: hotspotOn ? null : wifi.connection || null } : null,
      ethernet: !!eth,
      hotspot: { on: hotspotOn, ssid: this.data.hotspot.ssid, hasPassword: !!this.data.hotspot.password },
      usage: { month: this.data.usage.month, gb: Math.round((this.data.usage.bytes / 1e9) * 100) / 100 },
    };
  }

  async setMobile(on) {
    const m = await this.modem();
    this.data.mobile = !!on; this.store.save();
    if (!m) return { ok: true, note: on ? 'Mobile data is on, but no 4G stick is plugged in yet. It connects as soon as you plug one in.' : 'Mobile data is off.' };
    if (m.kind === 'modem') {
      const exists = (await this.nm(['-t', '-f', 'NAME', 'connection', 'show'])).split('\n').includes(MOBILE);
      if (!exists) await this.nm(['connection', 'add', 'type', 'gsm', 'ifname', '*', 'con-name', MOBILE, 'gsm.apn', '', 'ipv4.route-metric', '50', 'ipv6.route-metric', '50']);
      await this.nm(['connection', 'modify', MOBILE, 'connection.autoconnect', on ? 'yes' : 'no']);
      await this.nm(['connection', on ? 'up' : 'down', MOBILE]).catch((e) => { if (on) throw e; });
    } else {
      await this.nm(['device', 'set', m.device, 'autoconnect', on ? 'yes' : 'no']);
      if (on) { await this.nm(['device', 'connect', m.device]); if (m.connection) await this.nm(['connection', 'modify', m.connection, 'ipv4.route-metric', '50']).catch(() => {}); }
      else await this.nm(['device', 'disconnect', m.device]).catch(() => {});
    }
    return { ok: true, note: on ? 'Mobile data is on.' : 'Mobile data is off. The Pi uses Wi-Fi or a network cable now.' };
  }

  async setHotspot({ on, ssid, password }) {
    if (ssid !== undefined) {
      ssid = String(ssid).trim();
      if (!ssid || Buffer.byteLength(ssid) > 32) throw new Error('The hotspot name must be 1 to 32 characters.');
      this.data.hotspot.ssid = ssid;
    }
    if (password !== undefined && password !== '') {
      password = String(password);
      if (password.length < 8 || password.length > 63) throw new Error('The hotspot password must be 8 to 63 characters.');
      this.data.hotspot.password = password;
    }
    this.store.save();
    if (!on) {
      await this.nm(['connection', 'down', HOTSPOT]).catch(() => {});
      this.data.hotspot.on = false; this.store.save();
      return { ok: true, note: 'Hotspot is off. The Pi reconnects to your Wi-Fi.' };
    }
    if (!this.data.hotspot.password) throw new Error('Choose a hotspot password first (8 or more characters).');
    const wifi = (await this.devices()).find((d) => d.type === 'wifi');
    if (!wifi) throw new Error('This computer has no Wi-Fi to make a hotspot with.');
    await this.nm(['connection', 'delete', HOTSPOT]).catch(() => {}); // re-create with the current name/password
    await this.nm(['connection', 'add', 'type', 'wifi', 'ifname', wifi.device, 'con-name', HOTSPOT, 'autoconnect', 'no', 'ssid', this.data.hotspot.ssid,
      '802-11-wireless.mode', 'ap', '802-11-wireless.band', 'bg', 'ipv4.method', 'shared', 'ipv6.method', 'ignore',
      'wifi-sec.key-mgmt', 'wpa-psk', 'wifi-sec.psk', this.data.hotspot.password]);
    await this.nm(['connection', 'up', HOTSPOT]);
    this.data.hotspot.on = true; this.store.save();
    const m = await this.modem().catch(() => null);
    return { ok: true, note: `Hotspot "${this.data.hotspot.ssid}" is on.${!m || !this.data.mobile ? ' Note: the Pi\'s Wi-Fi is now the hotspot, so internet comes from mobile data or a network cable.' : ''}` };
  }

  // Counts data through the 4G stick this calendar month (resets on the 1st).
  countUsage(dev) {
    const u = this.data.usage, month = new Date().toISOString().slice(0, 7);
    if (u.month !== month) { u.month = month; u.bytes = 0; u.last = {}; }
    if (!dev) return;
    let now;
    try { now = ['rx_bytes', 'tx_bytes'].reduce((s, f) => s + Number(fs.readFileSync(`${this.sysfs}/${dev}/statistics/${f}`, 'utf8')), 0); } catch { return; }
    const prev = u.last[dev];
    if (prev != null && now >= prev) u.bytes += now - prev; // counters reset when the stick is replugged
    u.last[dev] = now; this.store.save();
  }
}
