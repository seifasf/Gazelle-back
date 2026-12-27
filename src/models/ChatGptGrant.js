import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  hash: { type: String, required: true, unique: true },
  kind: { type: String, enum: ['code', 'refresh'], required: true },
  family: { type: String, required: true, index: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  clientId: { type: String, required: true },
  redirectUri: String,
  codeChallenge: String,
  used: { type: Boolean, default: false },
  expiresAt: { type: Date, required: true, expires: 0 },
});

export default mongoose.model('ChatGptGrant', schema);
