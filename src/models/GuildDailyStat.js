import mongoose from 'mongoose';

/**
 * Une ligne par serveur et par jour (heure de Paris).
 * Les compteurs sont incrémentés par lots depuis src/features/stats.js.
 */
const guildDailyStatSchema = new mongoose.Schema({
  guildId: { type: String, required: true },
  day: { type: String, required: true },            // 'YYYY-MM-DD'
  messages: { type: Number, default: 0 },
  joins: { type: Number, default: 0 },
  leaves: { type: Number, default: 0 },
  voiceMinutes: { type: Number, default: 0 },
  members: { type: Number, default: 0 },            // nombre de membres relevé ce jour-là
  hours: { type: Map, of: Number, default: {} },    // '0'..'23' → messages
  channels: { type: Map, of: Number, default: {} }, // salon → messages
  users: { type: Map, of: Number, default: {} },    // membre → messages
  voiceUsers: { type: Map, of: Number, default: {} }, // membre → minutes en vocal
}, { versionKey: false });

guildDailyStatSchema.index({ guildId: 1, day: 1 }, { unique: true });
// Ménage automatique : on garde un peu plus d'un an d'historique
guildDailyStatSchema.add({ expiresAt: { type: Date } });
guildDailyStatSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default mongoose.model('GuildDailyStat', guildDailyStatSchema);
