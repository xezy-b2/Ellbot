import {
  SlashCommandBuilder, InteractionContextType, AttachmentBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags,
} from 'discord.js';
import { createCanvas, loadImage } from 'canvas';
import { FONT } from '../utils/fonts.js';
import GuildYearStat from '../models/GuildYearStat.js';
import UserYearStat from '../models/UserYearStat.js';

/**
 * /wrapped : le bilan de l'année en cartes, façon Spotify Wrapped.
 *
 *  /wrapped                  → ton année sur le serveur
 *  /wrapped membre:@quelqu'un → l'année d'un autre membre
 *  /wrapped serveur:true     → l'année du serveur
 *  /wrapped annee:2027       → une autre année (par défaut l'année en cours, ou la précédente en janvier)
 *
 * Les cartes se parcourent avec ◀ ▶. Tout est recalculé à chaque clic à partir de la base
 * (GuildYearStat / UserYearStat), donc les boutons marchent même après un redémarrage du bot.
 */

const W = 900;
const H = 1125;
const LOG = (...a) => console.log('[WRAPPED]', ...a);

// ─── Petites aides ────────────────────────────────────────────────────────────

const fmt = (n) => Math.round(n || 0).toLocaleString('fr-FR').replace(/[  ]/g, ' ');
const plural = (n, one, many) => `${fmt(n)} ${n > 1 ? many : one}`;
const obj = (m) => (m instanceof Map ? Object.fromEntries(m) : (m || {}));
const sorted = (m) => Object.entries(obj(m)).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
const best = (m) => sorted(m)[0] || null;
const MONTHS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
const WEEKDAYS = ['', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche'];
const duration = (min) => (min >= 60 ? `${fmt(Math.floor(min / 60))} h ${String(Math.round(min % 60)).padStart(2, '0')}` : `${fmt(min)} min`);
const dayText = (year, mmdd) => {
  const [m, d] = mmdd.split('-').map(Number);
  return `${d === 1 ? '1er' : d} ${MONTHS[m - 1]}`;
};

export function defaultYear(now = new Date()) {
  const [y, m] = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit' }).format(now).split('-').map(Number);
  return m === 1 ? y - 1 : y; // en janvier, on regarde l'année qui vient de se terminer
}

/** Un petit surnom selon l'heure de pointe */
export function hourPersona(h) {
  h = Number(h);
  if (h < 5) return 'Oiseau de nuit';
  if (h < 9) return 'Lève-tôt';
  if (h < 12) return 'Du matin';
  if (h < 14) return 'Pause déj';
  if (h < 18) return "De l'après-midi";
  if (h < 22) return 'Du soir';
  return 'Couche-tard';
}

// Images (avatars, emojis) : mises en cache pour ne pas les retélécharger à chaque carte
const imgCache = new Map();
async function img(url) {
  if (!url) return null;
  if (imgCache.has(url)) return imgCache.get(url);
  const p = loadImage(url).catch(() => null);
  imgCache.set(url, p);
  if (imgCache.size > 300) imgCache.delete(imgCache.keys().next().value);
  return p;
}

/** URL d'image pour un emoji : emoji du serveur (CDN Discord) ou emoji classique (Twemoji) */
export function emojiUrl(e) {
  const m = e.match(/^<(a?):\w+:(\d+)>$/);
  if (m) return `https://cdn.discordapp.com/emojis/${m[2]}.png?size=128`;
  const cps = [...e].map(c => c.codePointAt(0).toString(16));
  const code = (e.includes('‍') ? cps : cps.filter(c => c !== 'fe0f')).join('-');
  return `https://cdn.jsdelivr.net/gh/jdecked/twemoji@latest/assets/72x72/${code}.png`;
}

// ─── Dessin ───────────────────────────────────────────────────────────────────

const THEMES = [
  ['#1e1b4b', '#7c3aed', '#f0abfc'],
  ['#0c4a6e', '#0ea5e9', '#a5f3fc'],
  ['#4a044e', '#db2777', '#fbcfe8'],
  ['#052e16', '#16a34a', '#bbf7d0'],
  ['#431407', '#ea580c', '#fed7aa'],
  ['#172554', '#4f46e5', '#c7d2fe'],
  ['#3b0764', '#c026d3', '#f5d0fe'],
  ['#111827', '#e11d48', '#fecdd3'],
];

function background(ctx, t) {
  const [dark, mid, light] = THEMES[t % THEMES.length];
  const g = ctx.createLinearGradient(0, 0, W, H);
  g.addColorStop(0, dark);
  g.addColorStop(1, mid);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);
  // formes décoratives
  ctx.globalAlpha = 0.18;
  ctx.fillStyle = light;
  ctx.beginPath(); ctx.arc(W - 60, 140, 260, 0, Math.PI * 2); ctx.fill();
  ctx.globalAlpha = 0.10;
  ctx.beginPath(); ctx.arc(80, H - 120, 320, 0, Math.PI * 2); ctx.fill();
  ctx.globalAlpha = 1;
  return light;
}

function text(ctx, str, x, y, { size = 40, bold = false, color = '#fff', align = 'left', maxWidth = W - 120 } = {}) {
  let s = size;
  ctx.textAlign = align;
  ctx.fillStyle = color;
  do { ctx.font = `${bold ? 'bold ' : ''}${s}px ${FONT}`; s -= 2; } while (ctx.measureText(str).width > maxWidth && s > 14);
  ctx.fillText(str, x, y);
}

function frame(ctx, { year, guildName, page, total, theme }) {
  const light = background(ctx, theme);
  text(ctx, `WRAPPED ${year}`, 60, 80, { size: 26, bold: true, color: light });
  text(ctx, guildName, W - 60, 80, { size: 24, color: 'rgba(255,255,255,.75)', align: 'right', maxWidth: 420 });
  // points de progression
  const dot = 12, gap = 12, wAll = total * dot + (total - 1) * gap;
  for (let i = 0; i < total; i++) {
    ctx.fillStyle = i === page ? '#fff' : 'rgba(255,255,255,.3)';
    ctx.beginPath(); ctx.arc(W / 2 - wAll / 2 + i * (dot + gap) + dot / 2, H - 50, dot / 2, 0, Math.PI * 2); ctx.fill();
  }
  return light;
}

async function circleImage(ctx, url, x, y, r, fallbackLetter = '?') {
  const im = await img(url);
  ctx.save();
  ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.closePath();
  if (im) { ctx.clip(); ctx.drawImage(im, x - r, y - r, r * 2, r * 2); }
  else {
    ctx.fillStyle = 'rgba(255,255,255,.2)'; ctx.fill();
    text(ctx, fallbackLetter.toUpperCase(), x, y + r * 0.35, { size: r, bold: true, align: 'center' });
  }
  ctx.restore();
}

async function drawEmoji(ctx, e, x, y, size) {
  const im = await img(emojiUrl(e));
  if (im) { ctx.drawImage(im, x, y, size, size); return; }
  // image indisponible : emoji classique écrit en texte, emoji du serveur remplacé par une pastille
  if (/^<a?:\w+:\d+>$/.test(e)) {
    ctx.fillStyle = 'rgba(255,255,255,.25)';
    ctx.beginPath(); ctx.arc(x + size / 2, y + size / 2, size * 0.4, 0, Math.PI * 2); ctx.fill();
  } else text(ctx, e, x + size / 2, y + size * 0.8, { size: size * 0.7, align: 'center' });
}

/** Grand chiffre centré avec un libellé au-dessus et en dessous */
function hero(ctx, { above, value, below, y = 470, light }) {
  if (above) text(ctx, above, W / 2, y - 150, { size: 40, color: 'rgba(255,255,255,.85)', align: 'center' });
  text(ctx, value, W / 2, y, { size: 150, bold: true, align: 'center', maxWidth: W - 100 });
  if (below) text(ctx, below, W / 2, y + 80, { size: 44, bold: true, color: light, align: 'center' });
}

function statBlock(ctx, x, y, w, label, value, sub, light) {
  ctx.fillStyle = 'rgba(255,255,255,.10)';
  roundRect(ctx, x, y, w, 170, 28); ctx.fill();
  text(ctx, label, x + 30, y + 50, { size: 26, color: 'rgba(255,255,255,.75)', maxWidth: w - 60 });
  text(ctx, value, x + 30, y + 115, { size: 52, bold: true, maxWidth: w - 60 });
  if (sub) text(ctx, sub, x + 30, y + 150, { size: 22, color: light, maxWidth: w - 60 });
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}

function bars(ctx, values, { x, y, w, h, labels = [], highlight = -1, light }) {
  const max = Math.max(1, ...values);
  const step = w / values.length;
  const bw = step * 0.72;
  values.forEach((v, i) => {
    const bh = Math.max(v ? 6 : 2, (v / max) * h);
    ctx.fillStyle = i === highlight ? '#fff' : 'rgba(255,255,255,.35)';
    roundRect(ctx, x + i * step + (step - bw) / 2, y + h - bh, bw, bh, Math.min(8, bw / 2)); ctx.fill();
    if (labels[i]) text(ctx, labels[i], x + i * step + step / 2, y + h + 36, { size: 22, color: i === highlight ? light : 'rgba(255,255,255,.7)', align: 'center' });
  });
}

function rankRows(ctx, rows, { y = 330, light }) {
  // rows : [{ label, value, img?, emoji? }]
  return rows.reduce(async (prev, r, i) => {
    await prev;
    const yy = y + i * 130;
    ctx.fillStyle = i === 0 ? 'rgba(255,255,255,.18)' : 'rgba(255,255,255,.08)';
    roundRect(ctx, 60, yy, W - 120, 110, 26); ctx.fill();
    text(ctx, String(i + 1), 110, yy + 72, { size: 44, bold: true, color: i === 0 ? '#fff' : light, align: 'center' });
    let tx = 160;
    if (r.avatar !== undefined) { await circleImage(ctx, r.avatar, 205, yy + 55, 38, r.label.replace(/^#/, '')[0] || '?'); tx = 265; }
    if (r.emoji) { await drawEmoji(ctx, r.emoji, 165, yy + 20, 70); tx = 260; }
    text(ctx, r.label, tx, yy + 70, { size: 38, bold: i === 0, maxWidth: W - tx - 260 });
    text(ctx, r.value, W - 95, yy + 70, { size: 32, color: 'rgba(255,255,255,.85)', align: 'right', maxWidth: 230 });
  }, Promise.resolve());
}

// ─── Données ──────────────────────────────────────────────────────────────────

async function memberInfo(guild, userId) {
  const m = guild.members.cache.get(userId) || await guild.members.fetch(userId).catch(() => null);
  const u = m?.user || await guild.client.users.fetch(userId).catch(() => null);
  return {
    name: m?.displayName || u?.globalName || u?.username || 'Ancien membre',
    avatar: (m || u)?.displayAvatarURL?.({ extension: 'png', size: 256 }) || null,
  };
}
const channelName = (guild, id) => `#${guild.channels.cache.get(id)?.name || 'salon-supprimé'}`;

async function loadUserData(guild, userId, year) {
  const [u, g] = await Promise.all([
    UserYearStat.findOne({ guildId: guild.id, userId, year }).lean(),
    GuildYearStat.findOne({ guildId: guild.id, year }).lean(),
  ]);
  if (!u || (!u.messages && !u.voiceMinutes)) return null;
  const ranking = sorted(g?.users);
  const voiceRanking = sorted(g?.voiceUsers);
  const rank = ranking.findIndex(([id]) => id === userId) + 1;
  const voiceRank = voiceRanking.findIndex(([id]) => id === userId) + 1;
  return {
    u, g, rank, voiceRank,
    actives: ranking.length,
    share: g?.messages ? (u.messages / g.messages) * 100 : 0,
    member: await memberInfo(guild, userId),
  };
}

// ─── Cartes « membre » ────────────────────────────────────────────────────────

function userPages(d) {
  const { u } = d;
  const pages = ['intro'];
  if (u.messages) pages.push('messages', 'rhythm');
  if (Object.keys(obj(u.hours)).length) pages.push('hours');
  if (Object.keys(obj(u.channels)).length) pages.push('channels');
  if (Object.keys(obj(u.emojis)).length) pages.push('emojis');
  if (u.voiceMinutes) pages.push('voice');
  pages.push('summary');
  return pages;
}

async function drawUserPage(ctx, d, page, ctxInfo) {
  const { u, member, rank, actives, share, voiceRank } = d;
  const light = frame(ctx, ctxInfo);
  const year = ctxInfo.year;

  switch (page) {
    case 'intro': {
      await circleImage(ctx, member.avatar, W / 2, 420, 170, member.name[0]);
      text(ctx, member.name, W / 2, 690, { size: 64, bold: true, align: 'center' });
      text(ctx, `Ton année ${year}`, W / 2, 780, { size: 48, color: light, align: 'center' });
      text(ctx, `sur ${ctxInfo.guildName}`, W / 2, 840, { size: 34, color: 'rgba(255,255,255,.8)', align: 'center' });
      text(ctx, 'Clique sur ▶ pour découvrir la suite', W / 2, 990, { size: 26, color: 'rgba(255,255,255,.6)', align: 'center' });
      break;
    }
    case 'messages': {
      hero(ctx, { above: 'Cette année, tu as envoyé', value: fmt(u.messages), below: u.messages > 1 ? 'messages' : 'message', light });
      if (rank) {
        statBlock(ctx, 60, 690, 375, 'Ton classement', `#${rank}`, `sur ${plural(actives, 'membre actif', 'membres actifs')}`, light);
        statBlock(ctx, 465, 690, 375, 'Ta part du serveur', `${share >= 10 ? Math.round(share) : share.toFixed(1).replace('.', ',')} %`, 'des messages', light);
      }
      const top = actives ? Math.max(1, Math.ceil((rank / actives) * 100)) : 0;
      if (rank && top <= 25) text(ctx, rank === 1 ? 'Le membre le plus bavard du serveur !' : `Tu fais partie du top ${top} % !`, W / 2, 960, { size: 36, bold: true, color: light, align: 'center' });
      break;
    }
    case 'rhythm': {
      text(ctx, 'Ton rythme', 60, 220, { size: 64, bold: true });
      const months = Array.from({ length: 12 }, (_, i) => Number(obj(u.months)[String(i + 1).padStart(2, '0')] || 0));
      const bm = months.indexOf(Math.max(...months));
      bars(ctx, months, { x: 60, y: 290, w: W - 120, h: 300, labels: ['J', 'F', 'M', 'A', 'M', 'J', 'J', 'A', 'S', 'O', 'N', 'D'], highlight: bm, light });
      const bd = best(u.days), bw = best(u.weekdays);
      statBlock(ctx, 60, 700, 375, 'Ton mois le plus bavard', MONTHS[bm], plural(months[bm], 'message', 'messages'), light);
      statBlock(ctx, 465, 700, 375, 'Ton jour record', bd ? dayText(year, bd[0]) : '—', bd ? plural(bd[1], 'message', 'messages') : '', light);
      if (bw) text(ctx, `Ton jour préféré : le ${WEEKDAYS[bw[0]]}`, W / 2, 960, { size: 38, bold: true, color: light, align: 'center' });
      break;
    }
    case 'hours': {
      const hours = Array.from({ length: 24 }, (_, h) => Number(obj(u.hours)[h] || 0));
      const ph = hours.indexOf(Math.max(...hours));
      hero(ctx, { above: 'Ton heure de pointe', value: `${ph}h`, below: hourPersona(ph), y: 420, light });
      bars(ctx, hours, { x: 60, y: 600, w: W - 120, h: 260, labels: hours.map((_, h) => (h % 3 === 0 ? `${h}h` : '')), highlight: ph, light });
      text(ctx, `${plural(hours[ph], 'message', 'messages')} entre ${ph}h et ${ph + 1}h`, W / 2, 970, { size: 32, color: 'rgba(255,255,255,.85)', align: 'center' });
      break;
    }
    case 'channels': {
      const ch = sorted(u.channels).slice(0, 5);
      text(ctx, 'Tes salons préférés', 60, 220, { size: 64, bold: true });
      text(ctx, 'là où tu as le plus parlé', 60, 275, { size: 32, color: light });
      await rankRows(ctx, ch.map(([id, v]) => ({ label: channelName(ctxInfo.guild, id), value: plural(v, 'msg', 'msg') })), { y: 330, light });
      break;
    }
    case 'emojis': {
      const em = sorted(u.emojis).slice(0, 5);
      text(ctx, 'Ton emoji de l\'année', W / 2, 220, { size: 52, bold: true, align: 'center' });
      await drawEmoji(ctx, em[0][0], W / 2 - 120, 270, 240);
      text(ctx, `dans ${plural(em[0][1], 'message', 'messages')}`, W / 2, 590, { size: 40, bold: true, color: light, align: 'center' });
      const rest = em.slice(1);
      if (rest.length) {
        text(ctx, 'Juste derrière', W / 2, 720, { size: 32, color: 'rgba(255,255,255,.8)', align: 'center' });
        const size = 110, gap = 60, wAll = rest.length * size + (rest.length - 1) * gap;
        for (let i = 0; i < rest.length; i++) {
          const x = W / 2 - wAll / 2 + i * (size + gap);
          await drawEmoji(ctx, rest[i][0], x, 760, size);
          text(ctx, fmt(rest[i][1]), x + size / 2, 920, { size: 28, color: 'rgba(255,255,255,.85)', align: 'center' });
        }
      }
      break;
    }
    case 'voice': {
      hero(ctx, { above: 'Tu as passé', value: duration(u.voiceMinutes), below: 'en vocal', light });
      const hoursTotal = u.voiceMinutes / 60;
      const fun = hoursTotal >= 24 ? `soit ${fmt(hoursTotal / 24)} jour${hoursTotal >= 48 ? 's' : ''} entier${hoursTotal >= 48 ? 's' : ''}` : hoursTotal >= 2 ? `soit environ ${fmt(hoursTotal / 1.5)} film${hoursTotal >= 3 ? 's' : ''}` : '';
      if (voiceRank) statBlock(ctx, 225, 690, 450, 'Ton classement vocal', `#${voiceRank}`, 'du serveur', light);
      if (fun) text(ctx, fun, W / 2, 960, { size: 36, bold: true, color: light, align: 'center' });
      break;
    }
    case 'summary': {
      await circleImage(ctx, member.avatar, 150, 230, 80, member.name[0]);
      text(ctx, member.name, 260, 220, { size: 48, bold: true, maxWidth: W - 320 });
      text(ctx, `Wrapped ${year}`, 260, 270, { size: 30, color: light });
      const hours = obj(u.hours), ch = best(u.channels), em = best(u.emojis), ph = best(hours);
      const blocks = [
        ['Messages', fmt(u.messages), rank ? `#${rank} du serveur` : ''],
        ['Salon préféré', ch ? channelName(ctxInfo.guild, ch[0]) : '—', ch ? plural(ch[1], 'message', 'messages') : ''],
        ['Heure de pointe', ph ? `${ph[0]}h` : '—', ph ? hourPersona(ph[0]) : ''],
        ['Vocal', u.voiceMinutes ? duration(u.voiceMinutes) : '—', voiceRank ? `#${voiceRank} du serveur` : ''],
      ];
      blocks.forEach(([l, v, s], i) => statBlock(ctx, i % 2 ? 465 : 60, 360 + Math.floor(i / 2) * 200, 375, l, v, s, light));
      if (em) {
        ctx.fillStyle = 'rgba(255,255,255,.10)'; roundRect(ctx, 60, 760, W - 120, 150, 28); ctx.fill();
        text(ctx, 'Emoji de l\'année', 100, 850, { size: 34, color: 'rgba(255,255,255,.85)' });
        await drawEmoji(ctx, em[0], W - 200, 785, 100);
      }
      text(ctx, 'Merci pour cette année !', W / 2, 1000, { size: 40, bold: true, align: 'center' });
      break;
    }
  }
}

// ─── Cartes « serveur » ───────────────────────────────────────────────────────

function serverPages(g) {
  const pages = ['intro', 'numbers', 'months'];
  if (sorted(g.users).length) pages.push('members');
  if (sorted(g.channels).length) pages.push('channels');
  if (sorted(g.emojis).length) pages.push('emojis');
  if (Object.keys(obj(g.hours)).length) pages.push('hours');
  if (sorted(g.voiceUsers).length) pages.push('voice');
  pages.push('summary');
  return pages;
}

async function drawServerPage(ctx, g, page, ctxInfo) {
  const light = frame(ctx, ctxInfo);
  const { guild, year } = ctxInfo;
  const icon = guild.iconURL({ extension: 'png', size: 256 });

  switch (page) {
    case 'intro': {
      await circleImage(ctx, icon, W / 2, 420, 170, guild.name[0]);
      text(ctx, guild.name, W / 2, 690, { size: 64, bold: true, align: 'center' });
      text(ctx, `L'année ${year} du serveur`, W / 2, 780, { size: 48, color: light, align: 'center' });
      text(ctx, 'Clique sur ▶ pour découvrir la suite', W / 2, 990, { size: 26, color: 'rgba(255,255,255,.6)', align: 'center' });
      break;
    }
    case 'numbers': {
      hero(ctx, { above: 'Ensemble, vous avez envoyé', value: fmt(g.messages), below: 'messages', y: 430, light });
      const net = (g.joins || 0) - (g.leaves || 0);
      statBlock(ctx, 60, 620, 375, 'Membres actifs', fmt(sorted(g.users).length), 'ont écrit au moins une fois', light);
      statBlock(ctx, 465, 620, 375, 'Nouveaux membres', fmt(g.joins), `solde ${net >= 0 ? '+' : '−'}${fmt(Math.abs(net))}`, light);
      if (g.voiceMinutes) statBlock(ctx, 225, 820, 450, 'Temps en vocal', duration(g.voiceMinutes), 'cumulé', light);
      break;
    }
    case 'months': {
      text(ctx, 'Le rythme du serveur', 60, 220, { size: 60, bold: true });
      const months = Array.from({ length: 12 }, (_, i) => Number(obj(g.months)[String(i + 1).padStart(2, '0')] || 0));
      const bm = months.indexOf(Math.max(...months));
      bars(ctx, months, { x: 60, y: 290, w: W - 120, h: 300, labels: ['J', 'F', 'M', 'A', 'M', 'J', 'J', 'A', 'S', 'O', 'N', 'D'], highlight: bm, light });
      const bd = best(g.days), bw = best(g.weekdays);
      statBlock(ctx, 60, 700, 375, 'Le mois le plus actif', MONTHS[bm], plural(months[bm], 'message', 'messages'), light);
      statBlock(ctx, 465, 700, 375, 'Le jour record', bd ? dayText(year, bd[0]) : '—', bd ? plural(bd[1], 'message', 'messages') : '', light);
      if (bw) text(ctx, `Le jour le plus animé : le ${WEEKDAYS[bw[0]]}`, W / 2, 960, { size: 36, bold: true, color: light, align: 'center' });
      break;
    }
    case 'members': {
      text(ctx, 'Les plus bavards', 60, 220, { size: 64, bold: true });
      text(ctx, 'messages envoyés dans l\'année', 60, 275, { size: 32, color: light });
      const top = sorted(g.users).slice(0, 5);
      const infos = await Promise.all(top.map(([id]) => memberInfo(guild, id)));
      await rankRows(ctx, top.map(([, v], i) => ({ label: infos[i].name, avatar: infos[i].avatar, value: plural(v, 'msg', 'msg') })), { y: 330, light });
      break;
    }
    case 'channels': {
      text(ctx, 'Les salons stars', 60, 220, { size: 64, bold: true });
      text(ctx, 'là où ça a le plus parlé', 60, 275, { size: 32, color: light });
      await rankRows(ctx, sorted(g.channels).slice(0, 5).map(([id, v]) => ({ label: channelName(guild, id), value: plural(v, 'msg', 'msg') })), { y: 330, light });
      break;
    }
    case 'emojis': {
      text(ctx, 'Les emojis de l\'année', 60, 220, { size: 64, bold: true });
      text(ctx, 'nombre de messages qui les contiennent', 60, 275, { size: 32, color: light });
      await rankRows(ctx, sorted(g.emojis).slice(0, 5).map(([e, v]) => ({ label: e.match(/^<a?:(\w+):\d+>$/)?.[1] ? `:${e.match(/^<a?:(\w+):\d+>$/)[1]}:` : ' ', emoji: e, value: fmt(v) })), { y: 330, light });
      break;
    }
    case 'hours': {
      const hours = Array.from({ length: 24 }, (_, h) => Number(obj(g.hours)[h] || 0));
      const ph = hours.indexOf(Math.max(...hours));
      hero(ctx, { above: 'L\'heure de pointe du serveur', value: `${ph}h`, below: hourPersona(ph), y: 420, light });
      bars(ctx, hours, { x: 60, y: 600, w: W - 120, h: 260, labels: hours.map((_, h) => (h % 3 === 0 ? `${h}h` : '')), highlight: ph, light });
      break;
    }
    case 'voice': {
      text(ctx, 'Les pros du vocal', 60, 220, { size: 64, bold: true });
      text(ctx, `${duration(g.voiceMinutes)} passées en vocal au total`, 60, 275, { size: 32, color: light });
      const top = sorted(g.voiceUsers).slice(0, 5);
      const infos = await Promise.all(top.map(([id]) => memberInfo(guild, id)));
      await rankRows(ctx, top.map(([, v], i) => ({ label: infos[i].name, avatar: infos[i].avatar, value: duration(v) })), { y: 330, light });
      break;
    }
    case 'summary': {
      await circleImage(ctx, icon, 150, 230, 80, guild.name[0]);
      text(ctx, guild.name, 260, 220, { size: 48, bold: true, maxWidth: W - 320 });
      text(ctx, `Wrapped ${year}`, 260, 270, { size: 30, color: light });
      const tm = best(g.users), ch = best(g.channels), ph = best(g.hours);
      const tmInfo = tm ? await memberInfo(guild, tm[0]) : null;
      const blocks = [
        ['Messages', fmt(g.messages), plural(sorted(g.users).length, 'membre actif', 'membres actifs')],
        ['Membre le plus bavard', tmInfo?.name || '—', tm ? plural(tm[1], 'message', 'messages') : ''],
        ['Salon star', ch ? channelName(guild, ch[0]) : '—', ch ? plural(ch[1], 'message', 'messages') : ''],
        ['Heure de pointe', ph ? `${ph[0]}h` : '—', ph ? hourPersona(ph[0]) : ''],
      ];
      blocks.forEach(([l, v, s], i) => statBlock(ctx, i % 2 ? 465 : 60, 360 + Math.floor(i / 2) * 200, 375, l, v, s, light));
      const em = best(g.emojis);
      if (em) {
        ctx.fillStyle = 'rgba(255,255,255,.10)'; roundRect(ctx, 60, 760, W - 120, 150, 28); ctx.fill();
        text(ctx, 'Emoji de l\'année', 100, 850, { size: 34, color: 'rgba(255,255,255,.85)' });
        await drawEmoji(ctx, em[0], W - 200, 785, 100);
      }
      text(ctx, `Merci à tous pour ${year} !`, W / 2, 1000, { size: 40, bold: true, align: 'center' });
      break;
    }
  }
}

// ─── Rendu d'une carte + boutons ──────────────────────────────────────────────

/**
 * kind : 'u' (membre) ou 's' (serveur). Renvoie { files, components } ou { error }.
 * Tout est encodé dans les boutons : wr:<kind>:<année>:<cible>:<lanceur>:<page>
 */
export async function renderWrapped(guild, { kind, year, targetId, invokerId, page = 0 }) {
  let pages, draw, data;
  if (kind === 's') {
    data = await GuildYearStat.findOne({ guildId: guild.id, year }).lean();
    if (!data || !data.messages) return { error: `Pas encore de données pour ${year} sur ce serveur.` };
    pages = serverPages(data);
    draw = drawServerPage;
  } else {
    data = await loadUserData(guild, targetId, year);
    if (!data) return { error: targetId === invokerId ? `Tu n'as pas encore de données pour ${year} sur ce serveur.` : `Ce membre n'a pas encore de données pour ${year}.` };
    pages = userPages(data);
    draw = drawUserPage;
  }
  page = Math.max(0, Math.min(page, pages.length - 1));

  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');
  await draw(ctx, data, pages[page], { year, guild, guildName: guild.name, page, total: pages.length, theme: page });
  const file = new AttachmentBuilder(canvas.toBuffer('image/png'), { name: `wrapped-${year}-${page + 1}.png` });

  const id = (p) => `wr:${kind}:${year}:${targetId}:${invokerId}:${p}`;
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(id(page - 1)).setEmoji('◀️').setStyle(ButtonStyle.Secondary).setDisabled(page === 0),
    new ButtonBuilder().setCustomId(`wr:noop:${page}`).setLabel(`${page + 1} / ${pages.length}`).setStyle(ButtonStyle.Secondary).setDisabled(true),
    new ButtonBuilder().setCustomId(id(page + 1)).setEmoji('▶️').setStyle(ButtonStyle.Primary).setDisabled(page === pages.length - 1),
  );
  return { files: [file], components: [row] };
}

// ─── Commande ─────────────────────────────────────────────────────────────────

export const wrappedCommand = new SlashCommandBuilder()
  .setName('wrapped')
  .setDescription('Ton année sur le serveur, en cartes façon Spotify Wrapped.')
  .addUserOption(o => o.setName('membre').setDescription('Voir le Wrapped d\'un autre membre'))
  .addBooleanOption(o => o.setName('serveur').setDescription('Voir le Wrapped du serveur entier'))
  .addIntegerOption(o => o.setName('annee').setDescription('Année (par défaut : l\'année en cours, ou la précédente en janvier)').setMinValue(2026).setMaxValue(2100))
  .setContexts(InteractionContextType.Guild);

export async function handleWrappedCommand(interaction) {
  const year = interaction.options.getInteger('annee') || defaultYear();
  const server = interaction.options.getBoolean('serveur') || false;
  const target = interaction.options.getUser('membre') || interaction.user;
  if (!server && target.bot) return interaction.reply({ content: '🤖 Les bots n\'ont pas de Wrapped !', flags: MessageFlags.Ephemeral });

  await interaction.deferReply();
  const res = await renderWrapped(interaction.guild, { kind: server ? 's' : 'u', year, targetId: server ? '0' : target.id, invokerId: interaction.user.id, page: 0 });
  if (res.error) return interaction.editReply({ content: `📭 ${res.error}` });
  await interaction.editReply(res);
}

export async function handleWrappedButton(interaction) {
  const [, kind, year, targetId, invokerId, page] = interaction.customId.split(':');
  if (kind === 'noop') return interaction.deferUpdate();
  if (interaction.user.id !== invokerId) {
    return interaction.reply({ content: '🎁 Ce Wrapped ne t\'appartient pas : lance le tien avec `/wrapped` !', flags: MessageFlags.Ephemeral });
  }
  await interaction.deferUpdate();
  try {
    const res = await renderWrapped(interaction.guild, { kind, year: Number(year), targetId, invokerId, page: Number(page) });
    if (res.error) return interaction.editReply({ content: `📭 ${res.error}`, files: [], attachments: [], components: [] });
    await interaction.editReply({ ...res, attachments: [] });
  } catch (e) {
    LOG('Erreur de rendu :', e.message);
    throw e;
  }
}

export const isWrappedButton = (interaction) => interaction.isButton() && interaction.customId.startsWith('wr:');
