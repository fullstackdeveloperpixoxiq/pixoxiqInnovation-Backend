import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as ort from 'onnxruntime-node';
import sharp from 'sharp';

// Face engine: runs on this server only (no external service).
//  1. YuNet finds faces and 5 landmarks (detection)
//  2. SFace turns one aligned face into a 128-number template (recognition)
//  3. MiniFASNet scores whether a camera frame shows a live face or a photo / screen (anti-spoofing)
// Images are only held in memory. Model sources and licences: src/face/models/README.md

export const MODEL_VERSION = 'sface_2021dec';
const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'models');
const DETECT_SIZE = 640;
const DETECT_SCORE = 0.7;
const MAX_SIDE = 1280;

const sessions = new Map();
const model = (file) => {
  if (!sessions.has(file)) {
    // No spinning: waiting threads would use up the CPU share of a small server
    const loading = ort.InferenceSession.create(path.join(DIR, file), { intraOpNumThreads: 2, extra: { session: { intra_op: { allow_spinning: '0' } } }, logSeverityLevel: 3 });
    loading.catch(() => sessions.delete(file));
    sessions.set(file, loading);
  }
  return sessions.get(file);
};

// Only real photo formats: Odoo stores a generated SVG when an employee has no photograph
const isPhoto = (b) =>
  (b[0] === 0xff && b[1] === 0xd8) || b.subarray(0, 4).toString('latin1') === '\x89PNG' || (b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP');

/** Loads the models ahead of the first sign-in, which would otherwise wait for them */
export const loadModels = () => Promise.all(['yunet_free_size.onnx', 'sface.onnx', 'minifasnet_v2.onnx', 'minifasnet_v1se.onnx'].map(model));

/** JPEG / PNG / WebP bytes -> { data (RGB), width, height }, or null when it is not a readable photo */
export const decodeImage = async (buffer) => {
  if (!buffer || buffer.length < 1000 || !isPhoto(buffer)) return null;
  try {
    const { data, info } = await sharp(buffer, { limitInputPixels: 50e6 })
      .rotate()
      .resize(MAX_SIDE, MAX_SIDE, { fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#fff' })
      .toColourspace('srgb')
      .raw()
      .toBuffer({ resolveWithObject: true });
    return info.channels === 3 ? { data, width: info.width, height: info.height } : null;
  } catch {
    return null;
  }
};

// Samples `img` at x = a*u + b*v + c, y = d*u + e*v + f for each output pixel (kept inside `clamp`
// when given); outside the image is black. Runs hundreds of thousands of times per picture: no
// function calls or arrays inside the loops, they made sign-in take seconds.
const warp = (img, width, height, [a, b, c0, d, e, f], { bgr, clamp = [-Infinity, -Infinity, Infinity, Infinity] }) => {
  const [minX, minY, maxX, maxY] = clamp;
  const out = new Float32Array(3 * width * height);
  const area = width * height;
  const { data, width: cols, height: rows } = img;
  for (let v = 0; v < height; v += 1) {
    for (let u = 0; u < width; u += 1) {
      const x = Math.min(Math.max(a * u + b * v + c0, minX), maxX);
      const y = Math.min(Math.max(d * u + e * v + f, minY), maxY);
      const x0 = Math.floor(x);
      const y0 = Math.floor(y);
      const left = x0 >= 0 && x0 < cols;
      const right = x0 + 1 >= 0 && x0 + 1 < cols;
      const top = y0 >= 0 && y0 < rows;
      const bottom = y0 + 1 >= 0 && y0 + 1 < rows;
      const at = (y0 * cols + x0) * 3;
      const below = at + cols * 3;
      for (let c = 0; c < 3; c += 1) {
        let sum = 0;
        if (left && top) sum += (x0 + 1 - x) * (y0 + 1 - y) * data[at + c];
        if (right && top) sum += (x - x0) * (y0 + 1 - y) * data[at + 3 + c];
        if (left && bottom) sum += (x0 + 1 - x) * (y - y0) * data[below + c];
        if (right && bottom) sum += (x - x0) * (y - y0) * data[below + 3 + c];
        out[(bgr ? 2 - c : c) * area + v * width + u] = sum;
      }
    }
  }
  return new ort.Tensor('float32', out, [1, 3, height, width]);
};

const overlap = (a, b) => {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  if (w <= 0 || h <= 0) return 0;
  return (w * h) / (a.width * a.height + b.width * b.height - w * h);
};

/** Faces, best first: { x, y, width, height, score, landmarks: [eye, eye, nose, mouth, mouth] } (image left to right) */
export const detectFaces = async (img) => {
  const scale = DETECT_SIZE / Math.max(img.width, img.height);
  // Only as large as the picture (in steps of 32): a square would be almost half empty for a wide camera
  const [inputWidth, inputHeight] = [img.width, img.height].map((side) => Math.ceil(Math.round(side * scale) / 32) * 32);
  const offset = 0.5 / scale - 0.5;
  const input = warp(img, inputWidth, inputHeight, [1 / scale, 0, offset, 0, 1 / scale, offset], { bgr: true });
  const out = await (await model('yunet_free_size.onnx')).run({ input });
  const found = [];
  for (const stride of [8, 16, 32]) {
    const cols = inputWidth / stride;
    const [cls, obj, box, kps] = ['cls', 'obj', 'bbox', 'kps'].map((k) => out[`${k}_${stride}`].data);
    for (let i = 0; i < cls.length; i += 1) {
      const score = Math.sqrt(Math.min(Math.max(cls[i], 0), 1) * Math.min(Math.max(obj[i], 0), 1));
      if (score < DETECT_SCORE) continue;
      const col = i % cols;
      const row = Math.floor(i / cols);
      const k = stride / scale;
      const width = Math.exp(box[i * 4 + 2]) * k;
      const height = Math.exp(box[i * 4 + 3]) * k;
      found.push({
        score,
        x: (col + box[i * 4]) * k - width / 2,
        y: (row + box[i * 4 + 1]) * k - height / 2,
        width,
        height,
        landmarks: [0, 1, 2, 3, 4].map((p) => [(col + kps[i * 10 + p * 2]) * k, (row + kps[i * 10 + p * 2 + 1]) * k]),
      });
    }
  }
  found.sort((a, b) => b.score - a.score);
  return found.filter((f, i) => !found.slice(0, i).some((g) => overlap(f, g) > 0.3));
};

/**
 * Head turn: how far the nose is from the middle of the eyes, along the eye line, in eye distances.
 * About 0 facing the camera; positive when the person turns to their own left. A flat photo that is
 * tilted or rotated keeps its value, so it cannot "turn".
 */
export const headTurn = ({ landmarks: [a, b, nose] }) => {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  return ((nose[0] - (a[0] + b[0]) / 2) * dx + (nose[1] - (a[1] + b[1]) / 2) * dy) / (dx * dx + dy * dy);
};

// Landmark positions SFace was trained on (112 x 112)
const TEMPLATE = [[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366], [41.5493, 92.3655], [70.7299, 92.2041]];
const mean = (pts) => [pts.reduce((s, p) => s + p[0], 0) / pts.length, pts.reduce((s, p) => s + p[1], 0) / pts.length];

/** 128-number template of one face, normalised to length 1 */
export const embedFace = async (img, face) => {
  // Least-squares rotation + scale + shift from the aligned position back to the image
  const [tx, ty] = mean(TEMPLATE);
  const [fx, fy] = mean(face.landmarks);
  let re = 0;
  let im = 0;
  let norm = 0;
  TEMPLATE.forEach(([u, v], i) => {
    const [p, q] = [u - tx, v - ty];
    const [x, y] = [face.landmarks[i][0] - fx, face.landmarks[i][1] - fy];
    re += p * x + q * y;
    im += p * y - q * x;
    norm += p * p + q * q;
  });
  re /= norm;
  im /= norm;
  const data = warp(img, 112, 112, [re, -im, fx - re * tx + im * ty, im, re, fy - im * tx - re * ty], { bgr: false });
  const session = await model('sface.onnx');
  const raw = (await session.run({ [session.inputNames[0]]: data }))[session.outputNames[0]].data;
  const length = Math.hypot(...raw);
  return Float32Array.from(raw, (n) => n / length);
};

/** Cosine similarity of two templates: 1 = identical */
export const similarity = (a, b) => a.reduce((s, n, i) => s + n * b[i], 0);

const liveScore = async (file, cropScale, img, face) => {
  const s = Math.min((img.height - 1) / face.height, (img.width - 1) / face.width, cropScale);
  const [w, h] = [face.width * s, face.height * s];
  const [cx, cy] = [face.x + face.width / 2, face.y + face.height / 2];
  const x1 = Math.max(0, Math.trunc(cx - w / 2));
  const y1 = Math.max(0, Math.trunc(cy - h / 2));
  const x2 = Math.min(img.width - 1, Math.trunc(cx + w / 2));
  const y2 = Math.min(img.height - 1, Math.trunc(cy + h / 2));
  const [sx, sy] = [(x2 - x1 + 1) / 80, (y2 - y1 + 1) / 80];
  const input = warp(img, 80, 80, [sx, 0, 0.5 * sx - 0.5 + x1, 0, sy, 0.5 * sy - 0.5 + y1], { bgr: true, clamp: [x1, y1, x2, y2] });
  const session = await model(file);
  const logits = (await session.run({ [session.inputNames[0]]: input }))[session.outputNames[0]].data;
  const max = Math.max(...logits);
  const exp = Array.from(logits, (l) => Math.exp(l - max));
  return exp[1] / exp.reduce((a, b) => a + b, 0);
};

/** 0 to 1: how likely the frame shows a live face, not a print or a screen (average of two models) */
export const liveness = async (img, face) =>
  ((await liveScore('minifasnet_v2.onnx', 2.7, img, face)) + (await liveScore('minifasnet_v1se.onnx', 4, img, face))) / 2;
