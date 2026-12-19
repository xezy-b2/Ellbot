// src/features/automod.js
import {
  PermissionFlagsBits, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, Events,
  ContextMenuCommandBuilder, ApplicationCommandType, InteractionContextType,
} from 'discord.js';
import { createCanvas, loadImage } from 'canvas';
import ScamImage from '../models/ScamImage.js';
import { getGuildConfig } from '../utils/configCache.js';

/**
 * Auto-modération : 10 règles sur les messages et les arrivées, plus la détection des comptes piratés.
 *
 * Règles « message » (action réglable : supprimer · supprimer + avertir · + exclusion temporaire · + expulsion)
 *   words, invites, links, caps, emojis, mentions, pings, spam, markdown
 * Règle « arrivée » : accountAge (compte Discord trop récent → expulsion, bannissement ou exclusion)
 * Comptes piratés : hacked (voir checkHacked plus bas)
 *
 * Les membres avec « Gérer les messages », les salons et rôles ignorés échappent aux règles,
 * sauf à la détection des comptes piratés (un modo aussi peut se faire pirater).
 */

const LOG = (...a) => console.log('[AUTOMOD]', ...a);

export const RULES = {
  words: { name: 'Vocabulaire interdit', reason: 'ce message contient un mot interdit.' },
  invites: { name: 'Invitations Discord', reason: 'les invitations vers d\'autres serveurs ne sont pas autorisées.' },
  links: { name: 'Liens externes', reason: 'les liens ne sont pas autorisés ici.' },
  caps: { name: 'Majuscules excessives', reason: 'merci de ne pas écrire tout en majuscules.' },
  emojis: { name: 'Émojis excessifs', reason: 'trop d\'émojis dans ce message.' },
  mentions: { name: 'Mentions excessives', reason: 'trop de mentions dans ce message.' },
  pings: { name: 'Pings interdits', reason: 'ce membre ou ce rôle ne doit pas être mentionné.' },
  spam: { name: 'Spam de messages', reason: 'merci de ne pas spammer.' },
  markdown: { name: 'Markdown interdit', reason: 'mise en forme abusive (spoilers, titres ou blocs de code).' },
  accountAge: { name: 'Âge minimum du compte' },
  hacked: { name: 'Compte piraté' },
};

// ─── Lecture de la config (avec reprise des anciens réglages) ─────────────────

const plain = (v) => (v && typeof v.toObject === 'function' ? v.toObject() : v || {});

/** Règles effectives. Les anciens champs (badWords, antiLinks, antiSpam) servent de valeurs de départ. */
export function rulesOf(automod = {}) {
  const r = plain(automod.rules);
  const has = (k) => r[k] && Object.keys(r[k]).length;
  const legacyAction = (a) => ({ delete: 'delete', delete_warn: 'warn', warn: 'warn', mute: 'timeout', kick: 'kick', none: 'warn' }[a] || 'warn');
  const out = { ...r };
  if (!has('words') && automod.badWords) out.words = { enabled: !!automod.badWords.enabled, list: automod.badWords.list || [], wholeWord: true, action: legacyAction(automod.badWords.action), timeoutMinutes: 10 };
  if (!has('links') && automod.antiLinks) out.links = { enabled: !!automod.antiLinks.enabled, allowedDomains: automod.antiLinks.allowedDomains || [], action: 'warn', timeoutMinutes: 10 };
  if (!has('invites') && automod.antiLinks) out.invites = { enabled: !!automod.antiLinks.enabled && !automod.antiLinks.allowInvites, allowOwn: true, action: 'warn', timeoutMinutes: 10 };
  if (!has('spam') && automod.antiSpam) out.spam = { enabled: !!automod.antiSpam.enabled, limit: automod.antiSpam.limit || 5, seconds: automod.antiSpam.timeframe || 7, duplicates: 3, action: legacyAction(automod.antiSpam.action), timeoutMinutes: Math.round((automod.antiSpam.punishmentTime || 600) / 60) };
  return out;
}

// ─── Détecteurs (fonctions pures, testables) ──────────────────────────────────

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const fold = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/** Renvoie le mot trouvé, ou null. Insensible aux accents et à la casse. */
export function findBadWord(content, list = [], wholeWord = true) {
  const text = fold(content);
  for (const raw of list) {
    const w = fold(raw).trim();
    if (!w) continue;
    const re = wholeWord
      ? new RegExp(`(^|[^\\p{L}\\p{N}_])${escapeRegex(w)}($|[^\\p{L}\\p{N}_])`, 'u')
      : new RegExp(escapeRegex(w), 'u');
    if (re.test(text)) return raw;
  }
  return null;
}

export const INVITE_RE = /(?:discord(?:app)?\.com\/invite|discord\.gg|dsc\.gg)\/([\w-]{2,32})/gi;
const URL_RE = /\bhttps?:\/\/[^\s<>]+|\bwww\.[^\s<>]+/gi;

export const inviteCodes = (text) => [...String(text || '').matchAll(INVITE_RE)].map(m => m[1]);

/** Liens hors liste blanche (les invitations Discord sont gérées par leur propre règle). */
export function forbiddenLinks(content, allowed = []) {
  const domains = allowed.map(d => String(d).toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '')).filter(Boolean);
  const out = [];
  for (const u of String(content || '').match(URL_RE) || []) {
    if (new RegExp(INVITE_RE.source, 'i').test(u)) continue;
    let host = '';
    try { host = new URL(u.startsWith('http') ? u : `https://${u}`).hostname.toLowerCase().replace(/^www\./, ''); } catch { out.push(u); continue; }
    if (!domains.some(d => host === d.replace(/^www\./, '') || host.endsWith(`.${d.replace(/^www\./, '')}`))) out.push(u);
  }
  return out;
}

/** % de majuscules parmi les lettres (mentions, emojis et liens ignorés). */
export function capsRatio(content) {
  const text = String(content || '').replace(/<a?:\w+:\d+>|<[@#][!&]?\d+>|https?:\/\/\S+/g, '');
  const letters = [...text].filter(c => c.toLowerCase() !== c.toUpperCase());
  if (!letters.length) return { letters: 0, percent: 0 };
  const upper = letters.filter(c => c === c.toUpperCase()).length;
  return { letters: letters.length, percent: Math.round((upper / letters.length) * 100) };
}

const EMOJI_RE = /<a?:\w{2,32}:\d{17,20}>|\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic}|[\u{1F3FB}-\u{1F3FF}])*/gu;
export const countEmojis = (content) => (String(content || '').match(EMOJI_RE) || []).length;

export function markdownIssue(content, { maxSpoilers = 5, blockHeadings = true, maxCodeLines = 30 } = {}) {
  const text = String(content || '');
  const spoilers = (text.match(/\|\|[\s\S]+?\|\|/g) || []).length;
  if (maxSpoilers > 0 && spoilers > maxSpoilers) return `${spoilers} spoilers`;
  if (blockHeadings && /^\s{0,3}#{1,3}\s+\S/m.test(text)) return 'titre en markdown';
  if (maxCodeLines > 0) {
    for (const block of text.match(/```[\s\S]*?```/g) || []) {
      const lines = block.split('\n').length - 2;
      if (lines > maxCodeLines) return `bloc de code de ${lines} lignes`;
    }
  }
  return null;
}

// Textes d'arnaque typiques des comptes piratés (giveaways MrBeast, faux Nitro, casinos crypto…)
export const SCAM_RE = new RegExp([
  'mr\\.?\\s?beast', 'free\\s?nitro', 'nitro\\s?(?:for\\s)?free', 'steam\\s?gift', 'gift\\s?card',
  '\\$\\s?\\d{3,}(?:[.,]\\d{3})*\\s?(?:usd|usdt|bonus|reward|gift)?', '\\d{3,}\\s?\\$', '\\d{3,}\\s?usdt',
  'withdraw', 'promo\\s?code', 'casino\\s?(?:bonus|code|promo|gift)', 'crypto\\s?(?:giveaway|bonus)', 'first\\s\\d+\\s(?:people|users)',
  'claim\\s(?:your|now)', 'airdrop', '@everyone\\s.*(?:gift|nitro|free)', 'onlyfans', 'nudes?\\b', 'leaks?\\s(?:here|free)',
].join('|'), 'i');

export const looksLikeScam = (text) => SCAM_RE.test(String(text || ''));

// ─── Empreintes d'images (dHash) ──────────────────────────────────────────────

const hashCache = new Map();
/** Empreinte perceptive 64 bits : deux images visuellement identiques ont des empreintes proches. */
export async function imageHash(url) {
  if (hashCache.has(url)) return hashCache.get(url);
  const p = (async () => {
    const img = await loadImage(url);
    const c = createCanvas(9, 8);
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0, 9, 8);
    const d = ctx.getImageData(0, 0, 9, 8).data;
    const g = (x, y) => { const i = (y * 9 + x) * 4; return d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114; };
    let bits = 0n;
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) bits = (bits << 1n) | (g(x, y) > g(x + 1, y) ? 1n : 0n);
    return bits.toString(16).padStart(16, '0');
  })().catch(() => null);
  hashCache.set(url, p);
  if (hashCache.size > 2000) hashCache.delete(hashCache.keys().next().value);
  return p;
}
export function hamming(a, b) {
  let x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`), n = 0;
  while (x) { n += Number(x & 1n); x >>= 1n; }
  return n;
}

let knownScamHashes = [];
async function loadScamHashes() {
  knownScamHashes = (await ScamImage.find({}, { hash: 1 }).lean().catch(() => [])).map(d => d.hash);
}
const isKnownScam = (h) => !!h && knownScamHashes.some(k => hamming(k, h) <= 6);

const imageAttachments = (message) => [...message.attachments.values()]
  .filter(a => (a.contentType || '').startsWith('image/') || /\.(png|jpe?g|webp|gif)$/i.test(a.name || ''))
  .slice(0, 6);
// Le proxy Discord renvoie une miniature : bien plus léger que l'image d'origine
const thumbUrl = (a) => `${a.proxyURL}${a.proxyURL.includes('?') ? '&' : '?'}width=64&height=64`;

// ─── Mémoire des messages récents (spam et comptes piratés) ───────────────────

const recent = new Map(); // `${guildId}:${userId}` → [{ id, channelId, ts, fp, text }]
setInterval(() => {
  const cutoff = Date.now() - 5 * 60 * 1000;
  for (const [k, list] of recent) {
    const kept = list.filter(m => m.ts > cutoff);
    if (kept.length) recent.set(k, kept); else recent.delete(k);
  }
}, 60 * 1000).unref();

/** Empreinte d'un message : texte simplifié + pièces jointes (nom et taille). */
export function fingerprint(text, attachments = []) {
  const t = fold(text).replace(/\s+/g, ' ').trim();
  const a = attachments.map(x => `${x.name}:${x.size}`).sort().join('|');
  return t || a ? `${t}#${a}` : '';
}

function remember(message) {
  const key = `${message.guildId}:${message.author.id}`;
  const list = recent.get(key) || [];
  const entry = {
    id: message.id, channelId: message.channelId, ts: Date.now(), text: message.content,
    fp: fingerprint(message.content, [...message.attachments.values()]),
    risky: message.attachments.size > 0 || /https?:\/\/|www\./i.test(message.content),
  };
  list.push(entry);
  if (list.length > 50) list.shift();
  recent.set(key, list);
  return list;
}

// ─── Actions ──────────────────────────────────────────────────────────────────

async function sendLog(guild, automod, payload) {
  if (!automod.modLogChannelId) return null;
  const ch = guild.channels.cache.get(automod.modLogChannelId);
  if (!ch?.isTextBased?.()) return null;
  return ch.send({ allowedMentions: { parse: [] }, ...payload }).catch(() => null);
}

async function warnUser(message, reason) {
  const warn = await message.channel
    .send({ content: `⚠️ ${message.author}, ${reason}`, allowedMentions: { users: [message.author.id] } })
    .catch(() => null);
  if (warn) setTimeout(() => warn.delete().catch(() => {}), 8000);
}

const ACTION_LABEL = { delete: 'message supprimé', warn: 'supprimé + avertissement', timeout: 'supprimé + exclusion temporaire', kick: 'supprimé + expulsion', ban: 'bannissement' };

async function applyMessageAction(message, automod, ruleKey, rule, detail, extraMessageIds = []) {
  const action = rule.action || 'warn';
  await message.delete().catch(() => {});
  for (const { channelId, id } of extraMessageIds) {
    if (id === message.id) continue;
    await message.guild.channels.cache.get(channelId)?.messages?.delete(id).catch(() => {});
  }
  if (action !== 'delete') await warnUser(message, RULES[ruleKey].reason);
  const member = message.member;
  const minutes = Math.min(40320, Math.max(1, Number(rule.timeoutMinutes) || 10));
  if (action === 'timeout' && member?.moderatable) await member.timeout(minutes * 60000, `Auto-modération : ${RULES[ruleKey].name}`).catch(e => LOG('timeout', e.message));
  if (action === 'kick' && member?.kickable) await member.kick(`Auto-modération : ${RULES[ruleKey].name}`).catch(e => LOG('kick', e.message));

  const embed = new EmbedBuilder()
    .setColor(0xf0b232)
    .setAuthor({ name: message.author.tag, iconURL: message.author.displayAvatarURL() })
    .setTitle(`🛡️ ${RULES[ruleKey].name}`)
    .setDescription(message.content ? `>>> ${message.content.slice(0, 900)}` : '*(pas de texte)*')
    .addFields(
      { name: 'Membre', value: `${message.author} (\`${message.author.id}\`)`, inline: true },
      { name: 'Salon', value: `${message.channel}`, inline: true },
      { name: 'Action', value: `${ACTION_LABEL[action] || action}${action === 'timeout' ? ` (${minutes} min)` : ''}`, inline: true },
    )
    .setTimestamp();
  if (detail) embed.addFields({ name: 'Détail', value: String(detail).slice(0, 1000) });
  await sendLog(message.guild, automod, { embeds: [embed] });
}

// ─── Comptes piratés ──────────────────────────────────────────────────────────

const incidents = new Map(); // id → { guildId, userId, hashes, ts }
setInterval(() => {
  const cutoff = Date.now() - 48 * 3600 * 1000;
  for (const [id, inc] of incidents) if (inc.ts < cutoff) incidents.delete(id);
}, 3600 * 1000).unref();
const handling = new Set(); // évite de traiter deux fois le même compte en même temps

/** Renvoie une raison si le message ressemble à un compte piraté, sinon null. */
async function checkHacked(message, rule, list) {
  const cfgChannels = Math.max(2, Number(rule.channels) || 3);
  const windowMs = Math.max(5, Number(rule.seconds) || 60) * 1000;
  const me = list[list.length - 1];
  const images = imageAttachments(message);

  // 1. Image d'arnaque déjà confirmée par un modérateur
  if (rule.learnedImages !== false && knownScamHashes.length && images.length) {
    const hashes = await Promise.all(images.map(a => imageHash(thumbUrl(a))));
    if (hashes.some(isKnownScam)) return { reason: 'image d\'arnaque déjà signalée', hashes };
  }
  // 2. Texte d'arnaque typique + image ou lien
  if (rule.keywords !== false && me.risky && looksLikeScam(message.content)) return { reason: 'message d\'arnaque typique (giveaway, nitro, crypto…)' };
  // 3. Le même message avec image ou lien dans plusieurs salons en peu de temps
  if (me.risky && me.fp) {
    const same = list.filter(m => m.fp === me.fp && Date.now() - m.ts < windowMs);
    const channels = new Set(same.map(m => m.channelId));
    if (channels.size >= cfgChannels) return { reason: `même message envoyé dans ${channels.size} salons en moins de ${Math.round(windowMs / 1000)} s` };
  }
  return null;
}

async function handleHacked(message, automod, rule, list, found) {
  const key = `${message.guildId}:${message.author.id}`;
  if (handling.has(key)) { await message.delete().catch(() => {}); return; }
  handling.add(key);
  setTimeout(() => handling.delete(key), 30000);

  const member = message.member;
  const action = rule.action || 'timeout';
  const minutes = Math.min(40320, Math.max(1, Number(rule.timeoutMinutes) || 1440));

  // Empreintes des images, pour pouvoir les « apprendre » depuis l'alerte
  const images = imageAttachments(message);
  const hashes = found.hashes || (images.length ? (await Promise.all(images.map(a => imageHash(thumbUrl(a))))).filter(Boolean) : []);

  // On efface tout ce que le compte a envoyé avec image ou lien ces 5 dernières minutes
  const toDelete = list.filter(m => m.risky || m.id === message.id);
  let deleted = 0;
  for (const m of toDelete) {
    const ch = message.guild.channels.cache.get(m.channelId);
    if (await ch?.messages?.delete(m.id).then(() => true).catch(() => false)) deleted++;
  }
  recent.delete(key);

  if (rule.dm !== false) {
    await message.author.send({
      content: `⚠️ **Ton compte semble avoir été piraté** : il vient d'envoyer des messages d'arnaque sur **${message.guild.name}**.\n`
        + '1. Change ton mot de passe Discord tout de suite.\n'
        + '2. Active la double authentification (Paramètres → Mon compte).\n'
        + '3. Déconnecte les autres sessions (Paramètres → Appareils).\n'
        + '4. Ne scanne jamais de QR code et ne lance aucun « jeu » ou fichier envoyé par un inconnu.\n'
        + 'Les modérateurs du serveur ont été prévenus.',
    }).catch(() => {});
  }

  let done = 'aucune sanction (permissions insuffisantes)';
  const reason = `Compte probablement piraté : ${found.reason}`;
  if (action === 'ban' && member?.bannable) { await member.ban({ reason, deleteMessageSeconds: 3600 }).catch(() => {}); done = 'banni'; }
  else if (action === 'kick' && member?.kickable) { await member.kick(reason).catch(() => {}); done = 'expulsé'; }
  else if (member?.moderatable) { await member.timeout(minutes * 60000, reason).catch(() => {}); done = `exclu ${minutes >= 60 ? `${Math.round(minutes / 60)} h` : `${minutes} min`}`; }

  const incidentId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  incidents.set(incidentId, { guildId: message.guildId, userId: message.author.id, hashes, ts: Date.now() });

  const embed = new EmbedBuilder()
    .setColor(0xda373c)
    .setAuthor({ name: message.author.tag, iconURL: message.author.displayAvatarURL() })
    .setTitle('🚨 Compte probablement piraté')
    .setDescription(message.content ? `>>> ${message.content.slice(0, 700)}` : `*${images.length} image(s), pas de texte*`)
    .addFields(
      { name: 'Membre', value: `${message.author} (\`${message.author.id}\`)`, inline: true },
      { name: 'Sanction', value: done, inline: true },
      { name: 'Messages effacés', value: String(deleted), inline: true },
      { name: 'Pourquoi', value: found.reason },
    )
    .setFooter({ text: hashes.length ? '« C\'est une arnaque » mémorise ces images pour les bloquer partout.' : 'Un MP a été envoyé au membre pour l\'aider à sécuriser son compte.' })
    .setTimestamp();
  if (images[0]) embed.setThumbnail(images[0].proxyURL);

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`am:release:${message.author.id}`).setLabel('Débloquer').setEmoji('🔓').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`am:ban:${message.author.id}`).setLabel('Bannir').setEmoji('🔨').setStyle(ButtonStyle.Danger),
  );
  if (hashes.length) row.addComponents(new ButtonBuilder().setCustomId(`am:learn:${incidentId}`).setLabel('C\'est une arnaque').setEmoji('🧠').setStyle(ButtonStyle.Primary));
  await sendLog(message.guild, automod, { embeds: [embed], components: [row] });
  LOG(`Compte piraté détecté : ${message.author.tag} sur ${message.guild.name} (${found.reason}), ${deleted} message(s) effacé(s).`);
}

/** Boutons des alertes (am:release / am:ban / am:learn). */
export async function handleAutomodButton(interaction) {
  const [, kind, arg] = interaction.customId.split(':');
  const perms = interaction.memberPermissions;
  const deny = (t) => interaction.reply({ content: t, flags: MessageFlags.Ephemeral });

  if (kind === 'release') {
    if (!perms?.has(PermissionFlagsBits.ModerateMembers)) return deny('🚫 Il faut la permission « Exclure temporairement des membres ».');
    const m = await interaction.guild.members.fetch(arg).catch(() => null);
    if (!m) return deny('Ce membre n\'est plus sur le serveur.');
    await m.timeout(null, `Débloqué par ${interaction.user.tag}`).catch(() => {});
    return interaction.reply({ content: `🔓 ${m} a été débloqué par ${interaction.user}.`, allowedMentions: { parse: [] } });
  }
  if (kind === 'ban') {
    if (!perms?.has(PermissionFlagsBits.BanMembers)) return deny('🚫 Il faut la permission « Bannir des membres ».');
    await interaction.guild.members.ban(arg, { reason: `Compte piraté, banni par ${interaction.user.tag}`, deleteMessageSeconds: 3600 }).catch(() => {});
    return interaction.reply({ content: `🔨 <@${arg}> a été banni par ${interaction.user}.`, allowedMentions: { parse: [] } });
  }
  if (kind === 'learn') {
    if (!perms?.has(PermissionFlagsBits.ManageMessages)) return deny('🚫 Il faut la permission « Gérer les messages ».');
    const inc = incidents.get(arg);
    if (!inc) return deny('⌛ Alerte trop ancienne (ou bot redémarré) : les images ne sont plus en mémoire.');
    for (const hash of inc.hashes) {
      await ScamImage.updateOne({ hash }, { $setOnInsert: { hash, guildId: inc.guildId, addedBy: interaction.user.id } }, { upsert: true }).catch(() => {});
    }
    await loadScamHashes();
    incidents.delete(arg);
    return interaction.reply({ content: `🧠 ${inc.hashes.length} image(s) mémorisée(s) par ${interaction.user} : elles seront bloquées immédiatement à l'avenir.`, allowedMentions: { parse: [] } });
  }
}
export const isAutomodButton = (i) => i.isButton() && i.customId.startsWith('am:');

// ─── Clic droit → Applications → « Signaler une arnaque » ─────────────────────

export const REPORT_SCAM_NAME = 'Signaler une arnaque';
export const reportScamCommand = new ContextMenuCommandBuilder()
  .setName(REPORT_SCAM_NAME)
  .setType(ApplicationCommandType.Message)
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
  .setContexts(InteractionContextType.Guild);

/**
 * Un modo signale un message d'arnaque que le bot n'a pas détecté :
 * les images sont apprises (bloquées partout ensuite), le message et les autres envois récents
 * du compte avec image ou lien sont effacés, et l'auteur est sanctionné comme un compte piraté.
 */
export async function handleReportScam(interaction) {
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageMessages)) {
    return interaction.reply({ content: '🚫 Il faut la permission « Gérer les messages ».', flags: MessageFlags.Ephemeral });
  }
  const message = interaction.targetMessage;
  if (message.author.id === interaction.client.user.id || message.author.bot) {
    return interaction.reply({ content: '🤖 On ne peut pas signaler un message de bot.', flags: MessageFlags.Ephemeral });
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  // 1. Apprendre les images (miniature via le proxy Discord, sinon l'image d'origine)
  const images = imageAttachments(message);
  const hashes = [];
  for (const a of images) {
    const h = (await imageHash(thumbUrl(a))) || (await imageHash(a.url));
    if (h) hashes.push(h);
  }
  let learned = 0;
  for (const hash of hashes) {
    const r = await ScamImage.updateOne({ hash }, { $setOnInsert: { hash, guildId: message.guildId, addedBy: interaction.user.id } }, { upsert: true }).catch(() => null);
    if (r?.upsertedCount) learned++;
  }
  if (hashes.length) await loadScamHashes();

  // 2. Effacer le message et les autres envois récents du compte avec image ou lien
  const key = `${message.guildId}:${message.author.id}`;
  const others = (recent.get(key) || []).filter(m => m.risky && m.id !== message.id);
  let deleted = (await message.delete().then(() => 1).catch(() => 0));
  for (const m of others) {
    if (await message.guild.channels.cache.get(m.channelId)?.messages?.delete(m.id).then(() => true).catch(() => false)) deleted++;
  }
  recent.delete(key);

  // 3. Sanctionner l'auteur avec les réglages « Comptes piratés » (exclusion 24 h par défaut)
  const conf = await getGuildConfig(message.guildId).catch(() => null);
  const automod = conf?.automod || {};
  const rule = rulesOf(automod).hacked || {};
  const member = message.member || await message.guild.members.fetch(message.author.id).catch(() => null);
  const action = rule.action || 'timeout';
  const minutes = Math.min(40320, Math.max(1, Number(rule.timeoutMinutes) || 1440));
  const reason = `Arnaque signalée par ${interaction.user.tag}`;
  let done = 'aucune sanction (membre parti ou rôle trop haut)';
  if (member && member.id !== message.guild.ownerId) {
    if (action === 'ban' && member.bannable) { await member.ban({ reason, deleteMessageSeconds: 3600 }).catch(() => {}); done = 'banni'; }
    else if (action === 'kick' && member.kickable) { await member.kick(reason).catch(() => {}); done = 'expulsé'; }
    else if (member.moderatable) { await member.timeout(minutes * 60000, reason).catch(() => {}); done = `exclu ${minutes >= 60 ? `${Math.round(minutes / 60)} h` : `${minutes} min`}`; }
  }
  if (rule.dm !== false && member) {
    await message.author.send({
      content: `⚠️ **Ton compte semble avoir été piraté** : un message d'arnaque a été envoyé depuis ton compte sur **${message.guild.name}**.\n`
        + '1. Change ton mot de passe Discord tout de suite.\n2. Active la double authentification (Paramètres → Mon compte).\n'
        + '3. Déconnecte les autres sessions (Paramètres → Appareils).\nLes modérateurs du serveur ont été prévenus.',
    }).catch(() => {});
  }

  // 4. Trace dans le salon de signalement
  const embed = new EmbedBuilder()
    .setColor(0xda373c)
    .setAuthor({ name: message.author.tag, iconURL: message.author.displayAvatarURL() })
    .setTitle('🧠 Arnaque signalée manuellement')
    .setDescription(message.content ? `>>> ${message.content.slice(0, 700)}` : `*${images.length} image(s), pas de texte*`)
    .addFields(
      { name: 'Membre', value: `${message.author} (\`${message.author.id}\`)`, inline: true },
      { name: 'Sanction', value: done, inline: true },
      { name: 'Messages effacés', value: String(deleted), inline: true },
      { name: 'Signalé par', value: `${interaction.user}`, inline: true },
      { name: 'Images apprises', value: hashes.length ? `${learned} nouvelle(s) sur ${hashes.length}` : images.length ? 'images illisibles' : 'aucune (pas d\'image)', inline: true },
    )
    .setTimestamp();
  if (images[0]) embed.setThumbnail(images[0].proxyURL);
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`am:release:${message.author.id}`).setLabel('Débloquer').setEmoji('🔓').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`am:ban:${message.author.id}`).setLabel('Bannir').setEmoji('🔨').setStyle(ButtonStyle.Danger),
  );
  await sendLog(message.guild, automod, { embeds: [embed], components: [row] });

  const imgText = images.length
    ? (hashes.length ? `🧠 ${hashes.length} image(s) mémorisée(s)${learned < hashes.length ? ` (${hashes.length - learned} déjà connue(s))` : ''} : elles seront bloquées dès leur prochain envoi${rule.enabled ? '' : ', **à condition d\'activer « Comptes piratés » dans l\'auto-modération**'}.` : '⚠️ Impossible de lire les images (elles ont peut-être déjà été supprimées).')
    : 'ℹ️ Pas d\'image dans ce message : rien à apprendre.';
  LOG(`Arnaque signalée par ${interaction.user.tag} : ${message.author.tag}, ${hashes.length} image(s), ${deleted} message(s) effacé(s).`);
  return interaction.editReply(`✅ Message${deleted > 1 ? 's' : ''} effacé${deleted > 1 ? 's' : ''} (${deleted}), auteur ${done}.\n${imgText}`);
}

// ─── Invitations de son propre serveur ────────────────────────────────────────

const inviteGuild = new Map(); // code → guildId | null
async function isOwnInvite(client, guildId, code) {
  if (!inviteGuild.has(code)) {
    const inv = await client.fetchInvite(code).catch(() => null);
    inviteGuild.set(code, inv?.guild?.id || null);
    if (inviteGuild.size > 1000) inviteGuild.delete(inviteGuild.keys().next().value);
  }
  return inviteGuild.get(code) === guildId;
}

// ─── Point d'entrée : chaque message ─────────────────────────────────────────

/**
 * @returns {Promise<boolean>} true si le message a été supprimé
 */
export async function handleAutomod(client, message, guildConfig) {
  const automod = guildConfig?.automod;
  if (!automod?.enabled) return false;
  if (!message.guild || message.author?.bot || !message.member) return false;
  const rules = rulesOf(automod);
  const list = remember(message);

  // Comptes piratés : vérifié pour tout le monde sauf le propriétaire du serveur
  if (rules.hacked?.enabled && message.author.id !== message.guild.ownerId) {
    const found = await checkHacked(message, rules.hacked, list);
    if (found) { await handleHacked(message, automod, rules.hacked, list, found); return true; }
  }

  if (message.member.permissions.has(PermissionFlagsBits.ManageMessages)) return false;
  if ((automod.ignoredChannels || []).includes(message.channelId)) return false;
  if ((automod.ignoredChannels || []).includes(message.channel?.parentId)) return false;
  if (message.member.roles.cache.some(role => (automod.ignoredRoles || []).includes(role.id))) return false;

  const text = message.content || '';
  const hit = async (key, detail, extra) => { await applyMessageAction(message, automod, key, rules[key], detail, extra); return true; };

  const r = rules;
  if (r.words?.enabled) {
    const w = findBadWord(text, r.words.list, r.words.wholeWord !== false);
    if (w) return hit('words', `Mot : ||${w}||`);
  }
  if (r.invites?.enabled) {
    for (const code of inviteCodes(text)) {
      if (r.invites.allowOwn !== false && await isOwnInvite(client, message.guildId, code)) continue;
      return hit('invites', `Invitation : \`${code}\``);
    }
  }
  if (r.links?.enabled) {
    const bad = forbiddenLinks(text, r.links.allowedDomains);
    if (bad.length) return hit('links', bad.slice(0, 3).join('\n'));
  }
  if (r.pings?.enabled) {
    const users = new Set(r.pings.users || []), roles = new Set(r.pings.roles || []);
    const repliedId = message.mentions.repliedUser?.id;
    const pingedUser = [...message.mentions.users.keys()].find(id => users.has(id) && !(r.pings.allowReplies !== false && id === repliedId && !text.includes(id)));
    const pingedRole = [...message.mentions.roles.keys()].find(id => roles.has(id));
    if (pingedUser || pingedRole) return hit('pings', pingedUser ? `<@${pingedUser}>` : `<@&${pingedRole}>`);
  }
  if (r.mentions?.enabled) {
    const n = message.mentions.users.filter(u => !u.bot).size + message.mentions.roles.size + (message.mentions.everyone ? 1 : 0);
    if (n > Math.max(1, Number(r.mentions.max) || 5)) return hit('mentions', `${n} mentions`);
  }
  if (r.caps?.enabled) {
    const { letters, percent } = capsRatio(text);
    if (letters >= Math.max(4, Number(r.caps.minLength) || 12) && percent >= Math.min(100, Math.max(50, Number(r.caps.percent) || 70))) return hit('caps', `${percent} % de majuscules`);
  }
  if (r.emojis?.enabled) {
    const n = countEmojis(text);
    if (n > Math.max(1, Number(r.emojis.max) || 10)) return hit('emojis', `${n} émojis`);
  }
  if (r.markdown?.enabled) {
    const issue = markdownIssue(text, r.markdown);
    if (issue) return hit('markdown', issue);
  }
  if (r.spam?.enabled) {
    const windowMs = Math.max(1, Number(r.spam.seconds) || 7) * 1000;
    const inWindow = list.filter(m => Date.now() - m.ts < windowMs);
    const me = list[list.length - 1];
    const dupes = me.fp ? list.filter(m => m.fp === me.fp && Date.now() - m.ts < 30000) : [];
    const tooFast = inWindow.length > Math.max(2, Number(r.spam.limit) || 5);
    const tooMany = Number(r.spam.duplicates) > 1 && dupes.length >= Number(r.spam.duplicates);
    if (tooFast || tooMany) {
      recent.delete(`${message.guildId}:${message.author.id}`); // pas de double sanction
      return hit('spam', tooFast ? `${inWindow.length} messages en ${windowMs / 1000} s` : `même message ${dupes.length} fois`, tooFast ? inWindow : dupes);
    }
  }
  return false;
}

// ─── Arrivées : âge minimum du compte ─────────────────────────────────────────

async function onMemberJoin(member) {
  const conf = await getGuildConfig(member.guild.id).catch(() => null);
  const automod = conf?.automod;
  if (!automod?.enabled || member.user.bot) return;
  const rule = rulesOf(automod).accountAge;
  if (!rule?.enabled) return;

  const ageDays = (Date.now() - member.user.createdTimestamp) / 86400000;
  const minDays = Math.max(1, Number(rule.days) || 7);
  if (ageDays >= minDays) return;

  const action = rule.action || 'kick';
  const reason = `Compte trop récent (${ageDays < 1 ? 'moins d\'un jour' : `${Math.floor(ageDays)} j`}, minimum ${minDays} j)`;
  if (rule.dm !== false) {
    await member.send(`👋 Ton compte Discord est trop récent pour rejoindre **${member.guild.name}** (minimum ${minDays} jour${minDays > 1 ? 's' : ''}). Reviens un peu plus tard !`).catch(() => {});
  }
  let done = 'aucune (permissions insuffisantes)';
  const minutes = Math.min(40320, Math.max(1, Number(rule.timeoutMinutes) || 1440));
  if (action === 'ban' && member.bannable) { await member.ban({ reason }).catch(() => {}); done = 'banni'; }
  else if (action === 'timeout' && member.moderatable) { await member.timeout(minutes * 60000, reason).catch(() => {}); done = `exclu ${Math.round(minutes / 60)} h`; }
  else if (member.kickable) { await member.kick(reason).catch(() => {}); done = 'expulsé'; }

  await sendLog(member.guild, automod, {
    embeds: [new EmbedBuilder().setColor(0xf0b232).setTitle('🛡️ Âge minimum du compte')
      .setAuthor({ name: member.user.tag, iconURL: member.user.displayAvatarURL() })
      .setDescription(`${member} (\`${member.id}\`) : compte créé <t:${Math.floor(member.user.createdTimestamp / 1000)}:R>.`)
      .addFields({ name: 'Action', value: done, inline: true }, { name: 'Minimum', value: `${minDays} jour(s)`, inline: true })
      .setTimestamp()],
  });
}

let started = false;
export function startAutomod(client) {
  if (started) return;
  started = true;
  loadScamHashes().then(() => LOG(`${knownScamHashes.length} image(s) d'arnaque connue(s).`));
  client.on(Events.GuildMemberAdd, (m) => onMemberJoin(m).catch(e => LOG('arrivée', e.message)));
}
