/**
 * Turn a recording of the app into the demo film: title cards, a narrator, music, subtitles.
 *
 *   node docs/scripts/make-demo-film.mjs lumey-demo.webm voice lumey-demo.mp4
 *
 * The story is docs/demo/film.json. `from` and `to` are seconds in the recording, so change
 * them for a new recording. `recorded` says how much faster the recording already was; the
 * film shows the real total whenever a scene is faster than life. The voice folder comes from
 * demo-voice.mjs. The music is computed here, note by note, so there is no recording to
 * license. It takes a little longer than the film. LUMEY_BROWSER is msedge (default) or chrome.
 */
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = new URL('../../', import.meta.url);
const { chromium } = createRequire(new URL('frontend/package.json', root))('@playwright/test');
const [IN = 'lumey-demo.webm', VOICE = 'voice', OUT = 'lumey-demo.mp4'] = process.argv.slice(2);
const film = JSON.parse(readFileSync(new URL('docs/demo/film.json', root), 'utf8'));
const cast = [['bloop', 'Bloop', 'Plans'], ['byte', 'Byte', 'Writes code'], ['glitch', 'Glitch', 'Hunts bugs'], ['mochi', 'Mochi', 'Designs'], ['quark', 'Quark', 'Researches'], ['bonk', 'Bonk', 'Security'], ['zip', 'Zip', 'DevOps'], ['pip', 'Pip', 'Connects tools'], ['dotty', 'Dotty', 'Tests'], ['miso', 'Miso', 'Remembers']];
const files = { film: [IN, 'video/webm'] };
for (const s of film) files[`voice/${s.id}`] = [join(VOICE, `${s.id}.wav`), 'audio/wav'];
for (const [id] of cast) files[`art/${id}`] = [new URL(`docs/brand/lumeys/png/${id}.png`, root), 'image/png'];

const browser = await chromium.launch({ channel: process.env.LUMEY_BROWSER ?? 'msedge', args: ['--autoplay-policy=no-user-gesture-required'] });
const page = await (await browser.newContext({ viewport: { width: 1920, height: 1080 } })).newPage();
page.on('pageerror', (e) => console.error(e.message));
await page.route('http://demo.localhost/**', (r) => {
  const file = files[new URL(r.request().url()).pathname.slice(1)];
  return file ? r.fulfill({ contentType: file[1], body: readFileSync(file[0]) }) : r.fulfill({ contentType: 'text/html', body: '<body style="margin:0"><canvas width="1920" height="1080"></canvas>' });
});
await page.goto('http://demo.localhost/');

const result = await page.evaluate(async ({ film, cast }) => {
  const get = async (p) => (await fetch(p)).blob();
  const once = (el, e) => new Promise((ok, no) => { el.addEventListener(e, ok, { once: true }); el.addEventListener('error', () => no(new Error('The recording cannot be played.')), { once: true }); });

  // 1. Lay out the scenes. Each lasts as long as its line, plus a short rest.
  const decoder = new OfflineAudioContext(1, 1, 48000);
  const lead = 0.35; let clock = 0;
  for (const s of film) {
    s.voice = await decoder.decodeAudioData(await (await get(`voice/${s.id}`)).arrayBuffer());
    s.start = clock; s.long = lead + s.voice.duration + s.rest; clock += s.long;
  }
  const length = clock; const starts = film.map((s) => s.start);
  const recording = URL.createObjectURL(await get('film'));
  for (const s of film.filter((x) => !x.card)) { // one player per scene, already waiting at its first picture
    const v = Object.assign(document.createElement('video'), { muted: true, src: recording });
    await once(v, 'loadeddata'); v.currentTime = s.from; await once(v, 'seeked');
    v.playbackRate = (s.to - s.from) / s.long; s.video = v; s.speed = v.playbackRate * (s.recorded ?? 1);
  }
  const art = Object.fromEntries(await Promise.all(cast.map(async ([id]) => [id, await createImageBitmap(await get(`art/${id}`), { resizeWidth: 568, resizeQuality: 'high' })])));

  // 2. Write the music. The tempo is chosen so that the last chord lands five seconds before the end.
  const rate = 48000; const audio = new OfflineAudioContext(2, Math.ceil(length * rate), rate);
  const phrases = Math.max(1, Math.round((length - 5) / 11.4)); const beat = (length - 5) / (phrases * 16); const bar = beat * 4; const finish = length - 5;
  const hz = (n) => 440 * 2 ** ((n - 69) / 12);
  const master = audio.createGain(); const glue = audio.createDynamicsCompressor();
  glue.threshold.value = -20; glue.ratio.value = 2.5; glue.attack.value = 0.02; glue.release.value = 0.3;
  master.connect(glue).connect(audio.destination);
  master.gain.setValueAtTime(0.9, finish + 1.5); master.gain.linearRampToValueAtTime(0, length - 0.05);
  const room = audio.createConvolver(); const tail = audio.createBuffer(2, rate * 2.6, rate);
  let seed = 7; const noise = () => { seed = (seed * 16807) % 2147483647; return seed / 1073741823.5 - 1; };
  for (let c = 0; c < 2; c++) { const d = tail.getChannelData(c); for (let i = 0; i < d.length; i++) d[i] = noise() * (1 - i / d.length) ** 3; }
  room.buffer = tail; const wet = audio.createGain(); wet.gain.value = 0.5; room.connect(wet).connect(master);
  const note = (at, n, long, { type = 'sine', gain = 0.1, attack = 0.01, cut = 4000, pan = 0, echo = 0.3 }) => {
    if (at >= length) return;
    const o = audio.createOscillator(); const f = audio.createBiquadFilter(); const v = audio.createGain(); const p = audio.createStereoPanner(); const s = audio.createGain();
    o.type = type; o.frequency.value = hz(n); f.type = 'lowpass'; f.frequency.value = cut; p.pan.value = pan; s.gain.value = echo;
    v.gain.setValueAtTime(0, at); v.gain.linearRampToValueAtTime(gain, at + attack); v.gain.setTargetAtTime(0, at + Math.max(attack, long * 0.45), long * 0.28);
    o.connect(f).connect(v).connect(p); p.connect(master); p.connect(s).connect(room); o.start(at); o.stop(Math.min(length, at + long * 2.2));
  };
  const hiss = audio.createBuffer(1, rate * 0.2, rate); { const d = hiss.getChannelData(0); for (let i = 0; i < d.length; i++) d[i] = noise(); }
  const shaker = (at, gain) => {
    const s = audio.createBufferSource(); const f = audio.createBiquadFilter(); const v = audio.createGain(); s.buffer = hiss; f.type = 'highpass'; f.frequency.value = 7000;
    v.gain.setValueAtTime(0, at); v.gain.linearRampToValueAtTime(gain, at + 0.012); v.gain.exponentialRampToValueAtTime(0.0001, at + 0.09); s.connect(f).connect(v).connect(master); s.start(at);
  };
  const kick = (at) => {
    const o = audio.createOscillator(); const v = audio.createGain(); o.frequency.setValueAtTime(110, at); o.frequency.exponentialRampToValueAtTime(46, at + 0.12);
    v.gain.setValueAtTime(0, at); v.gain.linearRampToValueAtTime(0.32, at + 0.006); v.gain.exponentialRampToValueAtTime(0.0001, at + 0.32); o.connect(v).connect(master); o.start(at); o.stop(at + 0.35);
  };
  const chords = [[38, 62, 66, 69, 76], [35, 62, 66, 69, 74], [43, 62, 66, 71, 74], [45, 61, 64, 69, 71]]; // D, B minor, G, A
  const pad = (at, chord, long) => chord.slice(1).forEach((n, i) => { for (const off of [-0.05, 0.05]) note(at, n + off, long, { type: 'sawtooth', gain: 0.022, attack: 0.9, cut: 900, pan: (i - 1.5) * 0.35, echo: 0.6 }); });
  const steps = [1, 3, 2, 4, 3, 2, 4, 3];
  for (let b = 0; b < phrases * 4; b++) {
    const at = b * bar; const chord = chords[b % 4]; const late = b >= phrases * 4 - 4; const full = b >= 4 && !late;
    pad(at, chord, bar * 1.05);
    if (b >= 1) steps.forEach((s, i) => note(at + i * beat / 2, chord[s] + (i === 3 && b % 2 ? 12 : 0), beat * 0.8, { type: 'triangle', gain: i % 4 ? 0.055 : 0.075, cut: 2600, pan: i % 2 ? 0.35 : -0.35, echo: 0.5 }));
    if (b >= 2) [0, 1.5, 2.5].forEach((x) => note(at + x * beat, chord[0], beat * 1.1, { type: 'triangle', gain: 0.17, cut: 420, echo: 0.05 }));
    if (full) { kick(at); kick(at + beat * 2); for (let i = 0; i < 8; i++) shaker(at + i * beat / 2, i % 2 ? 0.035 : 0.014); }
  }
  pad(finish, chords[0], 4.5); note(finish, 38, 4, { type: 'triangle', gain: 0.18, cut: 420 });
  [62, 69, 74, 78].forEach((n, i) => note(finish + i * 0.12, n, 2.4, { gain: 0.07, echo: 0.7 }));
  for (const at of starts.slice(1)) { // two notes of the chord that is sounding, so a bell is never out of tune
    const c = chords[Math.floor(at / bar) % 4]; if (at >= finish) continue;
    [c[3] + 12, c[2] + 24].forEach((n, i) => note(at + i * 0.11, n, 0.9, { gain: 0.085, attack: 0.004, echo: 0.8, pan: i ? 0.2 : -0.2 }));
  }
  const music = await audio.startRendering();

  // 3. Mix. The music steps back while someone speaks.
  const level = (b) => { let [sum, n] = [0, 0]; for (let c = 0; c < b.numberOfChannels; c++) for (const x of b.getChannelData(c)) if (Math.abs(x) > 0.003) { sum += x * x; n++; } return Math.sqrt(sum / n); };
  const db = (x) => 10 ** (x / 20);
  const mixer = new OfflineAudioContext(2, Math.ceil(length * rate), rate);
  const limit = mixer.createGain(); limit.connect(mixer.destination);
  const bed = mixer.createBufferSource(); const duck = mixer.createGain(); bed.buffer = music; bed.connect(duck).connect(limit); bed.start();
  const [open, under] = [db(-20) / level(music), db(-30) / level(music)];
  duck.gain.setValueAtTime(open, 0);
  for (const s of film) {
    const at = s.start + lead; const talk = mixer.createBufferSource(); const low = mixer.createBiquadFilter(); const warm = mixer.createGain();
    talk.buffer = s.voice; low.type = 'highpass'; low.frequency.value = 75; warm.gain.value = db(-13.5) / level(s.voice);
    talk.connect(low).connect(warm).connect(limit); talk.start(at);
    duck.gain.setTargetAtTime(under, Math.max(0, at - 0.2), 0.09); duck.gain.setTargetAtTime(open, at + s.voice.duration, 0.35);
  }
  const mixed = await mixer.startRendering();
  { // Bring speech to the loudness of online video, and turn only the short peaks down, a moment before they come.
    const sides = [mixed.getChannelData(0), mixed.getChannelData(1)]; const n = sides[0].length; const turn = new Float32Array(n);
    const [ceiling, recover, prepare] = [db(-1.5), 1 / (0.12 * rate), 1 / (0.002 * rate)]; let g = 1;
    for (let i = 0; i < n; i++) { g = Math.min(ceiling / Math.max(ceiling, Math.abs(sides[0][i]), Math.abs(sides[1][i])), g + (1 - g) * recover); turn[i] = g; }
    for (let i = n - 1; i >= 0; i--) { g = Math.min(turn[i], g + (1 - g) * prepare); turn[i] = g; }
    for (const side of sides) for (let i = 0; i < n; i++) side[i] *= turn[i];
  }

  // 4. Draw.
  const canvas = document.querySelector('canvas'); const g = canvas.getContext('2d'); const [W, H] = [1920, 1080];
  const ease = (x) => 1 - (1 - Math.min(1, Math.max(0, x))) ** 3;
  const text = (words, x, y, size, { color = '#fff', weight = 600, align = 'center', alpha = 1 } = {}) => {
    const before = g.globalAlpha; g.globalAlpha = before * alpha; g.font = `${weight} ${size}px "Segoe UI", system-ui, sans-serif`; g.textAlign = align; g.textBaseline = 'middle'; g.fillStyle = color; g.fillText(words, x, y); g.globalAlpha = before;
  };
  const lumey = (id, x, y, size, t, delay) => { // enters with a small hop, then breathes
    const k = ease((t - delay) / 0.5); const h = size * 132 / 142; const before = g.globalAlpha; g.globalAlpha = before * k;
    g.drawImage(art[id], x - size / 2, y - h / 2 + (1 - k) * 60 + Math.sin(t * 1.9 + delay * 5) * 4, size, h); g.globalAlpha = before;
  };
  const sky = g.createLinearGradient(0, 0, W, H); sky.addColorStop(0, '#0b1220'); sky.addColorStop(1, '#16224a');
  const cards = {
    problem: (t) => ['Your code leaves your computer.', 'The bill comes every month.', '“Trust me, it works.”'].forEach((words, i) => { const k = ease((t - [0, 3.6, 5.4][i]) / 0.6); text(words, W / 2, 330 + i * 150 + (1 - k) * 30, 76, { alpha: k, color: i === 2 ? '#ffb4a8' : '#fff' }); }),
    what: (t) => { text('Lumey', W / 2, 270, 150, { weight: 700, alpha: ease(t / 0.5) }); text('A team of AI engineers on your own computer', W / 2, 400, 52, { weight: 400, color: '#b9c8ef', alpha: ease((t - 1.8) / 0.6) }); cast.slice(0, 5).forEach(([id], i) => lumey(id, W / 2 + (i - 2) * 290, 660, 270, t, 0.5 + i * 0.12)); },
    team: (t) => cast.forEach(([id, name, job], i) => { const [x, y] = [W / 2 + (i % 5 - 2) * 330, 230 + Math.floor(i / 5) * 420]; const d = 0.1 + i * 0.12; lumey(id, x, y, 240, t, d); text(name, x, y + 152, 38, { alpha: ease((t - d) / 0.6) }); text(job, x, y + 196, 28, { weight: 400, color: '#b9c8ef', alpha: ease((t - d) / 0.6) }); }),
    proof: (t) => {
      const [a, b] = [ease((t - 3.2) / 0.6), ease((t - 8.2) / 0.6)];
      for (let i = 0; i < 18; i++) { const x = W / 2 + (i % 9 - 4) * 130; const y = 200 + Math.floor(i / 9) * 130; const done = i < 11; g.fillStyle = done ? '#2fbf7f' : '#5b6b8c'; const before = g.globalAlpha; g.globalAlpha = before * (done ? 0.2 + 0.8 * ease((t - 3.2 - i * 0.12) / 0.4) : 0.2 + 0.8 * b); g.beginPath(); g.roundRect(x - 52, y - 52, 104, 104, 24); g.fill(); text(done ? '✓' : '?', x, y, 54); g.globalAlpha = before; }
      text('11 finished, all correct', W / 2 - 380, 510, 58, { color: '#7fe3b4', alpha: a }); text('7 stopped and said why', W / 2 + 420, 510, 58, { color: '#c3cfe8', alpha: b }); text('0 wrong results handed over', W / 2, 620, 58, { alpha: b });
      text('18 small missions: 6 goals, 3 wordings each. IBM Granite 4 Tiny (4 GB) on a laptop with 6 GB of graphics memory.', W / 2, 760, 28, { weight: 400, color: '#93a4cc', alpha: a });
      text('Graded by tests the agents never saw. A small sample: read the work before you accept it.', W / 2, 806, 28, { weight: 400, color: '#93a4cc', alpha: a });
    },
    close: (t) => { cast.forEach(([id], i) => lumey(id, W / 2 + (i - 4.5) * 180, 640, 170, t, 0.1 + i * 0.07)); text('Lumey', W / 2, 260, 150, { weight: 700, alpha: ease(t / 0.5) }); text('Open source. Local first. Your team, on your computer.', W / 2, 400, 50, { weight: 400, color: '#b9c8ef', alpha: ease((t - 0.8) / 0.6) }); text('Created by Sai Preetham Vudutha', W / 2, 800, 30, { weight: 400, color: '#93a4cc', alpha: ease((t - 2.5) / 0.6) }); },
  };
  const draw = (now) => {
    const s = film.findLast((x) => x.start <= now) ?? film[0]; const t = now - s.start;
    g.globalAlpha = 1; g.fillStyle = sky; g.fillRect(0, 0, W, H);
    g.globalAlpha = Math.min(1, t / 0.3, now > length - 1 ? length - now : 1);
    if (s.card) cards[s.card](t);
    else {
      if (s.video.paused && !s.played) { s.played = true; s.video.play(); }
      if (s.video.currentTime >= s.to) s.video.pause();
      const [w, h, x, y] = [1740, 1740 * 648 / 1280, 90, 36]; // the bottom strip of the recording holds its old caption
      g.save(); g.beginPath(); g.roundRect(x, y, w, h, 20); g.clip(); g.drawImage(s.video, 0, 0, s.video.videoWidth, s.video.videoHeight * 0.9, x, y, w, h); g.restore();
      g.strokeStyle = 'rgba(255,255,255,.16)'; g.lineWidth = 2; g.beginPath(); g.roundRect(x, y, w, h, 20); g.stroke();
      if (s.speed > 1.05) { g.fillStyle = '#ffd166'; g.beginPath(); g.roundRect(x + w - 200, 976, 200, 46, 23); g.fill(); text(`${s.speed.toFixed(1)}× real speed`, x + w - 100, 999, 23, { color: '#161d33' }); }
    }
    const said = t - lead; const all = s.captions.join('').length; let until = 0;
    if (said > -0.1 && said < s.voice.duration + 0.5) {
      const line = s.captions.find((c) => { until += c.length / all * s.voice.duration; return said < until; }) ?? s.captions.at(-1);
      g.globalAlpha = now > length - 1 ? length - now : 1; text(line, W / 2, 1000, 44);
    }
  };

  // 5. Play it once and record.
  const live = new AudioContext({ sampleRate: rate }); const send = live.createMediaStreamDestination();
  const play = live.createBufferSource(); play.buffer = mixed; play.connect(send);
  const mimeType = ['video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/mp4;codecs=avc1.42E028,mp4a.40.2'].find((t) => MediaRecorder.isTypeSupported(t));
  if (!mimeType) throw new Error('This browser cannot write MP4. Update it, or set LUMEY_BROWSER.');
  const recorder = new MediaRecorder(new MediaStream([...canvas.captureStream(30).getVideoTracks(), ...send.stream.getAudioTracks()]), { mimeType, videoBitsPerSecond: 8_000_000, audioBitsPerSecond: 192_000 });
  const parts = []; recorder.ondataavailable = (e) => parts.push(e.data);
  const stopped = new Promise((ok) => { recorder.onstop = ok; });
  draw(0); recorder.start(); const zero = live.currentTime + 0.1; play.start(zero);
  let [pictures, drawn] = [0, 0];
  for (let now = 0; now < length; now = live.currentTime - zero) {
    if (now * 30 >= pictures) { draw(Math.max(0, now)); pictures = Math.floor(now * 30) + 1; drawn++; } // no more pictures than the film keeps
    await new Promise(requestAnimationFrame);
  }
  recorder.stop(); await stopped;
  const bytes = new Uint8Array(await new Blob(parts).arrayBuffer()); let out = '';
  for (let i = 0; i < bytes.length; i += 32768) out += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return { film: btoa(out), length, fps: drawn / length, scenes: film.map((s) => `${s.start.toFixed(1)} ${s.id}${s.speed ? ` ${s.speed.toFixed(2)}x` : ''}`) };
}, { film, cast });
writeFileSync(OUT, Buffer.from(result.film, 'base64'));
console.log(`Saved ${OUT}: ${result.length.toFixed(1)} s, drawn at ${result.fps.toFixed(0)} pictures a second.\n${result.scenes.join('\n')}`);
await browser.close();
