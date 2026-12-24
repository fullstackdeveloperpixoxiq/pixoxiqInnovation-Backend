// Stand-in for src/face/engine.js: a "photo" is JSON describing the faces in it, so tests need no
// pictures of real people. looks: { ravi: 1 } or a mix such as { ravi: 1, meera: 1 }.
const PEOPLE = ['ravi', 'meera', 'arjun', 'stranger'];
export const MODEL_VERSION = 'fake';
export const loadModels = async () => [];
export const photo = (...faces) => Buffer.from(JSON.stringify({ faces: faces.map((f) => ({ width: 200, turn: 0, live: 0.99, ...f })) })).toString('base64');
export const decodeImage = async (buffer) => {
  try {
    return JSON.parse(buffer);
  } catch {
    return null;
  }
};
export const detectFaces = async (img) => img.faces;
export const headTurn = (face) => face.turn;
export const liveness = async (img, face) => face.live;
export const similarity = (a, b) => a.reduce((s, n, i) => s + n * b[i], 0);
export const embedFace = async (img, face) => {
  const v = PEOPLE.map((p) => face.looks[p] || 0);
  return Float32Array.from(v, (n) => n / Math.hypot(...v));
};
