// ORBIT Internet: mobile data on/off and a Wi-Fi hotspot with your own name and password.
const $ = (s) => document.querySelector(s);
const token = new URLSearchParams(location.hash.slice(1)).get('token') || (() => { try { return localStorage.getItem('orbit.token') || ''; } catch { return ''; } })();
const api = async (method, path, body) => {
  const r = await fetch(path.replace(/^\//, ''), { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || `Error ${r.status}`); return j;
};
let toastTimer;
const toast = (t) => { const el = $('#toast'); el.textContent = t; el.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.hidden = true; }, 6000); };
let busy = false;

function show(s) {
  $('#net-error').hidden = !s.error; $('#net-error').textContent = s.error || '';
  $('#mob').setAttribute('aria-checked', String(s.mobile));
  $('#hs').setAttribute('aria-checked', String(s.hotspot.on));
  $('#modem').textContent = s.modem ? `${s.modem.connected ? 'connected' : 'plugged in'} (${s.modem.device})` : 'not plugged in';
  $('#usage').textContent = `${s.usage.gb} GB`;
  $('#wifi').textContent = s.hotspot.on ? 'used for the hotspot' : s.wifi?.connected ? `connected to ${s.wifi.network}` : s.wifi ? 'not connected' : 'none';
  if (document.activeElement !== $('#ssid')) $('#ssid').value = s.hotspot.ssid;
  $('#pass').placeholder = s.hotspot.hasPassword ? 'saved (type to change)' : '8 or more characters';
  const online = s.hotspot.on ? (s.modem?.connected || s.ethernet) : (s.modem?.connected || s.wifi?.connected || s.ethernet);
  $('#net-state').textContent = online ? (s.modem?.connected && s.mobile ? 'Online via mobile data' : s.ethernet ? 'Online via cable' : 'Online via Wi-Fi') : 'Offline';
  $('#net-state').className = `tag ${online ? 'ok' : 'bad'}`;
}
const refresh = () => api('GET', '/api/internet').then(show).catch((e) => { $('#net-error').hidden = false; $('#net-error').textContent = e.message; });
const act = async (fn) => { if (busy) return; busy = true; try { const r = await fn(); if (r.note) toast(r.note); if (r.status) show(r.status); } catch (e) { toast(e.message); refresh(); } finally { busy = false; } };

$('#mob').addEventListener('click', () => act(() => api('POST', '/api/internet/mobile', { on: $('#mob').getAttribute('aria-checked') !== 'true' })));
$('#hs').addEventListener('click', () => act(() => api('POST', '/api/internet/hotspot', { on: $('#hs').getAttribute('aria-checked') !== 'true', ssid: $('#ssid').value, password: $('#pass').value })));
$('#save').addEventListener('click', () => act(async () => { const r = await api('POST', '/api/internet/hotspot', { on: true, ssid: $('#ssid').value, password: $('#pass').value }); $('#pass').value = ''; return r; }));
$('#show').addEventListener('click', () => { const p = $('#pass'); p.type = p.type === 'password' ? 'text' : 'password'; $('#show').textContent = p.type === 'password' ? 'Show password' : 'Hide password'; });
if (!token) { $('#net-error').hidden = false; $('#net-error').textContent = 'Open this from ORBIT (sign-in missing).'; } else { refresh(); setInterval(refresh, 10000); }
