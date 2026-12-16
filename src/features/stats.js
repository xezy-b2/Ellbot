import { Events } from 'discord.js';
import GuildDailyStat from '../models/GuildDailyStat.js';
import UserXP from '../models/UserXP.js';

/**
 * Statistiques du serveur, enregistrées jour par jour (heure de Paris).
 *
 * Pour ne pas écrire dans MongoDB à chaque message, les compteurs sont gardés en mémoire
 * et envoyés en une seule requête par serveur toutes les minutes (et à l'arrêt du bot).
 */

const LOG = (...a) => console.log('[STATS]', ...a);
const FLUSH_EVERY = 60 * 1000;
const KEEP_DAYS = 400;

const pending = new Map();      // `${guildId}|${day}` → compteurs
const voiceSessions = new Map(); // `${guildId}|${userId}` → { start, channelId }

// ─── Dates (Paris) ────────────────────────────────────────────────────────────

const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' });
const hourFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', hour: '2-digit', hourCycle: 'h23' });

export const parisDay = (d = new Date()) => dayFmt.format(d); // 'YYYY-MM-DD'
export const parisHour = (d = new Date()) => Number(hourFmt.format(d)) % 24;

/** Liste des `n` derniers jours, du plus ancien au plus récent (aujourd'hui inclus). */
export function lastDays(n, now = new Date()) {
  const out = [];
  for (let i = n - 1; i >= 0; i--) out.push(parisDay(new Date(now.getTime() - i * 86400000)));
  return [...new Set(out)]; // sécurité changement d'heure
}

// ─── Accumulation en mémoire ──────────────────────────────────────────────────

function bucket(guildId, day = parisDay()) {
  const key = `${guildId}|${day}`;
  let b = pending.get(key);
  if (!b) {
    b = { guildId, day, messages: 0, joins: 0, leaves: 0, voiceMinutes: 0, members: 0, hours: {}, channels: {}, users: {}, voiceUsers: {} };
    pending.set(key, b);
  }
  return b;
}
const bump = (obj, k, n = 1) => { obj[k] = (obj[k] || 0) + n; };

export function recordMessage(message) {
  if (!message.guild || message.author?.bot) return;
  const now = new Date(message.createdTimestamp || Date.now());
  const b = bucket(message.guild.id, parisDay(now));
  b.messages++;
  bump(b.hours, parisHour(now));
  // dans un fil, on compte le message pour le salon parent
  bump(b.channels, message.channel?.isThread?.() ? message.channel.parentId : message.channel.id);
  bump(b.users, message.author.id);
  b.members = message.guild.memberCount || b.members;
}

export function recordJoin(member) {
  if (member.user?.bot) return;
  const b = bucket(member.guild.id);
  b.joins++;
  b.members = member.guild.memberCount || b.members;
}

export function recordLeave(member) {
  if (member.user?.bot) return;
  const b = bucket(member.guild.id);
  b.leaves++;
  b.members = member.guild.memberCount || b.members;
}

function endVoice(guildId, userId, at = Date.now()) {
  const key = `${guildId}|${userId}`;
  const s = voiceSessions.get(key);
  if (!s) return;
  voiceSessions.delete(key);
  const minutes = Math.round((at - s.start) / 60000);
  if (minutes <= 0 || minutes > 24 * 60) return; // session incohérente (bot resté éteint, etc.)
  const b = bucket(guildId, parisDay(new Date(at)));
  b.voiceMinutes += minutes;
  bump(b.voiceUsers, userId, minutes);
}

function startVoice(guildId, userId, channelId, at = Date.now()) {
  voiceSessions.set(`${guildId}|${userId}`, { start: at, channelId });
}

export function recordVoice(oldState, newState) {
  const member = newState.member || oldState.member;
  if (!member || member.user?.bot) return;
  const guild = newState.guild;
  const afk = guild.afkChannelId;
  const was = oldState.channelId && oldState.channelId !== afk;
  const is = newState.channelId && newState.channelId !== afk;
  if (was && !is) endVoice(guild.id, member.id);
  else if (!was && is) startVoice(guild.id, member.id, newState.channelId);
  // simple changement de salon vocal : la session continue
}

/** Toutes les minutes, les sessions vocales en cours sont comptées (pour ne rien perdre en cas de crash). */
function checkpointVoice() {
  const now = Date.now();
  for (const [key, s] of voiceSessions) {
    if (now - s.start < 60000) continue;
    const [guildId, userId] = key.split('|');
    endVoice(guildId, userId, now);
    startVoice(guildId, userId, s.channelId, now);
  }
}

// ─── Écriture dans MongoDB ────────────────────────────────────────────────────

const expiryFor = (day) => new Date(new Date(`${day}T12:00:00Z`).getTime() + KEEP_DAYS * 86400000);

export async function flushStats() {
  checkpointVoice();
  if (!pending.size) return;
  const batch = [...pending.values()];
  pending.clear();

  const ops = batch.map(b => {
    const inc = {};
    for (const f of ['messages', 'joins', 'leaves', 'voiceMinutes']) if (b[f]) inc[f] = b[f];
    for (const f of ['hours', 'channels', 'users', 'voiceUsers']) {
      for (const [k, v] of Object.entries(b[f])) if (k && v) inc[`${f}.${k}`] = v;
    }
    const update = { $setOnInsert: { expiresAt: expiryFor(b.day) } };
    if (Object.keys(inc).length) update.$inc = inc;
    if (b.members) update.$max = { members: b.members };
    return { updateOne: { filter: { guildId: b.guildId, day: b.day }, update, upsert: true } };
  });

  try {
    await GuildDailyStat.bulkWrite(ops, { ordered: false });
  } catch (e) {
    LOG('Écriture impossible, nouvel essai à la prochaine minute :', e.message);
    // on remet les compteurs en attente pour ne rien perdre
    for (const b of batch) {
      const t = bucket(b.guildId, b.day);
      for (const f of ['messages', 'joins', 'leaves', 'voiceMinutes']) t[f] += b[f];
      t.members = Math.max(t.members, b.members);
      for (const f of ['hours', 'channels', 'users', 'voiceUsers']) for (const [k, v] of Object.entries(b[f])) bump(t[f], k, v);
    }
  }
}

// ─── Branchement sur le client ────────────────────────────────────────────────

let started = false;

export function startStats(client) {
  if (started) return;
  started = true;

  client.on(Events.GuildMemberAdd, (m) => { try { recordJoin(m); } catch { /* */ } });
  client.on(Events.GuildMemberRemove, (m) => { try { recordLeave(m); } catch { /* */ } });
  client.on(Events.VoiceStateUpdate, (o, n) => { try { recordVoice(o, n); } catch { /* */ } });

  // Membres déjà en vocal au démarrage : on commence à les compter maintenant
  for (const guild of client.guilds.cache.values()) {
    for (const vs of guild.voiceStates.cache.values()) {
      if (vs.channelId && vs.channelId !== guild.afkChannelId && !vs.member?.user?.bot) startVoice(guild.id, vs.id, vs.channelId);
    }
    // relevé quotidien du nombre de membres, même sans activité
    bucket(guild.id).members = guild.memberCount || 0;
  }

  setInterval(() => {
    // un relevé du nombre de membres par jour, même pour un serveur silencieux
    for (const guild of client.guilds.cache.values()) {
      const b = bucket(guild.id);
      b.members = Math.max(b.members, guild.memberCount || 0);
    }
    flushStats().catch(e => LOG(e.message));
  }, FLUSH_EVERY).unref();

  const onExit = async (signal) => {
    try { await flushStats(); LOG(`Statistiques enregistrées avant l'arrêt (${signal}).`); } catch { /* */ }
    process.exit(0);
  };
  process.once('SIGTERM', () => onExit('SIGTERM'));
  process.once('SIGINT', () => onExit('SIGINT'));
  LOG('Enregistrement des statistiques démarré.');
}

// ─── Lecture pour le dashboard ────────────────────────────────────────────────

const sumMaps = (docs, field, days) => {
  const out = new Map();
  for (const d of docs) {
    if (days && !days.has(d.day)) continue;
    const m = d[field] instanceof Map ? Object.fromEntries(d[field]) : (d[field] || {});
    for (const [k, v] of Object.entries(m)) out.set(k, (out.get(k) || 0) + (Number(v) || 0));
  }
  return out;
};
const top = (map, n) => [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);

/**
 * Données de la page Statistiques : 90 jours au détail + classements pour 7 / 30 / 90 jours.
 * `resolveName(kind, id)` donne le nom d'un salon ou d'un membre.
 */
export async function getGuildStats(guildId, resolveNames) {
  // les compteurs encore en mémoire sont écrits d'abord, pour afficher des chiffres à jour
  await flushStats().catch(() => {});
  const days = lastDays(90);
  const docs = await GuildDailyStat.find({ guildId, day: { $gte: days[0] } }).lean();
  const byDay = new Map(docs.map(d => [d.day, d]));

  const series = days.map(day => {
    const d = byDay.get(day) || {};
    const hours = Array.from({ length: 24 }, (_, h) => Number(d.hours?.[h] ?? d.hours?.[String(h)] ?? 0));
    return {
      day,
      messages: d.messages || 0,
      joins: d.joins || 0,
      leaves: d.leaves || 0,
      voice: d.voiceMinutes || 0,
      members: d.members || 0,
      active: Object.keys(d.users || {}).length,
      hours,
    };
  });

  const ranges = {};
  const ids = { channel: new Set(), user: new Set() };
  for (const n of [7, 30, 90]) {
    const set = new Set(days.slice(-n));
    const users = sumMaps(docs, 'users', set);
    const voiceUsers = sumMaps(docs, 'voiceUsers', set);
    ranges[n] = {
      active: users.size,
      channels: top(sumMaps(docs, 'channels', set), 8),
      users: top(users, 8),
      voiceUsers: top(voiceUsers, 5),
    };
    ranges[n].channels.forEach(([id]) => ids.channel.add(id));
    [...ranges[n].users, ...ranges[n].voiceUsers].forEach(([id]) => ids.user.add(id));
  }

  // ── Données déjà présentes en base (compteurs par membre, sans historique jour par jour) ──
  const [totals] = await UserXP.aggregate([
    { $match: { guildId } },
    { $group: {
      _id: null,
      total: { $sum: '$totalMessages' },
      month: { $sum: '$monthlyMessages' },
      writers: { $sum: { $cond: [{ $gt: ['$totalMessages', 0] }, 1, 0] } },
      first: { $min: '$createdAt' },
    } },
  ]);
  const topTotal = await UserXP.find({ guildId, totalMessages: { $gt: 0 } }, { userId: 1, totalMessages: 1 }).sort({ totalMessages: -1 }).limit(10).lean();
  const topMonth = await UserXP.find({ guildId, monthlyMessages: { $gt: 0 } }, { userId: 1, monthlyMessages: 1 }).sort({ monthlyMessages: -1 }).limit(10).lean();
  // Premier message de chaque membre (date de création de sa fiche), regroupé par mois
  const firstByMonth = await UserXP.aggregate([
    { $match: { guildId, createdAt: { $exists: true } } },
    { $group: { _id: { $dateToString: { format: '%Y-%m', date: '$createdAt', timezone: 'Europe/Paris' } }, count: { $sum: 1 } } },
  ]);
  [...topTotal, ...topMonth].forEach(u => ids.user.add(u.userId));

  const names = await resolveNames({ channels: [...ids.channel], users: [...ids.user] });
  for (const r of Object.values(ranges)) {
    r.channels = r.channels.map(([id, v]) => ({ id, name: names.channels[id] || 'salon supprimé', value: v }));
    r.users = r.users.map(([id, v]) => ({ id, name: names.users[id] || 'ancien membre', value: v }));
    r.voiceUsers = r.voiceUsers.map(([id, v]) => ({ id, name: names.users[id] || 'ancien membre', value: v }));
  }

  // 12 derniers mois, du plus ancien au plus récent
  const months = [];
  const nowMonth = parisDay().slice(0, 7);
  let [yy, mm] = nowMonth.split('-').map(Number);
  for (let i = 0; i < 12; i++) {
    months.unshift(`${yy}-${String(mm).padStart(2, '0')}`);
    if (--mm === 0) { mm = 12; yy--; }
  }
  const byMonth = new Map(firstByMonth.map(m => [m._id, m.count]));
  const userName = (id) => names.users[id] || 'ancien membre';

  const allTime = {
    total: totals?.total || 0,
    month: totals?.month || 0,
    writers: totals?.writers || 0,
    first: totals?.first || null,
    topTotal: topTotal.map(u => ({ id: u.userId, name: userName(u.userId), value: u.totalMessages })),
    topMonth: topMonth.map(u => ({ id: u.userId, name: userName(u.userId), value: u.monthlyMessages })),
    newWriters: months.map(m => ({ month: m, count: byMonth.get(m) || 0 })),
    olderWriters: firstByMonth.filter(m => m._id < months[0]).reduce((a, m) => a + m.count, 0),
  };

  return { since: docs.length ? docs.map(d => d.day).sort()[0] : null, series, ranges, allTime };
}
