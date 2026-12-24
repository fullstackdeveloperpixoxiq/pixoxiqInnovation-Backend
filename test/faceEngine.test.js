// The real face models, without pictures of people: geometry, input checks and that each model runs.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { decodeImage, detectFaces, embedFace, headTurn, liveness, similarity } from '../src/face/engine.js';

const rotate = (deg, [cx, cy], squeeze = 1) => ([x, y]) => {
  const a = (deg * Math.PI) / 180;
  const [dx, dy] = [(x - cx) * squeeze, y - cy];
  return [cx + dx * Math.cos(a) - dy * Math.sin(a), cy + dx * Math.sin(a) + dy * Math.cos(a)];
};
const FRONT = [[170, 200], [240, 200], [205, 240], [175, 280], [235, 280]];
const blobs = () =>
  sharp(Buffer.from(`<svg width="400" height="400"><rect width="400" height="400" fill="#b98"/>${FRONT.map(([x, y], i) => `<circle cx="${x}" cy="${y}" r="${8 + i * 3}" fill="hsl(${i * 70},60%,40%)"/>`).join('')}</svg>`)).png().toBuffer();

describe('face engine', () => {
  test('only real photos are read: no SVG avatar, no garbage, no truncated file', async () => {
    assert.equal(await decodeImage(Buffer.from(`<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg">${' '.repeat(2000)}</svg>`)), null);
    assert.equal(await decodeImage(Buffer.alloc(5000, 7)), null);
    assert.equal(await decodeImage((await blobs()).subarray(0, 1200)), null);
    assert.equal(await decodeImage(null), null);
    assert.equal((await decodeImage(await blobs())).width, 400);
  });

  test('head turn: sign follows the nose; a flat photo that is rotated or tilted does not "turn"', () => {
    assert.ok(Math.abs(headTurn({ landmarks: FRONT })) < 0.01);
    assert.ok(headTurn({ landmarks: FRONT.with(2, [240, 240]) }) > 0.4);
    assert.ok(headTurn({ landmarks: FRONT.with(2, [170, 240]) }) < -0.4);
    assert.ok(Math.abs(headTurn({ landmarks: FRONT.map(rotate(30, [200, 200])) })) < 0.01);
    assert.ok(Math.abs(headTurn({ landmarks: FRONT.map(rotate(0, [200, 200], 0.4)) })) < 0.01);
  });

  test('no face in an empty picture; templates have length 1 and ignore head tilt', async () => {
    const png = await blobs();
    const img = await decodeImage(png);
    assert.deepEqual(await detectFaces(await decodeImage(await sharp({ create: { width: 900, height: 600, channels: 3, background: '#789' } }).composite([{ input: png }]).extract({ left: 450, top: 0, width: 450, height: 600 }).png().toBuffer())), []);
    const upright = await embedFace(img, { landmarks: FRONT });
    assert.equal(upright.length, 128);
    assert.ok(Math.abs(similarity(upright, upright) - 1) < 1e-5);
    const turned = await decodeImage(await sharp(png).rotate(90).png().toBuffer());
    const sideways = await embedFace(turned, { landmarks: FRONT.map(([x, y]) => [399 - y, x]) });
    assert.ok(similarity(upright, sideways) > 0.98, String(similarity(upright, sideways)));
    const live = await liveness(img, { x: 140, y: 150, width: 130, height: 170 });
    assert.ok(live >= 0 && live <= 1);
  });
});
