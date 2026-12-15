import {
  SlashCommandBuilder, InteractionContextType, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle,
  StringSelectMenuBuilder, ModalBuilder, TextInputBuilder, TextInputStyle, MessageFlags, PermissionFlagsBits,
} from 'discord.js';

/**
 * Jeu du pendu, joué dans un embed.
 *
 *  /pendu                    → mot au hasard, tout le salon peut jouer
 *  /pendu joueurs:moi        → partie solo, seul le lanceur peut jouer
 *  /pendu difficulte:…       → facile (8 erreurs, mots courts) · normal (6) · difficile (6, mots longs)
 *  /pendu mot:…              → tu choisis le mot et les autres le cherchent (tu ne peux pas jouer)
 *
 * On joue en tapant une lettre dans le salon (ou en répondant au message avec le mot entier).
 * Deux menus (A–M et N–Z) servent d'alternative, pratique sur mobile. Le bouton « Proposer le mot » ouvre une fenêtre pour tenter le mot entier
 * (une mauvaise réponse coûte une vie). Les parties sont gardées en mémoire : elles s'arrêtent
 * après 10 minutes sans action, ou si le bot redémarre.
 */

const IDLE_MS = 10 * 60 * 1000;
const games = new Map(); // messageId → partie
const busyChannels = new Map(); // channelId → messageId de la partie en cours

// ─── Mots ─────────────────────────────────────────────────────────────────────

const WORDS = {
  facile: [
    'chat', 'chien', 'pomme', 'table', 'livre', 'soleil', 'lune', 'plage', 'neige', 'fleur', 'arbre', 'maison',
    'pizza', 'gateau', 'avion', 'train', 'velo', 'piano', 'robot', 'tigre', 'lion', 'zebre', 'requin', 'pirate',
    'tresor', 'chateau', 'dragon', 'sorcier', 'fusee', 'orange', 'banane', 'cerise', 'fraise', 'citron', 'carotte',
    'montagne', 'riviere', 'nuage', 'orage', 'etoile', 'manette', 'clavier', 'souris', 'ecran', 'casque', 'stylo',
    'cahier', 'jardin', 'bateau', 'camion', 'balle', 'ballon', 'cookie', 'crepe', 'fromage', 'baguette', 'chocolat',
  ],
  normal: [
    'aventure', 'labyrinthe', 'boussole', 'parapluie', 'trampoline', 'escargot', 'kangourou', 'pingouin', 'hibou',
    'crocodile', 'papillon', 'hamster', 'girafe', 'dauphin', 'volcan', 'cascade', 'tornade', 'galaxie', 'planete',
    'astronaute', 'microphone', 'streameur', 'discord', 'emoji', 'pseudo', 'serveur', 'moderateur', 'manga',
    'console', 'joystick', 'pixel', 'aquarium', 'bibliotheque', 'boulangerie', 'croissant', 'raclette', 'tartiflette',
    'ratatouille', 'champignon', 'citrouille', 'sapin', 'cadeau', 'guirlande', 'bonhomme', 'flocon', 'chaussette',
    'ninja', 'vampire', 'fantome', 'momie', 'zombie', 'licorne', 'phenix', 'chevalier', 'princesse', 'catapulte',
  ],
  difficile: [
    'anticonstitutionnellement', 'hippopotame', 'ornithorynque', 'xylophone', 'kaleidoscope', 'onomatopee',
    'abracadabrantesque', 'paradoxe', 'quintessence', 'rhinoceros', 'saxophone', 'synonyme', 'yaourt', 'whisky',
    'zigzag', 'jukebox', 'pyjama', 'kayak', 'oxygene', 'labyrinthique', 'photosynthese', 'electromagnetique',
    'hieroglyphe', 'chrysantheme', 'acquiescer', 'pneumonie', 'psychologie', 'archeologue', 'metamorphose',
    'transatlantique', 'imperceptible', 'cryptographie', 'algorithme', 'procrastination', 'circonvolution',
    'philanthrope', 'misanthrope', 'esquimau', 'eucalyptus', 'thermometre', 'stethoscope', 'parallelepipede',
  ],
};

const LIVES = { facile: 8, normal: 6, difficile: 6 };
const DIFF_LABEL = { facile: '🟢 Facile', normal: '🟡 Normal', difficile: '🔴 Difficile' };

// Le pendu se dessine en 7 étapes (0 à 6 erreurs « visuelles »)
const STAGES = [
  ['  +---+', '  |   |', '      |', '      |', '      |', '      |', '========='],
  ['  +---+', '  |   |', '  O   |', '      |', '      |', '      |', '========='],
  ['  +---+', '  |   |', '  O   |', '  |   |', '      |', '      |', '========='],
  ['  +---+', '  |   |', '  O   |', ' /|   |', '      |', '      |', '========='],
  ['  +---+', '  |   |', '  O   |', ' /|\\  |', '      |', '      |', '========='],
  ['  +---+', '  |   |', '  O   |', ' /|\\  |', ' /    |', '      |', '========='],
  ['  +---+', '  |   |', '  O   |', ' /|\\  |', ' / \\  |', '      |', '========='],
].map(l => l.join('\n'));

// ─── Utilitaires ──────────────────────────────────────────────────────────────

/** "Éléphant" → "ELEPHANT" (accents retirés, majuscules) */
export const normalize = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '')
  .replace(/œ/gi, 'oe').replace(/æ/gi, 'ae').toUpperCase().trim();

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
const isLetter = (c) => c >= 'A' && c <= 'Z';

/** Valide un mot personnalisé : lettres, espaces, tirets et apostrophes, avec au moins 3 lettres. */
export function validateCustomWord(raw) {
  const w = normalize(raw).replace(/\s+/g, ' ');
  if (!/^[A-Z][A-Z' -]*[A-Z]$/.test(w)) return null;
  const letters = w.split('').filter(isLetter);
  if (letters.length < 3 || w.length > 40) return null;
  return w;
}

export function maskWord(word, guessed) {
  return word.split('').map(c => (isLetter(c) ? (guessed.has(c) ? c : '_') : c === ' ' ? '  ' : c)).join(' ');
}

const isSolved = (g) => g.word.split('').filter(isLetter).every(c => g.guessed.has(c));
const stageFor = (g) => STAGES[Math.min(6, Math.round((g.errors / g.maxErrors) * 6))];

// ─── Affichage ────────────────────────────────────────────────────────────────

export function buildEmbed(g) {
  const lives = g.maxErrors - g.errors;
  const wrong = [...g.guessed].filter(c => !g.word.includes(c)).sort();
  const color = g.state === 'won' ? 0x23a55a : g.state === 'lost' ? 0xda373c : g.state === 'stopped' ? 0x80848e : 0x5865f2;

  let header = '';
  if (g.state === 'won') header = `🎉 **Bravo ${g.winnerId ? `<@${g.winnerId}>` : ''} !** Le mot était **${g.word}**.`;
  else if (g.state === 'lost') header = `💀 **Perdu !** Le mot était **${g.word}**.`;
  else if (g.state === 'stopped') header = `⏹️ Partie arrêtée${g.stopReason ? ` (${g.stopReason})` : ''}. Le mot était **${g.word}**.`;
  else header = g.solo ? `Partie solo de <@${g.ownerId}> : tape une lettre dans le salon (ou utilise les menus).` : g.customBy ? `Mot choisi par <@${g.customBy}> : tapez une lettre dans le salon pour le trouver !` : 'Tout le monde peut jouer : **tapez une lettre** dans le salon (ou utilisez les menus).';

  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle('🪢 Le pendu')
    .setDescription(`${header}\n\`\`\`\n${stageFor(g)}\n\`\`\`\n## \`${maskWord(g.word, g.state === 'playing' ? g.guessed : new Set(LETTERS))}\``)
    .addFields(
      { name: 'Vies', value: `${'❤️'.repeat(lives)}${'🖤'.repeat(g.errors)}  (${lives}/${g.maxErrors})`, inline: true },
      { name: 'Difficulté', value: g.customBy ? '✍️ Mot perso' : DIFF_LABEL[g.difficulty], inline: true },
      { name: 'Lettres ratées', value: wrong.length ? wrong.join(' ') : '—', inline: false },
    );

  if (g.lastAction) embed.addFields({ name: 'Dernier coup', value: g.lastAction, inline: false });

  // Contributeurs : qui a trouvé combien de lettres
  const top = [...g.scores.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
  if (top.length && !g.solo) embed.addFields({ name: 'Joueurs', value: top.map(([id, n]) => `<@${id}> · ${n} lettre${n > 1 ? 's' : ''}`).join('\n') });

  embed.setFooter({ text: g.state === 'playing' ? 'Pour proposer le mot entier : réponds à ce message ou clique sur 💡 · arrêt après 10 min sans action' : `${g.guessed.size} lettre(s) proposée(s)` });
  return embed;
}

function buildComponents(g) {
  if (g.state !== 'playing') return [];
  const menu = (id, from, to, placeholder) => {
    const opts = LETTERS.slice(from, to).filter(l => !g.guessed.has(l)).map(l => ({ label: l, value: l }));
    const sel = new StringSelectMenuBuilder().setCustomId(id).setPlaceholder(placeholder).setMinValues(1).setMaxValues(1);
    if (opts.length) sel.addOptions(opts);
    else sel.addOptions([{ label: '—', value: '_' }]).setDisabled(true).setPlaceholder('Toutes les lettres ont été jouées');
    return new ActionRowBuilder().addComponents(sel);
  };
  return [
    menu('hm:letter:1', 0, 13, '🔤 Lettres A à M'),
    menu('hm:letter:2', 13, 26, '🔤 Lettres N à Z'),
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('hm:word').setLabel('Proposer le mot').setEmoji('💡').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId('hm:stop').setLabel('Abandonner').setEmoji('🏳️').setStyle(ButtonStyle.Secondary),
    ),
  ];
}

const render = (g) => ({ embeds: [buildEmbed(g)], components: buildComponents(g), allowedMentions: { parse: [] } });

// ─── Fin de partie et inactivité ──────────────────────────────────────────────

function finish(g) {
  clearTimeout(g.timer);
  games.delete(g.messageId);
  if (busyChannels.get(g.channelId) === g.messageId) busyChannels.delete(g.channelId);
}

function armTimer(g) {
  const message = g.message;
  clearTimeout(g.timer);
  g.timer = setTimeout(async () => {
    if (g.state !== 'playing') return;
    g.state = 'stopped';
    g.stopReason = '10 minutes sans action';
    finish(g);
    await message.edit(render(g)).catch(() => {});
  }, IDLE_MS);
  g.timer.unref?.();
}

// ─── Logique de jeu (sans Discord, testable) ──────────────────────────────────

/** Joue une lettre. Renvoie 'already' | 'hit' | 'miss'. */
export function playLetter(g, letter, userId) {
  letter = normalize(letter);
  if (!isLetter(letter) || letter.length !== 1) return 'invalid';
  if (g.guessed.has(letter)) return 'already';
  g.guessed.add(letter);
  const count = g.word.split('').filter(c => c === letter).length;
  if (count) {
    g.scores.set(userId, (g.scores.get(userId) || 0) + count);
    g.lastAction = `<@${userId}> a trouvé **${letter}** (${count} fois) ✅`;
    if (isSolved(g)) { g.state = 'won'; g.winnerId = userId; }
    return 'hit';
  }
  g.errors++;
  g.lastAction = `<@${userId}> a proposé **${letter}** : raté ❌`;
  if (g.errors >= g.maxErrors) g.state = 'lost';
  return 'miss';
}

/** Propose le mot entier. Renvoie 'win' | 'miss'. */
export function playWord(g, guess, userId) {
  const clean = (s) => normalize(s).replace(/[^A-Z]/g, '');
  if (clean(guess) && clean(guess) === clean(g.word)) {
    for (const c of g.word) if (isLetter(c) && !g.guessed.has(c)) { g.guessed.add(c); g.scores.set(userId, (g.scores.get(userId) || 0) + 1); }
    g.state = 'won';
    g.winnerId = userId;
    g.lastAction = `<@${userId}> a trouvé le mot entier 💡`;
    return 'win';
  }
  g.errors++;
  g.lastAction = `<@${userId}> a proposé « ${String(guess).slice(0, 40)} » : raté ❌`;
  if (g.errors >= g.maxErrors) g.state = 'lost';
  return 'miss';
}

export function newGame({ word, difficulty = 'normal', ownerId, solo = false, customBy = null }) {
  return {
    word, difficulty, ownerId, solo, customBy,
    maxErrors: LIVES[difficulty] || 6,
    errors: 0,
    guessed: new Set(),
    scores: new Map(),
    state: 'playing',
    lastAction: null,
  };
}

// ─── Commande ─────────────────────────────────────────────────────────────────

export const hangmanCommand = new SlashCommandBuilder()
  .setName('pendu')
  .setDescription('Lance une partie de pendu dans ce salon.')
  .addStringOption(o => o.setName('joueurs').setDescription('Qui peut jouer ? (par défaut : tout le salon)')
    .addChoices({ name: 'Tout le salon', value: 'tous' }, { name: 'Seulement moi', value: 'moi' }))
  .addStringOption(o => o.setName('difficulte').setDescription('Difficulté du mot (par défaut : normal)')
    .addChoices({ name: 'Facile (8 vies)', value: 'facile' }, { name: 'Normal (6 vies)', value: 'normal' }, { name: 'Difficile (mots longs)', value: 'difficile' }))
  .addStringOption(o => o.setName('mot').setDescription('Choisis toi-même le mot à faire deviner (personne ne le verra)').setMaxLength(40))
  .setContexts(InteractionContextType.Guild);

export async function handleHangmanCommand(interaction) {
  const channelId = interaction.channelId;
  const running = busyChannels.get(channelId);
  if (running && games.has(running)) {
    const url = `https://discord.com/channels/${interaction.guildId}/${channelId}/${running}`;
    return interaction.reply({ content: `🪢 Une partie est déjà en cours dans ce salon : ${url}`, flags: MessageFlags.Ephemeral });
  }

  const difficulty = interaction.options.getString('difficulte') || 'normal';
  const custom = interaction.options.getString('mot');
  let solo = interaction.options.getString('joueurs') === 'moi';
  let word;
  let customBy = null;

  if (custom) {
    word = validateCustomWord(custom);
    if (!word) return interaction.reply({ content: '❌ Mot invalide : utilise au moins 3 lettres (espaces, tirets et apostrophes autorisés, 40 caractères max).', flags: MessageFlags.Ephemeral });
    customBy = interaction.user.id;
    solo = false; // un mot perso est fait pour être deviné par les autres
  } else {
    const list = WORDS[difficulty] || WORDS.normal;
    word = normalize(list[Math.floor(Math.random() * list.length)]);
  }

  const g = newGame({ word, difficulty, ownerId: interaction.user.id, solo, customBy });
  g.channelId = channelId;

  const reply = await interaction.reply({ ...render(g), withResponse: true });
  const message = reply.resource?.message || await interaction.fetchReply();
  g.messageId = message.id;
  g.message = message;
  games.set(message.id, g);
  busyChannels.set(channelId, message.id);
  armTimer(g);

  if (custom) {
    await interaction.followUp({ content: `✍️ Ta partie est lancée avec le mot **${word}**. Tu ne peux pas jouer, mais tu peux l'arrêter avec « Abandonner ».`, flags: MessageFlags.Ephemeral }).catch(() => {});
  }
}

// ─── Menus, boutons et fenêtre ────────────────────────────────────────────────

async function deny(interaction, content) {
  return interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => {});
}

export async function handleHangmanComponent(interaction) {
  const id = interaction.customId;
  const messageId = interaction.isModalSubmit() ? id.split(':')[2] : interaction.message.id;
  const g = games.get(messageId);

  if (!g || g.state !== 'playing') {
    const msg = '⌛ Cette partie est terminée (ou le bot a redémarré). Relance-en une avec `/pendu`.';
    if (interaction.isModalSubmit()) return deny(interaction, msg);
    // on retire les menus du vieux message, puis on prévient le joueur
    await interaction.update({ components: [] }).catch(() => {});
    return interaction.followUp({ content: msg, flags: MessageFlags.Ephemeral }).catch(() => {});
  }

  const uid = interaction.user.id;
  const isOwnerOrMod = uid === g.ownerId || interaction.memberPermissions?.has(PermissionFlagsBits.ManageMessages);

  // Arrêt : le lanceur ou un modérateur
  if (id === 'hm:stop') {
    if (!isOwnerOrMod) return deny(interaction, '🚫 Seul le lanceur de la partie (ou un modérateur) peut l\'arrêter.');
    g.state = 'stopped';
    g.stopReason = `par ${interaction.user.displayName || interaction.user.username}`;
    finish(g);
    return interaction.update(render(g));
  }

  // Qui peut jouer ?
  if (g.solo && uid !== g.ownerId) return deny(interaction, `🔒 C'est une partie solo de <@${g.ownerId}>. Lance la tienne avec \`/pendu\` !`);
  if (g.customBy && uid === g.customBy) return deny(interaction, '🙈 Tu as choisi le mot, tu ne peux pas jouer !');

  if (id === 'hm:word') {
    const modal = new ModalBuilder().setCustomId(`hm:guess:${messageId}`).setTitle('Proposer le mot')
      .addComponents(new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId('word').setLabel('Ta réponse (une erreur coûte une vie)').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(40),
      ));
    return interaction.showModal(modal);
  }

  if (id.startsWith('hm:guess:')) {
    playWord(g, interaction.fields.getTextInputValue('word'), uid);
    if (g.state !== 'playing') finish(g); else armTimer(g);
    // la fenêtre a été ouverte depuis le message du jeu : on peut le mettre à jour directement
    if (interaction.isFromMessage()) return interaction.update(render(g));
    await g.message.edit(render(g)).catch(() => {});
    return interaction.deferUpdate().catch(() => {});
  }

  if (id.startsWith('hm:letter:')) {
    const r = playLetter(g, interaction.values[0], uid);
    if (r === 'already' || r === 'invalid') return deny(interaction, '🔁 Cette lettre a déjà été jouée.');
    if (g.state !== 'playing') finish(g); else armTimer(g);
    return interaction.update(render(g));
  }
}

// ─── Saisie au clavier ────────────────────────────────────────────────────────

/**
 * Lettres et mots tapés dans le salon :
 *  - un message d'une seule lettre (« e », « É ») joue cette lettre ;
 *  - une réponse au message du jeu avec plusieurs lettres compte comme une proposition de mot.
 * Le message du joueur est ensuite supprimé (si le bot en a le droit) pour garder le salon propre ;
 * sinon le bot réagit ✅ / ❌.
 * Renvoie true si le message a été utilisé par le jeu.
 */
export async function handleHangmanMessage(message) {
  const messageId = busyChannels.get(message.channelId);
  const g = messageId && games.get(messageId);
  if (!g || g.state !== 'playing') return false;

  const text = message.content.trim();
  const isReply = message.reference?.messageId === messageId;
  const letter = normalize(text);
  const isSingleLetter = letter.length === 1 && isLetter(letter);
  if (!isSingleLetter && !(isReply && text.length >= 2 && text.length <= 40)) return false;

  const uid = message.author.id;
  // joueurs non autorisés : le message est ignoré par le jeu
  if ((g.solo && uid !== g.ownerId) || (g.customBy && uid === g.customBy)) return false;

  let result;
  if (isSingleLetter) {
    result = playLetter(g, letter, uid);
    if (result === 'already') { await message.react('🔁').catch(() => {}); return true; }
  } else {
    result = playWord(g, text, uid) === 'win' ? 'hit' : 'miss';
  }

  if (g.state !== 'playing') finish(g); else armTimer(g);
  await g.message.edit(render(g)).catch(() => {});

  const canDelete = message.channel.permissionsFor?.(message.guild.members.me)?.has(PermissionFlagsBits.ManageMessages);
  if (canDelete) await message.delete().catch(() => {});
  else await message.react(result === 'hit' ? '✅' : '❌').catch(() => {});
  return true;
}

export const isHangmanInteraction = (interaction) => String(interaction.customId || '').startsWith('hm:');
