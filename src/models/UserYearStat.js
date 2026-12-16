import mongoose from 'mongoose';

/**
 * Bilan d'une année pour un membre sur un serveur (heure de Paris). Jamais supprimé.
 * Sert au /wrapped personnel : heure de pointe, salon préféré, emojis, vocal…
 */
const userYearStatSchema = new mongoose.Schema({
  guildId: { type: String, required: true },
  userId: { type: String, required: true },
  year: { type: Number, required: true },
  messages: { type: Number, default: 0 },
  voiceMinutes: { type: Number, default: 0 },
  months: { type: Map, of: Number, default: {} },    // '01'..'12' → messages
  days: { type: Map, of: Number, default: {} },      // '12-25' → messages
  hours: { type: Map, of: Number, default: {} },     // '0'..'23' → messages
  weekdays: { type: Map, of: Number, default: {} },  // '1' (lundi)..'7' → messages
  channels: { type: Map, of: Number, default: {} },  // salon → messages
  emojis: { type: Map, of: Number, default: {} },    // emoji → messages
}, { versionKey: false });

userYearStatSchema.index({ guildId: 1, year: 1, userId: 1 }, { unique: true });

export default mongoose.model('UserYearStat', userYearStatSchema);
