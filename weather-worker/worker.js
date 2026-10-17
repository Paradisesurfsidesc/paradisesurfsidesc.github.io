/**
 * weather-worker/worker.js
 * Date - 2026-05-11
 * Version - 2.0.0
 * Notes - Added /api/pool, /api/ecobee, /api/service-visits, /api/rain-history, /api/command
 * Author - David Taylor
 */

// ── Hubitat helpers ───────────────────────────────────────────────────────────

function hubBase(env) {
  const cloudId = '788ef13a-15cc-41ae-808a-2826dbabe598';
  const appId   = env.HUBITAT_APP_ID || '93';
  return `https://cloud.hubitat.com/api/${cloudId}/apps/${appId}`;
}

function hubUrl(base, path, token) {
  return `${base}${path}?access_token=${encodeURIComponent(token)}`;
}

async function hubGet(base, path, token) {
  try {
    const r = await fetch(hubUrl(base, path, token), { cf: { cacheTtl: 0, cacheEverything: false } });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}

function attr(device, name) {
  if (!device) return null;
  if (Array.isArray(device.attributes)) {
    const a = device.attributes.find(a => a.name === name);
    if (a) return a.currentValue ?? null;
  }
  return device[name] ?? null;
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// ── /api/pool ─────────────────────────────────────────────────────────────────
// 85=relay1/speed2  86=relay2/speed3  11=heater fireman  10=water temp  88=water quality
async function handlePool(env) {
  const base = hubBase(env);
  const tok  = env.HUBITAT_TOKEN;
  const [d85, d86, d11, d10, d88] = await Promise.all([
    hubGet(base, '/devices/85', tok),
    hubGet(base, '/devices/86', tok),
    hubGet(base, '/devices/11', tok),
    hubGet(base, '/devices/10', tok),
    hubGet(base, '/devices/88', tok),
  ]);

  const r1 = attr(d85, 'switch') === 'on';
  const r2 = attr(d86, 'switch') === 'on';

  const rawTemp = attr(d10, 'temperature');
  const temp_f  = rawTemp !== null ? Math.round(num(rawTemp) * 10) / 10 : null;

  const month = new Date().getMonth() + 1;
  const runtime_target_hrs = (month >= 4 && month <= 10) ? 8 : 6;

  // Water quality — EZO-pH (addr 99) + EZO-ORP (addr 98) via Atlas Pool Kit + Hubitat driver
  // Negative attribute values = sentinel for no probe / unavailable (-1 = unknown)
  const phRaw  = num(attr(d88, 'pH'));
  const orpRaw = num(attr(d88, 'orp'));
  const chemistry = {
    sensorStatus: attr(d88, 'sensorStatus') || 'offline',
    ph:           phRaw  !== null && phRaw  >= 0 ? Math.round(phRaw  * 100) / 100 : null,
    orp:          orpRaw !== null && orpRaw >= 0 ? Math.round(orpRaw) : null,
    phStatus:     attr(d88, 'phStatus')    || 'unknown',
    orpStatus:    attr(d88, 'orpStatus')   || 'unknown',
    lastUpdated:  attr(d88, 'lastUpdated') || null,
  };

  return {
    ok:     true,
    pump:   { speed: r2 ? 3 : r1 ? 2 : 0, rpm: r2 ? 3000 : r1 ? 2000 : 0, relay1_on: r1, relay2_on: r2 },
    water:  { temp_f, runtime_target_hrs },
    heater: { on: attr(d11, 'switch') === 'on' },
    chemistry,
  };
}

// ── /api/ecobee ───────────────────────────────────────────────────────────────
// 2=Paradise Upstairs  3=Main Floor
async function handleEcobee(env) {
  const base = hubBase(env);
  const tok  = env.HUBITAT_TOKEN;
  const [d2, d3, ev2, ev3] = await Promise.all([
    hubGet(base, '/devices/2',        tok),
    hubGet(base, '/devices/3',        tok),
    hubGet(base, '/devices/2/events', tok),
    hubGet(base, '/devices/3/events', tok),
  ]);

  const parseDevice = d => d ? {
    temperature:     num(attr(d, 'temperature')),
    coolingSetpoint: num(attr(d, 'coolingSetpoint')),
    heatingSetpoint: num(attr(d, 'heatingSetpoint')),
    operatingState:  attr(d, 'thermostatOperatingState') || attr(d, 'operatingState') || 'idle',
    humidity:        num(attr(d, 'humidity')),
    mode:            attr(d, 'thermostatMode')    || attr(d, 'mode')    || null,
    fanMode:         attr(d, 'thermostatFanMode') || attr(d, 'fanMode') || null,
  } : null;

  const month    = new Date().getMonth() + 1;
  const isSummer = month >= 4 && month <= 10;

  function parseEvents(evts, unitName) {
    if (!Array.isArray(evts)) return [];
    return evts
      .filter(e => ['coolingSetpoint', 'heatingSetpoint', 'thermostatOperatingState'].includes(e.name))
      .slice(0, 20)
      .map(e => {
        const d    = e.epoch ? new Date(e.epoch) : new Date(e.date || e.isoDate || 0);
        const hour = d.getHours();
        const duringPeak = isSummer ? (hour >= 15 && hour < 18) : (hour >= 6 && hour < 9);
        return {
          date:       d.toISOString(),
          name:       e.name === 'thermostatOperatingState' ? 'operatingState' : e.name,
          value:      e.value,
          unit:       unitName,
          duringPeak,
        };
      });
  }

  const events = [
    ...parseEvents(ev2, 'Paradise Upstairs'),
    ...parseEvents(ev3, 'Main Floor'),
  ].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 30);

  return { ok: true, upstairs: parseDevice(d2), main_floor: parseDevice(d3), events };
}

// ── /api/service-visits ───────────────────────────────────────────────────────
// 42=pump room door  43=pump room motion  76/45/41/73/75/46/74=leak sensors
const LEAK_IDS = [76, 45, 41, 73, 75, 46, 74];

async function handleServiceVisits(env) {
  const base = hubBase(env);
  const tok  = env.HUBITAT_TOKEN;
  const devs = await Promise.all([
    hubGet(base, '/devices/42', tok),
    hubGet(base, '/devices/43', tok),
    ...LEAK_IDS.map(id => hubGet(base, `/devices/${id}`, tok)),
  ]);

  const [d42, d43, ...leakDevs] = devs;

  const leak_sensors = LEAK_IDS.map((id, i) => {
    const d = leakDevs[i];
    if (!d) return { id, status: 'offline', battery: null, daysSince: 999, water: 'unknown' };

    const water   = attr(d, 'water') || (attr(d, 'contact') === 'wet' ? 'wet' : 'dry');
    const battery = num(attr(d, 'battery'));
    const lastAct = attr(d, 'lastActivity') || attr(d, 'lastCheckin') || attr(d, 'lastUpdateTime');
    const daysSince = lastAct ? (Date.now() - new Date(lastAct).getTime()) / 86400000 : 999;

    const status = water === 'wet' ? 'wet' : daysSince > 7 ? 'warn' : 'dry';
    return { id, status, battery: battery !== null ? Math.round(battery) : null, daysSince, water };
  });

  const wet  = leak_sensors.filter(s => s.status === 'wet').length;
  const warn = leak_sensors.filter(s => s.status === 'warn' || s.status === 'offline').length;
  const ok   = leak_sensors.filter(s => s.status === 'dry').length;

  // Service schedule matches ParadisePoolService.groovy
  const month = new Date().getMonth() + 1;
  const dow   = new Date().getDay();
  const service_days = (month >= 6 && month <= 8) ? ['Monday', 'Wednesday', 'Friday'] : ['Thursday'];
  const DAY_NAMES    = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];

  return {
    ok: true,
    is_service_day: service_days.includes(DAY_NAMES[dow]),
    service_days,
    pump_room: {
      door_contact: attr(d42, 'contact') || 'unknown',
      door_battery: d42 ? (num(attr(d42, 'battery')) !== null ? Math.round(num(attr(d42, 'battery'))) : null) : null,
      motion:       attr(d43, 'motion') || 'unknown',
    },
    leak_sensors,
    summary: { wet, warn, ok },
  };
}

// ── /api/rain-history ─────────────────────────────────────────────────────────
async function handleRainHistory(stationId, token) {
  // Resolve Tempest device ID from station
  let deviceId = null;
  try {
    const r = await fetch(`https://swd.weatherflow.com/swd/rest/stations/${stationId}?token=${encodeURIComponent(token)}`);
    if (r.ok) {
      const j   = await r.json();
      const sta = (j?.stations || [])[0] || j;
      const dev = (sta.devices || []).find(d => d.device_type === 'ST') || (sta.devices || [])[0];
      deviceId  = dev?.device_id ?? null;
    }
  } catch {}

  if (!deviceId) return { ok: false, error: 'Could not resolve Tempest device ID from station' };

  // Fetch 30 days in parallel (offset 0=today … 29=29 days ago)
  const offsets  = Array.from({ length: 30 }, (_, i) => i);
  const dayResps = await Promise.all(
    offsets.map(async offset => {
      try {
        const url = `https://swd.weatherflow.com/swd/rest/observations/device/${deviceId}?token=${encodeURIComponent(token)}&day_offset=${offset}`;
        const r = await fetch(url, { cf: { cacheTtl: 3600, cacheEverything: true } });
        return r.ok ? await r.json() : null;
      } catch { return null; }
    })
  );

  // Aggregate each day → rain total + temp range
  const data = offsets.map((offset, i) => {
    const d = new Date();
    d.setDate(d.getDate() - offset);
    const date   = d.toISOString().slice(0, 10);
    const j      = dayResps[i];
    const obsArr = Array.isArray(j?.obs) ? j.obs : Array.isArray(j?.obs?.obs) ? j.obs.obs : null;

    if (!obsArr?.length) return { date, rain_in: 0, is_rain_day: false, max_temp_f: null, min_temp_f: null, max_uv: null };

    let totalMm = 0, maxC = -Infinity, minC = Infinity, maxUV = -Infinity;
    for (const obs of obsArr) {
      if (Array.isArray(obs)) {
        // v1 array: [7]=temp_c  [10]=uv  [12]=precip_mm
        const r = Number(obs[12]); if (Number.isFinite(r)) totalMm += r;
        const t = Number(obs[7]);  if (Number.isFinite(t)) { if (t > maxC) maxC = t; if (t < minC) minC = t; }
        const u = Number(obs[10]); if (Number.isFinite(u) && u > maxUV) maxUV = u;
      } else if (obs && typeof obs === 'object') {
        const r = Number(obs.precip ?? obs.rain_mm); if (Number.isFinite(r)) totalMm += r;
        const t = Number(obs.air_temperature);       if (Number.isFinite(t)) { if (t > maxC) maxC = t; if (t < minC) minC = t; }
        const u = Number(obs.uv ?? obs.uv_index);    if (Number.isFinite(u) && u > maxUV) maxUV = u;
      }
    }

    const rain_in    = Math.round(totalMm * 0.03937 * 100) / 100;
    const max_temp_f = maxC > -Infinity ? Math.round(maxC * 9 / 5 + 32) : null;
    const min_temp_f = minC <  Infinity ? Math.round(minC * 9 / 5 + 32) : null;
    const max_uv     = maxUV > -Infinity ? Math.round(maxUV * 10) / 10 : null;
    return { date, rain_in, is_rain_day: rain_in > 0.01, max_temp_f, min_temp_f, max_uv };
  }).reverse(); // oldest first

  return { ok: true, data };
}

// ── /api/pm-bookings ─────────────────────────────────────────────────────────
// KV key: "bookings" → JSON array of booking objects
async function handlePmBookingsGet(env) {
  const raw = await env.PM_BOOKINGS.get('bookings');
  const bookings = raw ? JSON.parse(raw) : [];
  return { ok: true, bookings };
}

async function handlePmBookingsPut(body, env) {
  let bookings;
  try { bookings = JSON.parse(body); }
  catch { return { ok: false, error: 'Invalid JSON' }; }
  if (!Array.isArray(bookings)) return { ok: false, error: 'Expected array' };
  await env.PM_BOOKINGS.put('bookings', JSON.stringify(bookings));
  return { ok: true, count: bookings.length };
}

// ── /api/lock-codes ───────────────────────────────────────────────────────────
// Device 1 = Front Door Z-Wave lock. lockCodes attribute = JSON map of slot → {name, code}
async function handleLockCodes(env) {
  const base = hubBase(env);
  const tok  = env.HUBITAT_TOKEN;
  const d = await hubGet(base, '/devices/1', tok);
  if (!d) return { ok: false, error: 'Could not reach Hubitat' };

  // lockCodes attribute value is a JSON string: {"31":{"name":"Guest","code":"194559"},...}
  const raw = attr(d, 'lockCodes');
  let codes = {};
  if (raw) {
    try { codes = JSON.parse(typeof raw === 'string' ? raw : JSON.stringify(raw)); }
    catch {}
  }

  // Normalize: keys are slot numbers (strings), values have .code and .name
  const normalized = {};
  for (const [slot, entry] of Object.entries(codes)) {
    const s = parseInt(slot);
    if (s >= 31 && s <= 250) {
      normalized[s] = {
        code: entry?.code ?? entry?.userCode ?? entry ?? null,
        name: entry?.name ?? null,
      };
    }
  }

  return { ok: true, codes: normalized, count: Object.keys(normalized).length };
}

// ── /api/command ──────────────────────────────────────────────────────────────
const ALLOWED_COMMANDS = {
  11: ['on', 'off'],              // heater fireman switch (AquaCal SuperQuiet 120)
   1: ['setCode', 'deleteCode'],  // front door lock — PM code management
};

async function handleCommand(body, env) {
  let deviceId, command, params;
  try { ({ deviceId, command, params } = JSON.parse(body)); }
  catch { return { ok: false, error: 'Invalid JSON body' }; }

  if (!ALLOWED_COMMANDS[deviceId]?.includes(command)) {
    return { ok: false, error: 'Command not in allowlist' };
  }

  // Validate setCode params: [slot (31-250), pin (4-8 digits), label (string)]
  if (command === 'setCode') {
    const [slot, pin] = params || [];
    if (!slot || slot < 31 || slot > 250)       return { ok: false, error: 'Slot must be 31–250' };
    if (!pin  || !/^\d{4,8}$/.test(String(pin))) return { ok: false, error: 'PIN must be 4–8 digits' };
  }
  if (command === 'deleteCode') {
    const [slot] = params || [];
    if (!slot || slot < 31 || slot > 250) return { ok: false, error: 'Slot must be 31–250' };
  }

  const base = hubBase(env);
  const tok  = env.HUBITAT_TOKEN;

  // Build path — Hubitat Maker API: multi-param commands use comma-separated secondary
  let path = `/devices/${deviceId}/${command}`;
  if (Array.isArray(params) && params.length > 0) {
    path += '/' + params.map(p => String(p)).join(',');
  }

  try {
    const r = await fetch(hubUrl(base, path, tok), {
      cf: { cacheTtl: 0, cacheEverything: false },
    });
    if (!r.ok) {
      const detail = await r.text().catch(() => '');
      return { ok: false, error: `Hubitat ${r.status}${detail ? ': ' + detail.slice(0, 120) : ''}` };
    }
    return { ok: true, deviceId, command };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

// ── /api/send-email ───────────────────────────────────────────────────────────
// Fires a Klaviyo metric event to trigger the door code flow email.
async function handleSendEmail(body, env) {
  let data;
  try { data = JSON.parse(body); } catch { return { ok: false, error: 'Invalid JSON' }; }

  const { to, guest, pin, ci, co, ci_time, co_time } = data;
  if (!to || !guest || !pin || !ci || !co) return { ok: false, error: 'Missing required fields' };
  if (!env.KLAVIYO_KEY) return { ok: false, error: 'Missing KLAVIYO_KEY' };

  const firstName = guest.split(' ')[0];
  const fmt = d => {
    const [y, m, day] = d.split('-');
    const months = ['January','February','March','April','May','June','July','August','September','October','November','December'];
    return `${months[parseInt(m)-1]} ${parseInt(day)}, ${y}`;
  };
  const fmt12 = t => {
    if (!t) return null;
    const [h, m] = t.split(':').map(Number);
    return `${h % 12 || 12}:${String(m).padStart(2,'0')} ${h >= 12 ? 'PM' : 'AM'}`;
  };

  const ciDisplay = `${fmt(ci)} at ${fmt12(ci_time) || '4:00 PM'} EDT`;
  const coDisplay = `${fmt(co)} at ${fmt12(co_time) || '10:00 AM'} EDT`;
  const nights    = Math.round((new Date(co) - new Date(ci)) / 86400000);
  const subject   = `Your Paradise Access Code — ${ci.slice(5).replace('-','/')}/${ci.slice(0,4)}`;

  const html = `<!DOCTYPE html>
<html>
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f4f4f4;font-family:system-ui,-apple-system,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f4;padding:32px 16px">
<tr><td align="center">
<table width="100%" style="max-width:560px;background:#071525;border-radius:16px;overflow:hidden">

  <!-- Header -->
  <tr><td style="background:#071525;padding:32px 32px 24px;text-align:center;border-bottom:1px solid rgba(255,255,255,0.1)">
    <div style="font-size:28px;font-weight:900;color:#f2c14b;letter-spacing:0.04em">PARADISE</div>
    <div style="font-size:12px;color:rgba(255,255,255,0.5);margin-top:4px;letter-spacing:0.12em;text-transform:uppercase">714B S Ocean Blvd · Surfside Beach, SC</div>
  </td></tr>

  <!-- Greeting -->
  <tr><td style="padding:32px 32px 0">
    <p style="margin:0;font-size:18px;color:#ffffff;font-weight:600">Hi ${firstName},</p>
    <p style="margin:12px 0 0;font-size:15px;color:rgba(255,255,255,0.72);line-height:1.6">
      Your door code is ready. You're all set to check in on <strong style="color:#ffffff">${fmt(ci)}</strong>.
    </p>
  </td></tr>

  <!-- PIN block -->
  <tr><td style="padding:24px 32px">
    <div style="background:rgba(242,193,75,0.1);border:1px solid rgba(242,193,75,0.35);border-radius:12px;padding:24px;text-align:center">
      <div style="font-size:11px;color:#f2c14b;font-weight:700;text-transform:uppercase;letter-spacing:0.1em;margin-bottom:8px">Front Door Code</div>
      <div style="font-size:48px;font-weight:900;color:#f2c14b;letter-spacing:0.2em;font-family:monospace">${pin}</div>
      <div style="font-size:12px;color:rgba(255,255,255,0.5);margin-top:8px">Enter on the keypad at the front door</div>
    </div>
  </td></tr>

  <!-- Stay details -->
  <tr><td style="padding:0 32px 24px">
    <table width="100%" style="border-collapse:collapse">
      <tr>
        <td style="padding:10px 0;border-top:1px solid rgba(255,255,255,0.08)">
          <div style="font-size:11px;color:rgba(255,255,255,0.45);text-transform:uppercase;letter-spacing:0.08em">Check-In</div>
          <div style="font-size:14px;color:#ffffff;margin-top:3px;font-weight:500">${ciDisplay}</div>
        </td>
      </tr>
      <tr>
        <td style="padding:10px 0;border-top:1px solid rgba(255,255,255,0.08)">
          <div style="font-size:11px;color:rgba(255,255,255,0.45);text-transform:uppercase;letter-spacing:0.08em">Check-Out</div>
          <div style="font-size:14px;color:#ffffff;margin-top:3px;font-weight:500">${coDisplay}</div>
        </td>
      </tr>
      <tr>
        <td style="padding:10px 0;border-top:1px solid rgba(255,255,255,0.08)">
          <div style="font-size:11px;color:rgba(255,255,255,0.45);text-transform:uppercase;letter-spacing:0.08em">Stay</div>
          <div style="font-size:14px;color:#ffffff;margin-top:3px;font-weight:500">${nights} night${nights !== 1 ? 's' : ''}</div>
        </td>
      </tr>
    </table>
  </td></tr>

  <!-- Guest guide links -->
  <tr><td style="padding:0 32px 24px">
    <div style="font-size:11px;color:rgba(255,255,255,0.45);text-transform:uppercase;letter-spacing:0.08em;margin-bottom:12px">Guest Guide</div>
    <table width="100%" cellspacing="0" cellpadding="0"><tr>
      <td style="padding:0 6px 8px 0" width="50%">
        <a href="https://paradisesurfsidesc.com/guest/" style="display:block;background:rgba(255,255,255,0.07);border:1px solid rgba(255,255,255,0.14);border-radius:8px;padding:10px 12px;text-decoration:none;color:#ffffff;font-size:13px;font-weight:600">🏠 House Guide</a>
      </td>
      <td style="padding:0 0 8px 6px" width="50%">
        <a href="https://paradisesurfsidesc.com/guest/wifi.html" style="display:block;background:rgba(255,255,255,0.07);border:1px solid rgba(255,255,255,0.14);border-radius:8px;padding:10px 12px;text-decoration:none;color:#ffffff;font-size:13px;font-weight:600">📶 WiFi</a>
      </td>
    </tr><tr>
      <td style="padding:0 6px 0 0" width="50%">
        <a href="https://paradisesurfsidesc.com/guest/pool.html" style="display:block;background:rgba(255,255,255,0.07);border:1px solid rgba(255,255,255,0.14);border-radius:8px;padding:10px 12px;text-decoration:none;color:#ffffff;font-size:13px;font-weight:600">🏊 Pool</a>
      </td>
      <td style="padding:0 0 0 6px" width="50%">
        <a href="https://paradisesurfsidesc.com/guest/parking.html" style="display:block;background:rgba(255,255,255,0.07);border:1px solid rgba(255,255,255,0.14);border-radius:8px;padding:10px 12px;text-decoration:none;color:#ffffff;font-size:13px;font-weight:600">🚗 Parking</a>
      </td>
    </tr></table>
  </td></tr>

  <!-- Footer -->
  <tr><td style="padding:20px 32px;border-top:1px solid rgba(255,255,255,0.08);text-align:center">
    <p style="margin:0;font-size:13px;color:rgba(255,255,255,0.45)">Questions? Reply to this email or call/text <strong style="color:rgba(255,255,255,0.65)">404-406-8471</strong></p>
    <p style="margin:10px 0 0;font-size:13px;color:rgba(255,255,255,0.45)">David Taylor · Paradise · Surfside Beach, SC</p>
  </td></tr>

</table>
</td></tr>
</table>
</body>
</html>`;

  try {
    const r = await fetch('https://a.klaviyo.com/api/events/', {
      method: 'POST',
      headers: {
        'Authorization': `Klaviyo-API-Key ${env.KLAVIYO_KEY}`,
        'revision':      '2026-04-15',
        'Content-Type':  'application/json',
      },
      body: JSON.stringify({
        data: {
          type: 'event',
          attributes: {
            metric: { data: { type: 'metric', attributes: { name: 'Checkin Code Ready' } } },
            profile: {
              data: {
                type: 'profile',
                attributes: {
                  email:      to,
                  first_name: guest.split(' ')[0],
                  last_name:  guest.split(' ').slice(1).join(' ') || '',
                },
              },
            },
            properties: {
              pin,
              check_in_date:  ciDisplay,
              check_out_date: coDisplay,
              nights,
              ci_date:        ci,
              co_date:        co,
              guest_guide_url: 'https://paradisesurfsidesc.com/guest/',
              wifi_url:        'https://paradisesurfsidesc.com/guest/wifi.html',
              pool_url:        'https://paradisesurfsidesc.com/guest/pool.html',
              parking_url:    'https://paradisesurfsidesc.com/guest/parking.html',
            },
          },
        },
      }),
    });
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      return { ok: false, error: j?.errors?.[0]?.detail || `Klaviyo error ${r.status}` };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

// ── /api/weather ──────────────────────────────────────────────────────────────
function extractObsArray(j) {
  if (Array.isArray(j?.obs))          return j.obs;
  if (Array.isArray(j?.obs?.obs))     return j.obs.obs;
  if (Array.isArray(j?.observations)) return j.observations;
  if (Array.isArray(j?.data?.obs))    return j.data.obs;
  return null;
}

function getTempF(obs) {
  if (obs && !Array.isArray(obs) && typeof obs === 'object') {
    const tF = num(obs.temp_f) ?? num(obs.tempF) ?? num(obs.air_temp_f);
    if (tF !== null) return tF;
    const tC = num(obs.air_temperature) ?? num(obs.temp_c);
    if (tC !== null) return tC * 9 / 5 + 32;
  }
  if (Array.isArray(obs)) {
    const candidates = [7, 6, 8, 9, 5].map(i => num(obs[i])).filter(v => v !== null && v >= -40 && v <= 60);
    if (candidates.length) return candidates[0] * 9 / 5 + 32;
  }
  return null;
}

function getObsEpoch(obs, j) {
  if (Array.isArray(obs)) { const t = num(obs[0]); if (t !== null) return t; }
  if (obs && !Array.isArray(obs)) {
    const t = num(obs.time_epoch) ?? num(obs.epoch) ?? num(obs.timestamp) ?? num(obs.time);
    if (t !== null) return t;
  }
  return num(j?.time_epoch) ?? num(j?.timestamp) ?? null;
}

function getExtended(obs) {
  const msToMph = ms => ms !== null ? Math.round(ms * 2.23694 * 10) / 10 : null;
  const mbToInHg = mb => mb !== null ? Math.round(mb * 0.02953 * 1000) / 1000 : null;
  const mmToIn  = mm => mm !== null ? Math.round(mm * 0.03937 * 100) / 100 : null;
  const compass = ['N','NNE','NE','ENE','E','ESE','SE','SSE','S','SSW','SW','WSW','W','WNW','NW','NNW'];

  if (Array.isArray(obs)) {
    const windAvgMs   = num(obs[2]),  windGustMs = num(obs[3]), windDeg    = num(obs[4]);
    const pressureMb  = num(obs[6]),  humidity   = num(obs[8]), uv         = num(obs[10]);
    const solar       = num(obs[11]), rainMm     = num(obs[12]), rainDailyMm = num(obs[18]);
    const tempC       = num(obs[7]);
    let dew_f = null;
    if (tempC !== null && humidity !== null) {
      const lnRH = Math.log(Math.max(humidity, 1) / 100);
      const dewC = (243.04 * (lnRH + 17.625 * tempC / (243.04 + tempC))) /
                   (17.625 - (lnRH + 17.625 * tempC / (243.04 + tempC)));
      dew_f = Math.round(dewC * 9 / 5 + 32);
    }
    return {
      wind_mph:      msToMph(windAvgMs),
      wind_gust_mph: msToMph(windGustMs),
      wind_dir_deg:  windDeg,
      wind_dir:      windDeg !== null ? compass[Math.round(windDeg / 22.5) % 16] : null,
      humidity:      humidity !== null ? Math.round(humidity) : null,
      pressure_inhg: mbToInHg(pressureMb),
      rain_today_in: mmToIn(rainDailyMm ?? rainMm),
      dew_point_f:   dew_f,
      uv, solar,
    };
  }
  if (obs && typeof obs === 'object') {
    const windAvgMs   = num(obs.wind_avg)    ?? num(obs.wind_speed);
    const windGustMs  = num(obs.wind_gust);
    const windDeg     = num(obs.wind_direction);
    const pressureMb  = num(obs.station_pressure) ?? num(obs.pressure);
    const humidity    = num(obs.relative_humidity) ?? num(obs.humidity);
    const uv          = num(obs.uv);
    const solar       = num(obs.solar_radiation) ?? num(obs.solar);
    const rainDailyMm = num(obs.local_daily_rain_accumulated) ?? num(obs.rain_accumulated);
    const tempC       = num(obs.air_temperature) ?? num(obs.temp_c);
    let dew_f = null;
    if (tempC !== null && humidity !== null) {
      const lnRH = Math.log(Math.max(humidity, 1) / 100);
      const dewC = (243.04 * (lnRH + 17.625 * tempC / (243.04 + tempC))) /
                   (17.625 - (lnRH + 17.625 * tempC / (243.04 + tempC)));
      dew_f = Math.round(dewC * 9 / 5 + 32);
    }
    return {
      wind_mph:      msToMph(windAvgMs),
      wind_gust_mph: msToMph(windGustMs),
      wind_dir_deg:  windDeg,
      wind_dir:      windDeg !== null ? compass[Math.round(windDeg / 22.5) % 16] : null,
      humidity:      humidity !== null ? Math.round(humidity) : null,
      pressure_inhg: mbToInHg(pressureMb),
      rain_today_in: mmToIn(rainDailyMm),
      dew_point_f:   dew_f,
      uv, solar,
    };
  }
  return {};
}

function getCondition(uv, solar, rainIn, isNight) {
  if (rainIn > 0.01) return ['🌧️', 'Rain'];
  if (isNight)       return ['🌙', 'Clear (Night)'];
  if (uv >= 8)       return ['☀️',  'Very Sunny'];
  if (uv >= 3)       return ['☀️',  'Sunny'];
  if (solar < 50)    return ['☁️',  'Overcast'];
  if (solar < 250)   return ['⛅',  'Partly Cloudy'];
  return             ['☀️',  'Clear'];
}

async function fetchPoolTempFallback(env) {
  // Fallback using original app ID 90 path if the pool endpoint isn't used
  try {
    const tok = env.HUBITAT_TOKEN;
    if (!tok) return null;
    const base = hubBase(env);
    const d = await hubGet(base, '/devices/10', tok);
    const val = num(attr(d, 'temperature'));
    return val !== null ? Math.round(val * 10) / 10 : null;
  } catch { return null; }
}

async function handleWeather(env) {
  const token     = env.TEMPEST_TOKEN;
  const stationId = env.TEMPEST_STATION_ID || '204460';

  if (!token) return { ok: false, error: 'Missing TEMPEST_TOKEN secret' };

  const apiUrl = `https://swd.weatherflow.com/swd/rest/observations/station/${stationId}?token=${encodeURIComponent(token)}`;
  const [r, poolTempF] = await Promise.all([
    fetch(apiUrl, { cf: { cacheTtl: 0, cacheEverything: false } }),
    env.HUBITAT_TOKEN ? fetchPoolTempFallback(env) : Promise.resolve(null),
  ]);
  const j = await r.json();

  if (!r.ok) return { ok: false, error: 'Tempest API error', status: r.status };

  const obsArr = extractObsArray(j);
  if (!Array.isArray(obsArr) || obsArr.length === 0) return { ok: false, error: 'No observations found' };

  const obs    = obsArr[0];
  const tempF  = getTempF(obs);
  if (tempF === null) throw new Error('Could not determine temperature');

  const ext      = getExtended(obs);
  const isNight  = (ext.solar ?? 0) <= 5 && (ext.uv ?? 0) <= 0.2;
  const [icon, condition] = getCondition(ext.uv ?? 0, ext.solar ?? 0, ext.rain_today_in ?? 0, isNight);
  const obsEpoch    = getObsEpoch(obs, j);
  const updated_iso = obsEpoch !== null ? new Date(obsEpoch * 1000).toISOString() : new Date().toISOString();

  return {
    ok:          true,
    station_id:  Number(stationId),
    temp_f:      Math.round(tempF),
    pool_temp_f: poolTempF,
    condition, icon,
    night:       isNight,
    updated_iso,
    label:       'Live at Paradise · 714B S Ocean Blvd',
    source:      'tempest_station',
    ...ext,
  };
}

// ── /api/feedback ─────────────────────────────────────────────────────────────
async function handleFeedback(body, env) {
  let data;
  try { data = JSON.parse(body); } catch { return { ok: false, error: 'Invalid JSON' }; }

  // Append to feedback list in KV
  if (env.PM_BOOKINGS) {
    const raw = await env.PM_BOOKINGS.get('feedback').catch(() => null);
    const list = raw ? JSON.parse(raw) : [];
    list.push({ ...data, id: `fb_${Date.now()}` });
    await env.PM_BOOKINGS.put('feedback', JSON.stringify(list)).catch(() => {});
  }

  // Fire Klaviyo event for tracking/flow triggers
  if (env.KLAVIYO_KEY && data.email) {
    await fetch('https://a.klaviyo.com/api/events/', {
      method: 'POST',
      headers: {
        'Authorization': `Klaviyo-API-Key ${env.KLAVIYO_KEY}`,
        'revision':      '2026-04-15',
        'Content-Type':  'application/json',
      },
      body: JSON.stringify({
        data: {
          type: 'event',
          attributes: {
            metric: { data: { type: 'metric', attributes: { name: 'Stay Feedback Submitted' } } },
            profile: {
              data: {
                type: 'profile',
                attributes: {
                  email:      data.email,
                  first_name: (data.name || '').split(' ')[0] || '',
                  last_name:  (data.name || '').split(' ').slice(1).join(' ') || '',
                },
              },
            },
            properties: {
              rating:       data.rating,
              loved:        data.loved   || '',
              improve:      data.improve || '',
              checkout:     data.checkout || '',
              submitted:    data.submitted || new Date().toISOString(),
              review_url:   'https://search.google.com/local/writereview?placeid=ChIJEVKysONAAIkRKoSdCEXCYRY',
            },
          },
        },
      }),
    }).catch(() => {});
  }

  return { ok: true };
}

// ── Post-stay feedback request email ─────────────────────────────────────────
async function handleSendFeedbackRequest(booking, env) {
  if (!env.KLAVIYO_KEY || !booking.email) return;

  const firstName  = booking.guest.split(' ')[0];
  const feedbackUrl = `https://paradisesurfsidesc.com/guest/feedback.html`
    + `?name=${encodeURIComponent(booking.guest)}`
    + `&email=${encodeURIComponent(booking.email)}`
    + `&co=${encodeURIComponent(booking.co)}`;

  const fmt = d => {
    const [y, m, day] = d.split('-');
    const months = ['January','February','March','April','May','June','July','August','September','October','November','December'];
    return `${months[parseInt(m)-1]} ${parseInt(day)}, ${y}`;
  };

  await fetch('https://a.klaviyo.com/api/events/', {
    method: 'POST',
    headers: {
      'Authorization': `Klaviyo-API-Key ${env.KLAVIYO_KEY}`,
      'revision':      '2026-04-15',
      'Content-Type':  'application/json',
    },
    body: JSON.stringify({
      data: {
        type: 'event',
        attributes: {
          metric: { data: { type: 'metric', attributes: { name: 'Stay Completed' } } },
          profile: {
            data: {
              type: 'profile',
              attributes: {
                email:      booking.email,
                first_name: firstName,
                last_name:  booking.guest.split(' ').slice(1).join(' ') || '',
              },
            },
          },
          properties: {
            guest:          booking.guest,
            checkout_date:  fmt(booking.co),
            feedback_url:   feedbackUrl,
            review_url:     'https://search.google.com/local/writereview?placeid=ChIJEVKysONAAIkRKoSdCEXCYRY',
          },
        },
      },
    }),
  }).catch(() => {});
}

// ── Daily cron — noon EDT (16:00 UTC) ─────────────────────────────────────────
async function handleDailyCron(env) {
  if (!env.PM_BOOKINGS) return;

  const raw = await env.PM_BOOKINGS.get('bookings').catch(() => null);
  if (!raw) return;
  let bookings;
  try { bookings = JSON.parse(raw); } catch { return; }

  const now         = new Date();
  const todayStr    = now.toISOString().slice(0, 10);
  const tomorrow    = new Date(now.getTime() + 86400000);
  const tomorrowStr = tomorrow.toISOString().slice(0, 10);
  const yesterday   = new Date(now.getTime() - 86400000);
  const yesterdayStr = yesterday.toISOString().slice(0, 10);

  const base = hubBase(env);
  const tok  = env.HUBITAT_TOKEN;

  for (const b of bookings) {
    if (b.status === 'Cancelled') continue;

    const emailBody = b.email && b.pin ? JSON.stringify({
      to: b.email, guest: b.guest, pin: b.pin,
      ci: b.ci, co: b.co, ci_time: b.ci_time, co_time: b.co_time,
    }) : null;

    // Email day before check-in
    if (b.emailDayBefore !== false && b.ci === tomorrowStr && emailBody) {
      await handleSendEmail(emailBody, env).catch(() => {});
    }

    // Email day of check-in
    if (b.emailDayOf !== false && b.ci === todayStr && emailBody) {
      await handleSendEmail(emailBody, env).catch(() => {});
    }

    // Push lock code on check-in day
    if (b.ci === todayStr && b.slot && b.pin && tok) {
      const lbl = b.guest.split(' ')[0] + ' ' + b.ci.slice(5).replace('-', '');
      const label = lbl.length > 20 ? lbl.slice(0, 20) : lbl;
      await hubGet(base, `/devices/1/setCode/${b.slot},${b.pin},${label}`, tok).catch(() => {});
    }

    // Remove lock code on checkout day
    if (b.co === todayStr && b.slot && tok) {
      await hubGet(base, `/devices/1/deleteCode/${b.slot}`, tok).catch(() => {});
    }

    // Send feedback request the day after checkout
    if (b.co === yesterdayStr && b.email && b.status !== 'Completed') {
      await handleSendFeedbackRequest(b, env).catch(() => {});
    }
  }
}

// ── /api/analytics ────────────────────────────────────────────────────────────
// GA4 Property 522536797. Secrets: GA4_CLIENT_EMAIL, GA4_PRIVATE_KEY (PKCS8 PEM)
const GA4_PROPERTY = '522536797';

async function getGoogleToken(email, pemKey) {
  const now  = Math.floor(Date.now() / 1000);
  const b64u = obj => btoa(JSON.stringify(obj)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=/g,'');
  const hdr  = b64u({ alg:'RS256', typ:'JWT' });
  const pay  = b64u({
    iss: email, sub: email,
    scope: 'https://www.googleapis.com/auth/analytics.readonly',
    aud:   'https://oauth2.googleapis.com/token',
    iat:   now, exp: now + 3600,
  });
  const sigInput = `${hdr}.${pay}`;
  const pemBody  = pemKey.replace(/-----[^-]+-----/g,'').replace(/\s/g,'');
  const keyDer   = Uint8Array.from(atob(pemBody), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey(
    'pkcs8', keyDer.buffer, { name:'RSASSA-PKCS1-v1_5', hash:'SHA-256' }, false, ['sign']
  );
  const sig    = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(sigInput));
  const sigB64 = btoa(String.fromCharCode(...new Uint8Array(sig)))
    .replace(/\+/g,'-').replace(/\//g,'_').replace(/=/g,'');
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type':'application/x-www-form-urlencoded' },
    body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${sigInput}.${sigB64}`,
  });
  const d = await res.json();
  if (!d.access_token) throw new Error(d.error_description || d.error || 'Token exchange failed');
  return d.access_token;
}

async function ga4Post(token, url, body) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { Authorization:`Bearer ${token}`, 'Content-Type':'application/json' },
    body: JSON.stringify(body),
  });
  return r.ok ? r.json() : r.json().then(e => ({ _err: `GA4 ${r.status}: ${e?.error?.message || ''}` }));
}

function ga4Rows(report, dimNames, metricNames) {
  return (report?.rows || []).map(row => {
    const out = {};
    dimNames.forEach((d, i)    => { out[d] = row.dimensionValues?.[i]?.value ?? ''; });
    metricNames.forEach((m, i) => { out[m] = parseFloat(row.metricValues?.[i]?.value ?? '0') || 0; });
    return out;
  });
}

async function handleAnalytics(env) {
  if (!env.GA4_CLIENT_EMAIL || !env.GA4_PRIVATE_KEY) {
    return { ok: false, error: 'GA4_CLIENT_EMAIL and GA4_PRIVATE_KEY secrets required' };
  }
  const token = await getGoogleToken(env.GA4_CLIENT_EMAIL, env.GA4_PRIVATE_KEY);
  const base  = `https://analyticsdata.googleapis.com/v1beta/properties/${GA4_PROPERTY}`;

  const [summary, pages, channels, devices, realtime] = await Promise.all([
    ga4Post(token, `${base}:runReport`, {
      dateRanges: [
        { startDate:'7daysAgo',  endDate:'today', name:'7d' },
        { startDate:'30daysAgo', endDate:'today', name:'30d' },
        { startDate:'90daysAgo', endDate:'today', name:'90d' },
      ],
      metrics: [
        { name:'sessions' }, { name:'totalUsers' }, { name:'newUsers' },
        { name:'averageSessionDuration' }, { name:'bounceRate' }, { name:'screenPageViews' },
      ],
    }),
    ga4Post(token, `${base}:runReport`, {
      dateRanges: [{ startDate:'30daysAgo', endDate:'today' }],
      dimensions: [{ name:'pagePath' }, { name:'pageTitle' }],
      metrics:    [{ name:'sessions' }, { name:'screenPageViews' }],
      orderBys:   [{ metric:{ metricName:'sessions' }, desc:true }],
      limit: 8,
    }),
    ga4Post(token, `${base}:runReport`, {
      dateRanges: [{ startDate:'30daysAgo', endDate:'today' }],
      dimensions: [{ name:'sessionDefaultChannelGrouping' }],
      metrics:    [{ name:'sessions' }, { name:'totalUsers' }],
      orderBys:   [{ metric:{ metricName:'sessions' }, desc:true }],
    }),
    ga4Post(token, `${base}:runReport`, {
      dateRanges: [{ startDate:'30daysAgo', endDate:'today' }],
      dimensions: [{ name:'deviceCategory' }],
      metrics:    [{ name:'sessions' }],
      orderBys:   [{ metric:{ metricName:'sessions' }, desc:true }],
    }),
    ga4Post(token, `${base}:runRealtimeReport`, {
      metrics: [{ name:'activeUsers' }],
    }),
  ]);

  // Multi-dateRange summary: each row carries a 'dateRange' dimension value matching the name we set
  const metricKeys = ['sessions','totalUsers','newUsers','averageSessionDuration','bounceRate','screenPageViews'];
  const summaryMap = {};
  (summary?.rows || []).forEach(row => {
    const rangeName = row.dimensionValues?.[0]?.value; // "7d" | "30d" | "90d"
    if (!rangeName) return;
    const vals = {};
    metricKeys.forEach((k, i) => { vals[k] = parseFloat(row.metricValues?.[i]?.value ?? '0') || 0; });
    summaryMap[rangeName] = vals;
  });

  return {
    ok:       true,
    summary:  summaryMap,
    topPages: ga4Rows(pages,    ['pagePath','pageTitle'], ['sessions','screenPageViews']),
    channels: ga4Rows(channels, ['sessionDefaultChannelGrouping'], ['sessions','totalUsers']),
    devices:  ga4Rows(devices,  ['deviceCategory'], ['sessions']),
    realtime: { activeUsers: parseInt(realtime?.rows?.[0]?.metricValues?.[0]?.value ?? '0') || 0 },
  };
}

// ── Main handler ──────────────────────────────────────────────────────────────
export default {
  async scheduled(event, env) {
    await handleDailyCron(env);
  },

  async fetch(request, env) {
    const { pathname } = new URL(request.url);

    const ALLOWED_ORIGINS = new Set([
      'https://paradisesurfsidesc.github.io',
      'https://paradisesurfsidesc.com',
      'https://www.paradisesurfsidesc.com',
    ]);
    const origin     = request.headers.get('Origin') || '';
    const corsOrigin = ALLOWED_ORIGINS.has(origin) ? origin : 'https://paradisesurfsidesc.com';

    const cors = {
      'Access-Control-Allow-Origin':  corsOrigin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age':       '86400',
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    const json = (data, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
      });

    try {
      if (pathname === '/api/weather') {
        return json(await handleWeather(env));
      }

      if (pathname === '/api/pool') {
        if (!env.HUBITAT_TOKEN) return json({ ok: false, error: 'Missing HUBITAT_TOKEN' }, 500);
        return json(await handlePool(env));
      }

      if (pathname === '/api/ecobee') {
        if (!env.HUBITAT_TOKEN) return json({ ok: false, error: 'Missing HUBITAT_TOKEN' }, 500);
        return json(await handleEcobee(env));
      }

      if (pathname === '/api/service-visits') {
        if (!env.HUBITAT_TOKEN) return json({ ok: false, error: 'Missing HUBITAT_TOKEN' }, 500);
        return json(await handleServiceVisits(env));
      }

      if (pathname === '/api/rain-history') {
        if (!env.TEMPEST_TOKEN) return json({ ok: false, error: 'Missing TEMPEST_TOKEN' }, 500);
        return json(await handleRainHistory(env.TEMPEST_STATION_ID || '204460', env.TEMPEST_TOKEN));
      }

      if (pathname === '/api/pm-bookings') {
        if (!env.PM_BOOKINGS) return json({ ok: false, error: 'KV not configured' }, 500);
        if (request.method === 'GET')  return json(await handlePmBookingsGet(env));
        if (request.method === 'POST') return json(await handlePmBookingsPut(await request.text(), env));
        return json({ ok: false, error: 'Method not allowed' }, 405);
      }

      if (pathname === '/api/lock-codes') {
        if (!env.HUBITAT_TOKEN) return json({ ok: false, error: 'Missing HUBITAT_TOKEN' }, 500);
        return json(await handleLockCodes(env));
      }

      if (pathname === '/api/command') {
        if (request.method !== 'POST') return json({ ok: false, error: 'POST required' }, 405);
        if (!env.HUBITAT_TOKEN) return json({ ok: false, error: 'Missing HUBITAT_TOKEN' }, 500);
        return json(await handleCommand(await request.text(), env));
      }

      if (pathname === '/api/send-email') {
        if (request.method !== 'POST') return json({ ok: false, error: 'POST required' }, 405);
        if (!env.KLAVIYO_KEY) return json({ ok: false, error: 'Missing KLAVIYO_KEY' }, 500);
        return json(await handleSendEmail(await request.text(), env));
      }

      if (pathname === '/api/feedback') {
        if (request.method !== 'POST') return json({ ok: false, error: 'POST required' }, 405);
        return json(await handleFeedback(await request.text(), env));
      }

      if (pathname === '/api/analytics') {
        return json(await handleAnalytics(env));
      }

      return json({ ok: false, error: 'Not found' }, 404);

    } catch (err) {
      return json({ ok: false, error: String(err?.message || err) }, 500);
    }
  },
};
