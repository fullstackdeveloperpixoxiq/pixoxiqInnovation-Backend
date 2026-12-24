import ProcessContent from '../models/ProcessContent.js';
import StoredFile from '../models/StoredFile.js';
import ApiError from '../utils/ApiError.js';
import asyncHandler from '../utils/asyncHandler.js';
import env from '../config/env.js';
import { sniffFileType } from '../middleware/upload.js';

// "Our Process / From Idea to Market" home page section: text, steps and one SVG / image / video per step.

const MEDIA_PURPOSE = 'process/media';
const FILE_URL_PREFIX = `${env.apiPublicUrl}/api/public/files/`;
export const MAX_STEPS = 20;

// What the website showed before this was editable; used until an admin saves their own
const DEFAULT_STEPS = [
  ['Lightbulb', 'Ideation & Concept', 'Understand customer needs, define core features, and validate feasibility with initial sketches and concept notes.', ['Customer needs analysis', 'Feature definition', 'Feasibility check']],
  ['Search', 'Market Research', 'Comprehensive competitor analysis, price benchmarking, and trend research to confirm market demand.', ['Competitor analysis', 'Target audience', 'Risk assessment']],
  ['PenTool', 'Industrial Design', 'Product shape development, ergonomics planning, aesthetic design, and material selection.', ['3D sketching', 'Ergonomics', 'Material selection']],
  ['Cpu', 'R&D Engineering', 'Hardware engineering, embedded systems, firmware development, and software integration.', ['PCB design', 'Firmware dev', 'App development']],
  ['TestTube', 'Compliance Testing', 'Electrical safety testing, environmental stress testing, and performance validation.', ['Safety testing', 'Stress testing', 'Firmware validation']],
  ['Box', 'Prototype Development', '3D-printed functional models, working engineering prototypes, and user testing.', ['3D printing', 'User testing', 'Pre-production approval']],
  ['Palette', 'Housing Design', 'Full 3D CAD modeling, DFM optimization, and injection molding tooling support.', ['CAD modeling', 'DFM optimization', 'Tooling support']],
  ['Brush', 'Branding & Identity', 'Logo design, brand guidelines, color schemes, typography, and trademark support.', ['Logo design', 'Brand guidelines', 'Trademark support']],
  ['Package', 'Packaging Design', 'Product box design, 3D visuals, instruction manuals, and print-ready files.', ['Box design', 'Instruction manuals', 'Print-ready files']],
  ['Video', '3D Visualization', 'Photorealistic renders, exploded views, 360° videos, and marketing content.', ['3D renders', 'Product videos', 'Marketing content']],
  ['Globe', 'Digital Presence', 'Website development, e-commerce setup, marketplace listing, and digital marketing.', ['Website dev', 'E-commerce', 'Marketplace listing']],
  ['Rocket', 'Launch & Growth', 'Launch campaigns, promotional strategies, and scaling support through global distribution.', ['Launch content', 'PR support', 'Global scaling']],
].map(([icon, title, description, highlights]) => ({ icon, title, description, highlights, media: { url: '', type: '' } }));

const DEFAULTS = {
  eyebrow: 'Our Process',
  heading: 'From *Idea* to *Market*',
  description: 'Our comprehensive 12-step journey transforms your concepts into market-ready products with precision, quality, and speed.',
  steps: DEFAULT_STEPS,
};

const getDoc = async () => (await ProcessContent.findOne()) || ProcessContent.create(DEFAULTS);

const view = (doc) => ({
  eyebrow: doc.eyebrow,
  heading: doc.heading,
  description: doc.description,
  steps: doc.steps.map((s) => ({
    id: s.id,
    icon: s.icon,
    title: s.title,
    description: s.description,
    highlights: s.highlights,
    media: s.media?.url ? { url: s.media.url, type: s.media.type } : null,
  })),
  updatedAt: doc.updatedAt,
});

const str = (v, max) => String(v ?? '').trim().slice(0, max);

// Only media this API stored may be linked (no outside URLs on the home page)
const cleanMedia = (m) => {
  const url = str(m?.url, 500);
  const type = ['svg', 'image', 'video'].includes(m?.type) ? m.type : '';
  return url && type && url.startsWith(FILE_URL_PREFIX) ? { url, type } : { url: '', type: '' };
};

// Public: the home page section
export const getPublicProcess = asyncHandler(async (req, res) => {
  const doc = await ProcessContent.findOne();
  res.set('Cache-Control', 'public, max-age=60');
  res.json({ success: true, data: doc ? view(doc) : { ...DEFAULTS, steps: DEFAULT_STEPS.map((s, i) => ({ ...s, id: String(i), media: null })) } });
});

export const getProcess = asyncHandler(async (req, res) => {
  res.json({ success: true, data: view(await getDoc()) });
});

// Saves the whole section (text and steps in their order) at once
export const updateProcess = asyncHandler(async (req, res) => {
  const body = req.body || {};
  if (!Array.isArray(body.steps)) throw ApiError.badRequest('Steps are required');
  if (body.steps.length > MAX_STEPS) throw ApiError.badRequest(`At most ${MAX_STEPS} steps`);
  const steps = body.steps.map((s, i) => {
    const title = str(s?.title, 80);
    if (!title) throw ApiError.badRequest(`Step ${i + 1} needs a title`);
    return {
      icon: str(s.icon, 40) || 'Lightbulb',
      title,
      description: str(s.description, 400),
      highlights: (Array.isArray(s.highlights) ? s.highlights : []).map((h) => str(h, 60)).filter(Boolean).slice(0, 8),
      media: cleanMedia(s.media),
    };
  });

  const doc = await getDoc();
  doc.eyebrow = str(body.eyebrow, 40);
  doc.heading = str(body.heading, 100) || DEFAULTS.heading;
  doc.description = str(body.description, 400);
  doc.steps = steps;
  doc.updatedBy = req.admin?._id;
  await doc.save();
  removeUnusedMedia(doc);
  res.json({ success: true, message: 'Process section saved', data: view(doc) });
});

// Uploads one step's media. Real type is checked from the content: SVG, JPG/PNG/WEBP or MP4/WEBM video.
const sniffMedia = (buffer) => {
  const t = sniffFileType(buffer);
  if (t === 'image/svg+xml') return { contentType: t, type: 'svg' };
  if (['image/jpeg', 'image/png', 'image/webp'].includes(t)) return { contentType: t, type: 'image' };
  if (buffer?.length > 12) {
    if (buffer.toString('latin1', 4, 8) === 'ftyp' && !/^ftypavi[fs]/.test(buffer.toString('latin1', 4, 12))) return { contentType: 'video/mp4', type: 'video' };
    if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) return { contentType: 'video/webm', type: 'video' };
  }
  return null;
};

export const uploadProcessMedia = asyncHandler(async (req, res) => {
  const file = req.file;
  if (!file) throw ApiError.badRequest('Choose a file to upload');
  const kind = sniffMedia(file.buffer);
  if (!kind) throw ApiError.badRequest('File must be an SVG, JPG, PNG, WEBP, MP4 or WEBM');
  const stored = await StoredFile.create({
    data: file.buffer,
    contentType: kind.contentType,
    size: file.size,
    purpose: MEDIA_PURPOSE,
    filename: (file.originalname || '').slice(0, 200),
  });
  res.status(201).json({ success: true, message: 'File uploaded', data: { url: `${FILE_URL_PREFIX}${stored.id}`, type: kind.type } });
});

// Deletes process media that no step uses any more (older than an hour, so an upload for an unsaved edit survives)
const removeUnusedMedia = async (doc) => {
  try {
    const used = new Set(doc.steps.map((s) => s.media?.url).filter((u) => u?.startsWith(FILE_URL_PREFIX)).map((u) => u.slice(FILE_URL_PREFIX.length)));
    const cutoff = new Date(Date.now() - 60 * 60 * 1000);
    const stale = await StoredFile.find({ purpose: MEDIA_PURPOSE, createdAt: { $lt: cutoff } }).select('_id').lean();
    const ids = stale.map((f) => f._id.toString()).filter((id) => !used.has(id));
    if (ids.length) await StoredFile.deleteMany({ _id: { $in: ids } });
  } catch (err) {
    console.error('[process] media cleanup failed', err);
  }
};
