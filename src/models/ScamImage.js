import mongoose from 'mongoose';

/**
 * Empreintes d'images d'arnaque confirmées par un modérateur (bouton « C'est une arnaque »).
 * Partagées entre tous les serveurs du bot : une image apprise ici est bloquée partout.
 */
const scamImageSchema = new mongoose.Schema({
  hash: { type: String, required: true, unique: true }, // dHash 64 bits en hexadécimal
  guildId: String,
  addedBy: String,
  createdAt: { type: Date, default: Date.now },
}, { versionKey: false });

export default mongoose.model('ScamImage', scamImageSchema);
