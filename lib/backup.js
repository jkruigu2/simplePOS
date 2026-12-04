// Sending backups (email through Resend, Google Drive through the user's own Google login) and working out when the next automatic backup is due.
// No extra packages: only Node's own fetch and crypto. `fetchFn` can be replaced in tests.
const GAUTH = 'https://accounts.google.com/o/oauth2/v2/auth', GTOKEN = 'https://oauth2.googleapis.com/token', GAPI = 'https://www.googleapis.com/drive/v3', GUP = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER_NAME = 'Kamau POS backups';

const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const validTz = tz => { try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch (e) { return false; } };
function localParts(ts, tz) {
  const p = {}; new Intl.DateTimeFormat('en-GB', { timeZone: tz, hourCycle: 'h23', hour: '2-digit', minute: '2-digit', weekday: 'short' }).formatToParts(new Date(ts)).forEach(x => { p[x.type] = x.value; });
  return { hour: +p.hour, minute: +p.minute, weekday: p.weekday };
}
// The next moment (in the company's own time zone) at the chosen hour, on every day or on the chosen weekday. Always after `from`.
function nextRun(from, auto) {
  const tz = validTz(auto.tz) ? auto.tz : 'UTC', hour = Math.min(23, Math.max(0, +auto.hour || 0)), day = WD.includes(auto.day) ? auto.day : 'Mon', step = 15 * 60000;
  let t = Math.floor(from / step) * step + step;
  for (let i = 0; i < 4 * 24 * 8 + 8; i++, t += step) {
    const p = localParts(t, tz);
    if (p.hour === hour && p.minute < 15 && (auto.freq !== 'weekly' || p.weekday === day)) return t;
  }
  return from + 864e5;
}

async function sendEmail(o, fetchFn = fetch) {   // o: key, from, to, subject, text, filename, content (string)
  const r = await fetchFn('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: 'Bearer ' + o.key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: o.from, to: [o.to], subject: o.subject, text: o.text, attachments: [{ filename: o.filename, content: Buffer.from(o.content, 'utf8').toString('base64') }] }) });
  if (!r.ok) { let m = ''; try { m = (await r.json()).message || ''; } catch (e) {} throw new Error('The email service refused it (' + r.status + ')' + (m ? ': ' + m : '')); }
  return true;
}

const googleAuthUrl = o => GAUTH + '?' + new URLSearchParams({ client_id: o.clientId, redirect_uri: o.redirect, response_type: 'code', scope: 'https://www.googleapis.com/auth/drive.file', access_type: 'offline', prompt: 'consent', state: o.state }).toString();
async function googleToken(params, fetchFn) {
  const r = await fetchFn(GTOKEN, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params).toString() });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Google refused it' + (j.error_description ? ': ' + j.error_description : j.error ? ': ' + j.error : ''));
  return j;
}
const googleExchange = (o, fetchFn = fetch) => googleToken({ code: o.code, client_id: o.clientId, client_secret: o.secret, redirect_uri: o.redirect, grant_type: 'authorization_code' }, fetchFn);
async function googleAccess(o, fetchFn = fetch) { return (await googleToken({ refresh_token: o.refresh, client_id: o.clientId, client_secret: o.secret, grant_type: 'refresh_token' }, fetchFn)).access_token; }
const gj = async (r, what) => { const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error('Google Drive: ' + what + ' failed (' + r.status + ')' + (j.error && j.error.message ? ': ' + j.error.message : '')); return j; };
async function driveEnsureFolder(o, fetchFn = fetch) {   // the app only sees files it made itself, so this finds or creates its own folder
  const H = { Authorization: 'Bearer ' + o.access };
  if (o.folderId) { const r = await fetchFn(GAPI + '/files/' + o.folderId + '?fields=id,trashed', { headers: H }); if (r.ok) { const j = await r.json(); if (!j.trashed) return o.folderId; } }
  const q = encodeURIComponent("name='" + FOLDER_NAME + "' and mimeType='application/vnd.google-apps.folder' and trashed=false");
  const l = await gj(await fetchFn(GAPI + '/files?q=' + q + '&fields=files(id)&pageSize=1', { headers: H }), 'looking for the folder');
  if (l.files && l.files[0]) return l.files[0].id;
  return (await gj(await fetchFn(GAPI + '/files?fields=id', { method: 'POST', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' }) }), 'creating the folder')).id;
}
async function driveUpload(o, fetchFn = fetch) {   // o: access, folderId, filename, content
  const b = 'pos' + Date.now().toString(36), meta = JSON.stringify({ name: o.filename, parents: [o.folderId], mimeType: 'application/json' });
  const body = Buffer.concat([Buffer.from('--' + b + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + meta + '\r\n--' + b + '\r\nContent-Type: application/json\r\n\r\n', 'utf8'), Buffer.from(o.content, 'utf8'), Buffer.from('\r\n--' + b + '--', 'utf8')]);
  return gj(await fetchFn(GUP + '/files?uploadType=multipart&fields=id,name', { method: 'POST', headers: { Authorization: 'Bearer ' + o.access, 'Content-Type': 'multipart/related; boundary=' + b }, body }), 'uploading the backup');
}
async function driveTrim(o, fetchFn = fetch) {   // keep only the newest `keep` backups in the folder
  const H = { Authorization: 'Bearer ' + o.access }, q = encodeURIComponent("'" + o.folderId + "' in parents and trashed=false and name contains 'pos-backup'");
  const l = await gj(await fetchFn(GAPI + '/files?q=' + q + '&orderBy=createdTime%20desc&pageSize=200&fields=files(id,name)', { headers: H }), 'listing old backups');
  const old = (l.files || []).slice(o.keep); let n = 0;
  for (const f of old) { const r = await fetchFn(GAPI + '/files/' + f.id, { method: 'DELETE', headers: H }); if (r.ok || r.status === 404) n++; }
  return n;
}
async function googleRevoke(token, fetchFn = fetch) { try { await fetchFn('https://oauth2.googleapis.com/revoke?token=' + encodeURIComponent(token), { method: 'POST' }); } catch (e) {} }
module.exports = { nextRun, validTz, sendEmail, googleAuthUrl, googleExchange, googleAccess, driveEnsureFolder, driveUpload, driveTrim, googleRevoke, FOLDER_NAME };
