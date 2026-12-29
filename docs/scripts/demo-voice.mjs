/**
 * Speak the lines of docs/demo/film.json with a local voice model. Nothing is sent anywhere
 * once the model is downloaded. Run it from a folder where `npm i kokoro-js` was done and
 * where model/ holds onnx-community/Kokoro-82M-v1.0-ONNX (Apache-2.0):
 *
 *   node <repo>/docs/scripts/demo-voice.mjs voice        (writes voice/<scene>.wav)
 */
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const load = (file) => import(pathToFileURL(join(process.cwd(), 'node_modules', file)).href); // the CommonJS build does not start
const { env } = await load('@huggingface/transformers/dist/transformers.node.mjs');
const { KokoroTTS } = await load('kokoro-js/dist/kokoro.js');
Object.assign(env, { allowRemoteModels: false, localModelPath: `${process.cwd()}/` });

const out = process.argv[2] ?? 'voice';
mkdirSync(out, { recursive: true });
const voice = await KokoroTTS.from_pretrained('model', { dtype: 'fp32', device: 'cpu' });
for (const { id, captions, say = captions.join(' ') } of JSON.parse(readFileSync(new URL('../demo/film.json', import.meta.url), 'utf8'))) {
  const speech = await voice.generate(say, { voice: process.env.LUMEY_VOICE ?? 'af_heart' });
  await speech.save(join(out, `${id}.wav`));
  console.log(id, (speech.audio.length / speech.sampling_rate).toFixed(1), 's');
}
