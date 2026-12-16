import mongoose from 'mongoose';

/**
 * Bilan d'une année pour un serveur (heure de Paris). Jamais supprimé : c'est la base du « Wrapped ».
 * Mis à jour en même temps que les statistiques quotidiennes (src/features/stats.js).
 */
const guildYearStatSchema = new mongoose.Schema({
  guildId: { type: String, required: true },
  year: { type: Number, required: true },
  messages: { type: Number, default: 0 },
  joins: { type: Number, default: 0 },
  leaves: { type: Number, default: 0 },
  voiceMinutes: { type: Number, default: 0 },
  months: { type: Map, of: Number, default: {} },     // '01'..'12' → messages
  days: { type: Map, of: Number, default: {} },       // '12-25' → messages
  hours: { type: Map, of: Number, default: {} },      // '0'..'23' → messages
  weekdays: { type: Map, of: Number, default: {} },   // '1' (lundi)..'7' (dimanche) → messages
  channels: { type: Map, of: Number, default: {} },   // salon → messages
  users: { type: Map, of: Number, default: {} },      // membre → messages
  voiceUsers: { type: Map, of: Number, default: {} }, // membre → minutes en vocal
  emojis: { type: Map, of: Number, default: {} },     // emoji → utilisations
}, { versionKey: false });

guildYearStatSchema.index({ guildId: 1, year: 1 }, { unique: true });

export default mongoose.model('GuildYearStat', guildYearStatSchema);
