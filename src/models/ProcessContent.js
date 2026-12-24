import mongoose from 'mongoose';

// "Our Process / From Idea to Market" section on the home page. One document holds the whole section.
// Each step can show an SVG, image or short video, kept in the database (StoredFile) and served at
// /api/public/files/:id.
const mediaSchema = new mongoose.Schema(
  {
    url: { type: String, default: '', maxlength: 500 },
    type: { type: String, enum: ['', 'svg', 'image', 'video'], default: '' },
  },
  { _id: false }
);

const stepSchema = new mongoose.Schema({
  icon: { type: String, default: 'Lightbulb', maxlength: 40 },
  title: { type: String, required: true, trim: true, maxlength: 80 },
  description: { type: String, default: '', trim: true, maxlength: 400 },
  highlights: { type: [{ type: String, trim: true, maxlength: 60 }], default: [] },
  media: { type: mediaSchema, default: () => ({}) },
});

const processContentSchema = new mongoose.Schema(
  {
    eyebrow: { type: String, default: 'Our Process', trim: true, maxlength: 40 },
    // Words wrapped in *stars* are shown in the brand colour, e.g. "From *Idea* to *Market*"
    heading: { type: String, default: 'From *Idea* to *Market*', trim: true, maxlength: 100 },
    description: { type: String, default: '', trim: true, maxlength: 400 },
    steps: { type: [stepSchema], default: [] },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
  },
  { timestamps: true }
);

export default mongoose.model('ProcessContent', processContentSchema);
