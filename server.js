import 'dotenv/config';
import express from 'express';
import Database from 'better-sqlite3';
import nodemailer from 'nodemailer';
import cron from 'node-cron';
import crypto from 'node:crypto';
import rateLimit from 'express-rate-limit';

const PORT = Number(process.env.PORT || 3000);
const BASE_URL = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const MAX_MESSAGE = 2000;
const MAX_NAME = 40;
const MAX_YEARS_AHEAD = 50;
const PENDING_TTL_DAYS = 7;

// Song providers: allowed host -> oEmbed endpoint (null = link only, no artwork)
const PROVIDERS = {
  'open.spotify.com': (u) => `https://open.spotify.com/oembed?url=${encodeURIComponent(u)}`,
  'www.youtube.com': (u) => `https://www.youtube.com/oembed?url=${encodeURIComponent(u)}&format=json`,
  'youtube.com': (u) => `https://www.youtube.com/oembed?url=${encodeURIComponent(u)}&format=json`,
  'youtu.be': (u) => `https://www.youtube.com/oembed?url=${encodeURIComponent(u)}&format=json`,
  'soundcloud.com': (u) => `https://soundcloud.com/oembed?format=json&url=${encodeURIComponent(u)}`,
  'music.apple.com': null,
  'bandcamp.com': null
};

// ---------- Database ----------
const db = new Database(process.env.DB_PATH || 'capsules-cards.db');
db.pragma('journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS letters (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    email        TEXT NOT NULL,
    to_name      TEXT NOT NULL,
    from_name    TEXT,
    body         TEXT NOT NULL,
    song_url     TEXT,
    song_title   TEXT,
    song_artist  TEXT,
    song_thumb   TEXT,
    send_on      TEXT NOT NULL,           -- YYYY-MM-DD (UTC)
    token_hash   TEXT NOT NULL UNIQUE,    -- sha256 of token; raw token only lives in email links
    status       TEXT NOT NULL DEFAULT 'pending', -- pending | scheduled | sending | sent | cancelled
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    sent_at      TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_letters_due ON letters(status, send_on);
`);

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

const stmt = {
  insert: db.prepare(`INSERT INTO letters (email, to_name, from_name, body, song_url, song_title, song_artist, song_thumb, send_on, token_hash)
                      VALUES (@email, @to_name, @from_name, @body, @song_url, @song_title, @song_artist, @song_thumb, @send_on, @token_hash)`),
  byHash: db.prepare(`SELECT * FROM letters WHERE token_hash = ?`),
  confirm: db.prepare(`UPDATE letters SET status = 'scheduled' WHERE id = ? AND status = 'pending'`),
  cancel: db.prepare(`UPDATE letters SET status = 'cancelled' WHERE id = ? AND status IN ('pending','scheduled')`),
  due: db.prepare(`SELECT * FROM letters WHERE status = 'scheduled' AND send_on <= ?`),
  claim: db.prepare(`UPDATE letters SET status = 'sending' WHERE id = ? AND status = 'scheduled'`),
  release: db.prepare(`UPDATE letters SET status = 'scheduled' WHERE id = ?`),
  markSent: db.prepare(`UPDATE letters SET status = 'sent', sent_at = datetime('now') WHERE id = ?`),
  purgePending: db.prepare(`DELETE FROM letters WHERE status = 'pending' AND created_at < datetime('now', ?)`)
};

// ---------- Helpers ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const todayUTC = () => new Date().toISOString().slice(0, 10);

// Fetch title, artist, artwork via oEmbed. Failure is non-fatal.
async function songMetadata(url) {
  const host = new URL(url).hostname;
  const build = PROVIDERS[host];
  if (!build) return {};
  try {
    const res = await fetch(build(url), { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return {};
    const data = await res.json();
    const thumb = typeof data.thumbnail_url === 'string' && data.thumbnail_url.startsWith('https://')
      ? data.thumbnail_url : null;
    return {
      song_title: String(data.title || '').slice(0, 200) || null,
      song_artist: String(data.author_name || '').slice(0, 200) || null,
      song_thumb: thumb
    };
  } catch {
    return {};
  }
}

function parseSong(raw) {
  let u;
  try { u = new URL(raw); } catch { return { error: 'Song link is not a valid URL.' }; }
  if (u.protocol !== 'https:' || !(u.hostname in PROVIDERS))
    return { error: 'Use a Spotify, YouTube, SoundCloud, Apple Music, or Bandcamp link.' };
  return { url: u.toString() };
}

// One card renderer for the email, the confirm page, and the live preview logic.
// Inline styles only, so it survives email clients. Every user value is escaped.
function renderCardHtml(letter) {
  const song = letter.song_url
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #dde1ea;margin-top:18px;">
         <tr>
           <td style="padding-top:14px;width:64px;">
             ${letter.song_thumb
               ? `<img src="${esc(letter.song_thumb)}" width="56" height="56" alt="" style="display:block;border-radius:8px;">`
               : `<div style="width:56px;height:56px;border-radius:8px;background:#e5e8f0;"></div>`}
           </td>
           <td style="padding-top:14px;font-family:Arial,Helvetica,sans-serif;">
             <a href="${esc(letter.song_url)}" style="color:#1d2330;font-weight:bold;text-decoration:none;">${esc(letter.song_title || letter.song_url)}</a>
             ${letter.song_artist ? `<div style="font-size:14px;color:#6b7385;margin-top:2px;">${esc(letter.song_artist)}</div>` : ''}
           </td>
         </tr>
       </table>`
    : '';

  return `
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;margin:0 auto;background:#ffffff;border-radius:18px;box-shadow:0 6px 24px rgba(20,30,60,.08);">
    <tr><td style="padding:22px;">
      <span style="display:inline-block;background:#e4ecff;color:#2f5bea;font:bold 12px Arial,sans-serif;padding:5px 12px;border-radius:999px;letter-spacing:.03em;">TO: ${esc(letter.to_name).toUpperCase()}</span>
      <div style="font-family:'Caveat','Segoe Script','Bradley Hand',cursive;font-size:26px;line-height:1.3;color:#1d2330;margin:14px 0 6px;white-space:pre-wrap;">&ldquo;${esc(letter.body)}&rdquo;</div>
      ${letter.from_name ? `<div style="font:14px Arial,sans-serif;color:#6b7385;">From ${esc(letter.from_name)}</div>` : ''}
      ${song}
    </td></tr>
  </table>`;
}

function renderPage(title, msg, cardHtml = '') {
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<body style="margin:0;padding:24px 16px;background:#f6f7fb;font-family:system-ui,sans-serif;color:#1d2330;">
  <h1 style="font-size:22px;text-align:center;margin:24px 0 8px;">${esc(title)}</h1>
  <p style="text-align:center;color:#6b7385;margin:0 0 24px;">${esc(msg)}</p>
  ${cardHtml}
</body>`;
}

// ---------- Mail ----------
const transport = nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: Number(process.env.SMTP_PORT || 587),
  secure: Number(process.env.SMTP_PORT) === 465,
  auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
});
const FROM = process.env.MAIL_FROM;

function sendConfirmation(letter, token) {
  const confirmUrl = `${BASE_URL}/api/letters/confirm/${token}`;
  const cancelUrl = `${BASE_URL}/api/letters/cancel/${token}`;
  return transport.sendMail({
    from: FROM,
    to: letter.email,
    subject: 'Confirm your time capsule letter',
    text: `Confirm your letter to open on ${letter.send_on}:\n${confirmUrl}\n\nTo cancel instead: ${cancelUrl}\n\nIf you did not request this, ignore this email.`,
    html: `<div style="background:#f6f7fb;padding:24px 12px;font-family:Arial,sans-serif;">
             <p style="text-align:center;color:#1d2330;">Confirm your letter to open on <strong>${esc(letter.send_on)}</strong>.</p>
             <p style="text-align:center;"><a href="${esc(confirmUrl)}" style="display:inline-block;background:#2f5bea;color:#fff;padding:12px 20px;border-radius:10px;text-decoration:none;font-weight:bold;">Confirm my time capsule</a></p>
             ${renderCardHtml(letter)}
             <p style="text-align:center;font-size:13px;color:#6b7385;margin-top:20px;">Changed your mind? <a href="${esc(cancelUrl)}">Cancel this letter</a>. If you did not request this, ignore this email.</p>
           </div>`
  });
}

function sendLetter(letter) {
  return transport.sendMail({
    from: FROM,
    to: letter.email,
    subject: 'A letter from your past self',
    text: `To: ${letter.to_name}\n\n${letter.body}${letter.song_url ? `\n\nYour song: ${letter.song_url}` : ''}`,
    html: `<div style="background:#f6f7fb;padding:24px 12px;">${renderCardHtml(letter)}</div>`
  });
}

// ---------- App ----------
const app = express();
app.use(express.json({ limit: '20kb' }));
app.use(express.static('public'));

const createLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, limit: 5,
  standardHeaders: 'draft-7', legacyHeaders: false,
  message: { error: 'Too many letters from this address. Try again later.' }
});
const infoLimiter = rateLimit({ windowMs: 60 * 1000, limit: 30, standardHeaders: 'draft-7', legacyHeaders: false });

// Lets the form show the real song title and artwork as the user types.
app.get('/api/song-info', infoLimiter, async (req, res) => {
  const song = parseSong(String(req.query.url || ''));
  if (song.error) return res.status(400).json({ error: song.error });
  res.json(await songMetadata(song.url));
});

function validateInput({ email, to_name, from_name, body, song_url, send_on }) {
  if (typeof email !== 'string' || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
    return 'Enter a valid email address.';
  if (typeof to_name !== 'string' || !to_name.trim() || to_name.length > MAX_NAME)
    return `Who is this for? (max ${MAX_NAME} characters).`;
  if (from_name != null && (typeof from_name !== 'string' || from_name.length > MAX_NAME))
    return `Name is too long (max ${MAX_NAME} characters).`;
  if (typeof body !== 'string' || !body.trim() || body.length > MAX_MESSAGE)
    return `Your letter is required (max ${MAX_MESSAGE} characters).`;
  if (song_url) {
    const song = parseSong(song_url);
    if (song.error) return song.error;
  }
  if (typeof send_on !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(send_on) || isNaN(Date.parse(send_on)))
    return 'Pick a valid delivery date.';
  const max = new Date();
  max.setUTCFullYear(max.getUTCFullYear() + MAX_YEARS_AHEAD);
  if (send_on <= todayUTC()) return 'Delivery date must be at least tomorrow.';
  if (send_on > max.toISOString().slice(0, 10)) return `Delivery date must be within ${MAX_YEARS_AHEAD} years.`;
  return null;
}

app.post('/api/letters', createLimiter, async (req, res) => {
  const { email, to_name, from_name, body, song_url, send_on, website } = req.body || {};
  if (website) return res.status(201).json({ message: 'Check your email to confirm.' }); // honeypot
  const error = validateInput({ email, to_name, from_name, body, song_url, send_on });
  if (error) return res.status(400).json({ error });

  const token = crypto.randomBytes(32).toString('hex');
  const meta = song_url ? await songMetadata(parseSong(song_url).url) : {};
  const letter = {
    email: email.trim().toLowerCase(),
    to_name: to_name.trim(),
    from_name: from_name?.trim() || null,
    body: body.trim(),
    song_url: song_url ? parseSong(song_url).url : null,
    song_title: meta.song_title ?? null,
    song_artist: meta.song_artist ?? null,
    song_thumb: meta.song_thumb ?? null,
    send_on,
    token_hash: sha(token)
  };

  try {
    stmt.insert.run(letter);
    await sendConfirmation(letter, token);
    res.status(201).json({ message: 'Check your email to confirm. Your letter is not scheduled until you do.' });
  } catch (err) {
    console.error('create failed:', err);
    res.status(500).json({ error: 'Could not save your letter. Please try again.' });
  }
});

// Only the token holder can view a letter. No listing, no browse routes exist.
app.get('/api/letters/confirm/:token', (req, res) => {
  const row = stmt.byHash.get(sha(req.params.token));
  if (!row) return res.status(404).send(renderPage('Link not found', 'This link is invalid or has expired.'));
  if (row.status === 'pending') stmt.confirm.run(row.id);
  const cur = stmt.byHash.get(sha(req.params.token));
  if (cur.status === 'cancelled')
    return res.status(410).send(renderPage('Letter cancelled', 'This letter will not be sent.'));
  const note = cur.status === 'scheduled' || cur.status === 'sending'
    ? `Scheduled. It will be delivered on ${cur.send_on}.`
    : `Current status: ${cur.status}.`;
  res.send(renderPage('Letter scheduled', note, renderCardHtml(cur)));
});

app.get('/api/letters/cancel/:token', (req, res) => {
  const row = stmt.byHash.get(sha(req.params.token));
  if (!row) return res.status(404).send(renderPage('Link not found', 'This link is invalid or has expired.'));
  if (['pending', 'scheduled'].includes(row.status)) stmt.cancel.run(row.id);
  if (row.status === 'sent')
    return res.status(409).send(renderPage('Already delivered', 'This letter was already sent and cannot be cancelled.'));
  res.send(renderPage('Letter cancelled', 'Your letter will not be sent.'));
});

// ---------- Scheduler ----------
let running = false;
async function deliverDueLetters() {
  if (running) return;
  running = true;
  try {
    const info = stmt.purgePending.run(`-${PENDING_TTL_DAYS} days`);
    if (info.changes) console.log(`purged ${info.changes} unconfirmed letters`);
    for (const letter of stmt.due.all(todayUTC())) {
      if (stmt.claim.run(letter.id).changes !== 1) continue;
      try {
        await sendLetter(letter);
        stmt.markSent.run(letter.id);
        console.log(`sent letter ${letter.id}`);
      } catch (err) {
        stmt.release.run(letter.id);
        console.error(`send failed for letter ${letter.id}:`, err.message);
      }
    }
  } finally {
    running = false;
  }
}
cron.schedule('*/5 * * * *', deliverDueLetters);

app.listen(PORT, () => console.log(`Time capsule running at ${BASE_URL}`));
