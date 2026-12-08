import mongoose from 'mongoose';
import { toJSONPlugin } from './plugins.js';

// Role names a superadmin adds from Settings > Admin users (the "+" next to Role).
// A role is only a name: what an account can open is decided by its ticked sections.
export const BUILT_IN_ROLES = ['superadmin', 'admin', 'hr', 'sales', 'production'];

const roleSchema = new mongoose.Schema(
  {
    name: { type: String, required: [true, 'Role name is required'], trim: true, minlength: 2, maxlength: 40 },
    nameKey: { type: String, unique: true, index: true },
  },
  { timestamps: true }
);

roleSchema.pre('validate', function setKey(next) {
  this.nameKey = String(this.name || '').trim().toLowerCase();
  next();
});

roleSchema.plugin(toJSONPlugin);

export default mongoose.model('Role', roleSchema);
