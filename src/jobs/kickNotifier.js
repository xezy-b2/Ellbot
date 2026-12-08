import GuildConfig from '../models/GuildConfig.js';
import { EmbedBuilder } from 'discord.js';
import axios from 'axios';
import fs from 'fs/promises';
import path from 'path';
import { DATA_DIR } from '../paths.js';
import { reportError } from '../utils/alerts.js';

/**
 * Annonces des lives Kick, sur le modèle du notificateur Twitch.
 *
 * Deux façons d'interroger Kick :
 *  1. API officielle (api.kick.com/public/v1) si KICK_CLIENT_ID et KICK_CLIENT_SECRET sont
 *     définis — fiable, c'est la méthode recommandée (appli gratuite sur kick.com/settings/developer).
 *  2. Sinon, l'API interne du site (kick.com/api/v2). Elle fonctionne parfois mais Cloudflare
 *     bloque souvent les serveurs (Railway compris) : dans ce cas le bot le signale dans les logs.
 */

const LOG = (...a) => console.log('[KICK]', ...a);

const API = 'https://api.kick.com/public/v1';
const CACHE_FILE = path.join(DATA_DIR, 'kick_cache.json');
const LIMIT_FILE = path.join(DATA_DIR, 'kick_limits.json');
const HTTP_TIMEOUT = 15000;
const BATCH = 50; // l'API accepte 50 slugs par requête
const MAX_NOTIFICATIONS_PER_DAY = 5;
export const KICK_GREEN = '#53FC18';
export const SLUG_RE = /^[a-z0-9_-]{2,30}$/;

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
  Accept: 'application/json',
};

let token = { value: null, expiresAt: 0 };
let limits = {};
let streamCache = {};
let isRunning = false;
let runningSince = 0;
let warnedBlocked = false;

// ─── Utilitaires ──────────────────────────────────────────────────────────────

/** "https://kick.com/Pseudo" / "@Pseudo" / "pseudo" → "pseudo" (ou '' si invalide) */
export function normalizeKickSlug(input) {
  const s = String(input || '').trim().toLowerCase()
    .replace(/^(https?:\/\/)?(www\.)?kick\.com\//, '')
    .replace(/^@/, '')
    .replace(/[/?#].*$/, '');
  return SLUG_RE.test(s) ? s : '';
}

async function loadData(file) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (e) { if (e.code !== 'ENOENT') LOG(`Lecture ${file} : ${e.message}`); return {}; }
}
async function saveData(file, data) {
  try { await fs.writeFile(file, JSON.stringify(data, null, 2), 'utf8'); }
  catch (e) { LOG(`Écriture ${file} : ${e.message}`); }
}

function canNotify(slug) {
  const today = new Date().toISOString().slice(0, 10);
  if (!limits[slug] || limits[slug].date !== today) limits[slug] = { count: 0, date: today };
  if (limits[slug].count >= MAX_NOTIFICATIONS_PER_DAY) {
    LOG(`Limite atteinte pour '${slug}' (${limits[slug].count}/${MAX_NOTIFICATIONS_PER_DAY}).`);
    return false;
  }
  return true;
}

const fillVars = (text, s) => String(text || '')
  .replaceAll('{streamer}', s.name)
  .replaceAll('{title}', s.title || '')
  .replaceAll('{category}', s.category || '');

// ─── Accès à Kick ─────────────────────────────────────────────────────────────

const hasCredentials = () => !!(process.env.KICK_CLIENT_ID && process.env.KICK_CLIENT_SECRET);

async function getToken() {
  if (token.value && token.expiresAt > Date.now()) return token.value;
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: process.env.KICK_CLIENT_ID,
    client_secret: process.env.KICK_CLIENT_SECRET,
  });
  const { data } = await axios.post('https://id.kick.com/oauth/token', body.toString(), {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    timeout: HTTP_TIMEOUT,
  });
  token = { value: data.access_token, expiresAt: Date.now() + ((data.expires_in || 3600) - 300) * 1000 };
  LOG('Nouveau token Kick récupéré.');
  return token.value;
}

async function apiGet(endpoint, params) {
  const t = await getToken();
  const { data } = await axios.get(`${API}/${endpoint}`, {
    params,
    paramsSerializer: { indexes: null }, // slug=a&slug=b (et non slug[]=a)
    headers: { Authorization: `Bearer ${t}`, Accept: 'application/json' },
    timeout: HTTP_TIMEOUT,
  });
  return data?.data || [];
}

/** Une miniature peut être une URL ou un objet { url } / { src } selon l'API */
export function pickThumb(t) {
  const u = typeof t === 'string' ? t : (t?.url || t?.src || '');
  return /^https?:\/\//.test(u) ? u : '';
}

/**
 * Format commun renvoyé par les deux méthodes :
 * { slug, name, live, streamKey, title, category, viewers, thumbnail, avatar, startedAt }
 */
export function fromOfficial(channel, user) {
  const st = channel?.stream || {};
  return {
    slug: String(channel.slug || '').toLowerCase(),
    name: user?.name || channel.slug,
    live: !!st.is_live,
    // l'API officielle ne donne pas d'id de live : l'heure de début l'identifie de façon unique
    streamKey: st.is_live ? String(st.start_time || '') : '',
    title: channel.stream_title || '',
    category: channel.category?.name || '',
    viewers: Number(st.viewer_count) || 0,
    thumbnail: pickThumb(st.thumbnail),
    avatar: user?.profile_picture || '',
    startedAt: st.start_time || null,
  };
}

export function fromWebsite(slug, ch) {
  const ls = ch?.livestream || null;
  return {
    slug,
    name: ch?.user?.username || slug,
    live: !!(ls && (ls.is_live ?? true)),
    streamKey: ls ? String(ls.id ?? ls.created_at ?? '') : '',
    title: ls?.session_title || '',
    category: ls?.categories?.[0]?.name || '',
    viewers: Number(ls?.viewer_count) || 0,
    thumbnail: pickThumb(ls?.thumbnail),
    avatar: ch?.user?.profile_pic || '',
    startedAt: ls?.start_time || ls?.created_at || null,
  };
}

async function fetchOfficial(slugs) {
  const out = new Map();
  for (let i = 0; i < slugs.length; i += BATCH) {
    const channels = await apiGet('channels', { slug: slugs.slice(i, i + BATCH) });
    // Les photos de profil sont dans /users (une requête pour tout le lot)
    const ids = channels.map(c => c.broadcaster_user_id).filter(Boolean);
    const users = ids.length ? await apiGet('users', { id: ids }).catch(() => []) : [];
    const byId = new Map(users.map(u => [String(u.user_id), u]));
    // La miniature est souvent absente de /channels : on la prend dans /livestreams pour les chaînes en live
    const liveIds = channels.filter(c => c.stream?.is_live).map(c => c.broadcaster_user_id).filter(Boolean);
    const streams = liveIds.length ? await apiGet('livestreams', { broadcaster_user_id: liveIds, limit: 100 }).catch(() => []) : [];
    const streamById = new Map(streams.map(l => [String(l.broadcaster_user_id), l]));
    for (const c of channels) {
      const s = fromOfficial(c, byId.get(String(c.broadcaster_user_id)));
      const l = streamById.get(String(c.broadcaster_user_id));
      s.thumbnail = pickThumb(s.thumbnail) || pickThumb(l?.thumbnail) || pickThumb(c.banner_picture);
      if (s.live && !s.thumbnail) LOG(`Pas de miniature pour '${s.slug}' (channels: ${JSON.stringify(c.stream?.thumbnail ?? null)}, livestreams: ${JSON.stringify(l?.thumbnail ?? null)})`);
      out.set(s.slug, s);
    }
  }
  return out;
}

async function fetchWebsite(slugs) {
  const out = new Map();
  for (const slug of slugs) {
    try {
      const { data } = await axios.get(`https://kick.com/api/v2/channels/${encodeURIComponent(slug)}`, {
        headers: BROWSER_HEADERS, timeout: HTTP_TIMEOUT,
      });
      out.set(slug, fromWebsite(slug, data));
    } catch (e) {
      const status = e.response?.status;
      if (status === 403 || status === 429) {
        if (!warnedBlocked) {
          warnedBlocked = true;
          LOG('Kick bloque les requêtes de ce serveur. Ajoute KICK_CLIENT_ID et KICK_CLIENT_SECRET (gratuit sur kick.com/settings/developer) pour utiliser l\'API officielle.');
          reportError('Kick', new Error('Kick bloque le serveur : ajoute KICK_CLIENT_ID et KICK_CLIENT_SECRET dans Railway.'));
        }
        break; // inutile d'insister pour les autres streamers
      }
      if (status !== 404) LOG(`Erreur pour '${slug}' : ${status || e.message}`);
    }
  }
  return out;
}

export async function fetchKickChannels(slugs) {
  if (!slugs.length) return new Map();
  return hasCredentials() ? fetchOfficial(slugs) : fetchWebsite(slugs);
}

// ─── Message Discord ──────────────────────────────────────────────────────────

const validDate = (v) => { const d = v ? new Date(v) : new Date(); return Number.isNaN(d.getTime()) ? new Date() : d; };

export function buildKickEmbed(s, block, { test = false } = {}) {
  const color = /^#[0-9a-fA-F]{6}$/.test(block?.embedColor || '') ? block.embedColor : KICK_GREEN;
  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle(`🟢 ${s.name} est en direct sur Kick !${test ? ' (TEST)' : ''}`)
    .setURL(`https://kick.com/${s.slug}`)
    .setDescription(`**${s.title || 'Sans titre'}**`)
    .addFields(
      { name: 'Catégorie', value: s.category || 'Non spécifiée', inline: true },
      { name: 'Spectateurs', value: String(s.viewers ?? 0), inline: true },
    )
    .setFooter({ text: 'Kick' })
    .setTimestamp(validDate(s.startedAt));
  if (s.avatar) embed.setThumbnail(s.avatar);
  // anti-cache seulement si l'URL n'a pas déjà de paramètres (une URL signée deviendrait invalide)
  if (s.thumbnail) embed.setImage(s.thumbnail.includes('?') ? s.thumbnail : `${s.thumbnail}?t=${Date.now()}`);
  return embed;
}

function buildContent(block, s, { test = false } = {}) {
  let content = block.pingEveryone && !test ? '@everyone' : '';
  const msg = fillVars(block.message, s).trim();
  if (msg) content += (content ? '\n' : '') + msg;
  return content;
}

async function announce(client, gc, s) {
  const block = gc.social.kick;
  const channel = await client.channels.fetch(block.channelId).catch(() => null);
  if (!channel?.isTextBased?.()) { LOG(`Salon introuvable pour la guilde ${gc.guildId}`); return false; }
  const content = buildContent(block, s);
  try {
    await channel.send({
      content: content || undefined,
      embeds: [buildKickEmbed(s, block)],
      allowedMentions: { parse: ['roles', 'users', ...(block.pingEveryone ? ['everyone'] : [])] },
    });
    LOG(`Notification envoyée → guilde ${gc.guildId} pour '${s.slug}'`);
    return true;
  } catch (e) {
    LOG(`Erreur d'envoi → guilde ${gc.guildId} : ${e.message}`);
    return false;
  }
}

// ─── Boucle principale ────────────────────────────────────────────────────────

async function checkKick(client) {
  if (isRunning && Date.now() - runningSince < 5 * 60 * 1000) return;
  isRunning = true;
  runningSince = Date.now();
  try {
    const guildConfigs = await GuildConfig.find({
      'social.kick.enabled': true,
      'social.kick.channelId': { $exists: true, $ne: '' },
      'social.kick.usernames.0': { $exists: true },
    }).lean();
    if (!guildConfigs.length) return;

    const slugs = [...new Set(guildConfigs.flatMap(gc => (gc.social.kick.usernames || []).map(normalizeKickSlug)).filter(Boolean))];
    const statuses = await fetchKickChannels(slugs);
    let changed = false;

    for (const slug of slugs) {
      const s = statuses.get(slug);
      if (!s) continue; // introuvable ou Kick injoignable : on ne touche pas au cache

      if (!s.live) {
        if (streamCache[slug]) { delete streamCache[slug]; changed = true; LOG(`'${slug}' est hors ligne.`); }
        continue;
      }
      if (streamCache[slug]?.streamKey === s.streamKey) continue; // déjà annoncé
      if (!canNotify(slug)) continue;

      const relevant = guildConfigs.filter(gc => (gc.social.kick.usernames || []).map(normalizeKickSlug).includes(slug));
      let sent = false;
      for (const gc of relevant) sent = (await announce(client, gc, s)) || sent;

      if (sent) {
        limits[slug].count++;
        streamCache[slug] = { streamKey: s.streamKey };
        changed = true;
      }
    }
    if (changed) await Promise.all([saveData(CACHE_FILE, streamCache), saveData(LIMIT_FILE, limits)]);
  } catch (e) {
    const msg = e.response?.data?.message || e.message;
    LOG(`Erreur : ${msg}`);
    if (e.response?.status === 401) token = { value: null, expiresAt: 0 }; // token refusé → on en redemande un
    reportError('Kick', e);
  } finally {
    isRunning = false;
  }
}

// ─── Test depuis le dashboard ─────────────────────────────────────────────────

/** Envoie une annonce d'exemple. Utilise les vraies infos du 1er streamer si Kick répond. */
export async function sendKickTest(guild, conf) {
  const block = conf?.social?.kick;
  if (!block?.channelId) return { ok: false, error: 'config' };
  const ch = guild.channels.cache.get(block.channelId) || await guild.channels.fetch(block.channelId).catch(() => null);
  if (!ch?.isTextBased?.()) return { ok: false, error: 'channel' };

  const slug = normalizeKickSlug(block.usernames?.[0]) || 'streamer';
  let s = null;
  if (slug !== 'streamer') s = (await fetchKickChannels([slug]).catch(() => new Map())).get(slug) || null;
  s = {
    slug, name: slug, title: 'Titre du live', category: 'Just Chatting', viewers: 42, thumbnail: '', avatar: '', startedAt: null,
    ...(s || {}),
  };
  if (!s.title) s.title = 'Titre du live';

  const content = buildContent(block, s, { test: true });
  await ch.send({
    ...(content ? { content } : {}),
    embeds: [buildKickEmbed(s, block, { test: true })],
    allowedMentions: { parse: ['roles', 'users'] }, // jamais @everyone pour un test
  });
  return { ok: true };
}

// ─── Démarrage ────────────────────────────────────────────────────────────────

let started = false;

export async function runKickNotifier(client) {
  if (started) return;
  started = true;
  [limits, streamCache] = await Promise.all([loadData(LIMIT_FILE), loadData(CACHE_FILE)]);
  LOG(`Démarrage (${hasCredentials() ? 'API officielle' : 'API du site, sans identifiants'}) · ${Object.keys(streamCache).length} live(s) en cache.`);
  await checkKick(client);
  setInterval(() => checkKick(client), 2 * 60 * 1000);
}
