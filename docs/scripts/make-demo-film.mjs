/**
 * Turn the takes filmed by record-demo.mjs into the demo film: cards, a narrator, music, subtitles.
 *
 *   node docs/scripts/make-demo-film.mjs <takes> <voice> lumey-demo.mp4 [only,these,scenes]
 *
 * The story is docs/demo/film.json. A scene is a drawn card or a list of shots. A shot names a
 * take and the marks it runs `from` and `to` ("read+1.5" is a second and a half after the mark).
 * The whole screen always stays in view. To bring one panel closer, name the mark it was filmed at
 * (`look`) or its place (`box`, on its real edges): the complete panel lifts out of the screen. It
 * may only be up while it stays where it is, so `rise` and `fall` are the marks for that, if they
 * differ from the shot's own start and end. A shot that has to play faster than life says
 * so on screen. The voice folder comes from demo-voice.mjs. The music is computed here, note by
 * note, so there is no recording to license. It also saves lumey-demo-small.mp4, 1280 wide and
 * under 10 MB, which is what GitHub accepts in a README. LUMEY_BROWSER is msedge (default) or chrome.
 */
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mp4 } from './mp4.mjs';

const root = new URL('../../', import.meta.url);
const { chromium } = createRequire(new URL('frontend/package.json', root))('@playwright/test');
const [TAKES = 'takes', VOICE = 'voice', OUT = 'lumey-demo.mp4', ONLY] = process.argv.slice(2);
const film = JSON.parse(readFileSync(new URL('docs/demo/film.json', root), 'utf8')).filter((s) => !ONLY || ONLY.split(',').includes(s.id));
const takes = Object.fromEntries([...new Set(film.flatMap((s) => (s.shots ?? []).map((x) => x.take)))].map((n) => [n, JSON.parse(readFileSync(join(TAKES, n, 'take.json'), 'utf8'))]));
const cast = [['bloop', 'Bloop', 'Plans'], ['byte', 'Byte', 'Writes code'], ['glitch', 'Glitch', 'Hunts bugs'], ['mochi', 'Mochi', 'Designs'], ['quark', 'Quark', 'Researches'], ['bonk', 'Bonk', 'Security'], ['zip', 'Zip', 'DevOps'], ['pip', 'Pip', 'Connects tools'], ['dotty', 'Dotty', 'Tests'], ['miso', 'Miso', 'Remembers']];
const files = {};
for (const [n, t] of Object.entries(takes)) t.frames.forEach((_, i) => { files[`take/${n}/${i}`] = [join(TAKES, n, `${i}.jpg`), 'image/jpeg']; });
for (const s of film) files[`voice/${s.id}`] = [join(VOICE, `${s.id}.wav`), 'audio/wav'];
for (const [id] of cast) files[`art/${id}`] = [new URL(`docs/brand/lumeys/png/${id}.png`, root), 'image/png'];

const start = () => chromium.launch({ channel: process.env.LUMEY_BROWSER ?? 'msedge', args: ['--autoplay-policy=no-user-gesture-required', '--disable-gpu'] /* a failing graphics driver records black pictures */ });
const browser = await start();
const PARTS = 4; // the film is drawn in this many pieces at once, each in a browser of its own
const browsers = [browser, ...await Promise.all(Array.from({ length: PARTS - 1 }, start))];
const pages = await Promise.all(browsers.map(async (b) => {
  const page = await (await b.newContext({ viewport: { width: 1920, height: 1080 } })).newPage();
  page.on('pageerror', (e) => console.error(e.message));
  page.on('console', (m) => { if (m.type() === 'log') process.stdout.write(`${m.text()} `); });
  await page.route('http://demo.localhost/**', (r) => {
    const file = files[new URL(r.request().url()).pathname.slice(1)];
    return file ? r.fulfill({ contentType: file[1], body: file[2] ?? readFileSync(file[0]) }) : r.fulfill({ contentType: 'text/html', body: '<body style="margin:0"><canvas width="1920" height="1080"></canvas>' });
  });
  await page.goto('http://demo.localhost/');
  return page;
}));
const page = pages[0];

const pieces = await Promise.all(pages.map((p, part) => p.evaluate(async ({ film, cast, takes, part, parts }) => {
  const get = async (p) => (await fetch(p)).blob();

  // 1. Lay out the scenes. Each lasts as long as its line, plus a short rest.
  const decoder = new OfflineAudioContext(1, 1, 48000);
  const lead = 0.35; let clock = 0;
  for (const s of film) {
    s.voice = await decoder.decodeAudioData(await (await get(`voice/${s.id}`)).arrayBuffer());
    s.start = clock; s.long = lead + s.voice.duration + s.rest; clock += s.long;
  }
  const length = clock;
  // Share a scene's time among its shots. Fixed ones first; the others by how long they really took. Never slower than life: the last picture stays instead.
  const moment = (take, at) => { const [, name, more] = /^([a-z0-9]+)([+-][\d.]+)?$/i.exec(at); const m = takes[take].marks[name]; if (!m) throw new Error(`The take "${take}" has no mark "${name}".`); return m.at + (more ? Number(more) * 1000 : 0); };
  for (const s of film.filter((x) => !x.card)) {
    for (const x of s.shots) { x.a = Math.max(0, moment(x.take, x.from)); x.b = moment(x.take, x.to); x.real = (x.b - x.a) / 1000; if (x.real <= 0) throw new Error(`${s.id}: a shot ends before it starts.`); }
    const free = s.shots.filter((x) => !x.seconds); const left = s.long - s.shots.reduce((n, x) => n + (x.seconds ?? 0), 0); const real = free.reduce((n, x) => n + x.real, 0); let at = 0;
    for (const x of s.shots) { x.long = x.seconds ?? left * x.real / real; x.speed = Math.max(1, x.real / x.long); x.start = at; at += x.long; x.box ??= x.look && takes[x.take].marks[x.look].box; const during = (at) => (moment(x.take, at) - x.a) / 1000 / x.speed; x.rise = Math.max(0.4, x.rise ? during(x.rise) : 0); x.fall = Math.min(x.long - 0.15, x.fall ? during(x.fall) : Infinity); }
    s.shots.forEach((x, i) => { const last = s.shots[i - 1]; x.jump = !!last && (last.take !== x.take || Math.abs(x.a - last.b) > 50); }); // a jump in time dissolves
  }
  // A picture of a shot: the whole screen (`fit`), and the panel that comes closer (`panel`), both scaled well. The last few are kept.
  const [FW, FH] = [1504, 846]; const shots = film.flatMap((s) => s.shots ?? []); const kept = new Map();
  const load = async (shot, i) => {
    const key = `${shots.indexOf(shot)}/${i}`; if (kept.has(key)) return kept.get(key);
    const whole = await createImageBitmap(await get(`take/${shot.take}/${i}`)); const { width } = takes[shot.take].size; const px = whole.width / width; const [l, u, r, d] = shot.box ?? [];
    if (shot.box) { shot.panel = [(r - l) * FW / width, (d - u) * FW / width]; shot.grow = Math.min(1.7, (FW - 48) / shot.panel[0], (FH - 48) / shot.panel[1]); }
    const picture = { fit: await createImageBitmap(whole, { resizeWidth: FW, resizeHeight: FH, resizeQuality: 'high' }), panel: shot.box && await createImageBitmap(whole, l * px, u * px, (r - l) * px, (d - u) * px, { resizeWidth: Math.round(shot.panel[0] * shot.grow), resizeHeight: Math.round(shot.panel[1] * shot.grow), resizeQuality: 'high' }) };
    whole.close(); kept.set(key, picture);
    if (kept.size > 4) { const [old, p] = kept.entries().next().value; kept.delete(old); p.fit.close(); p.panel?.close(); }
    return picture;
  };
  const pictureAt = (take, at) => { const f = takes[take].frames; let [lo, hi] = [0, f.length - 1]; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (f[mid] <= at) lo = mid; else hi = mid - 1; } return lo; };
  const art = Object.fromEntries(await Promise.all(cast.map(async ([id]) => [id, await createImageBitmap(await get(`art/${id}`), { resizeWidth: 568, resizeQuality: 'high' })])));

  // 2. Write the music: a slow, soft piano over quiet strings. No drums and no fast patterns, so it stays behind the voice.
  const rate = 48000; const audio = new OfflineAudioContext(2, Math.ceil(length * rate), rate);
  const bars = Math.max(8, Math.round((length - 6) / 3.6)); const bar = (length - 6) / bars; const finish = length - 6;
  const hz = (n) => 440 * 2 ** ((n - 69) / 12);
  let seed = 7; const chance = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  const master = audio.createGain(); master.connect(audio.destination);
  master.gain.setValueAtTime(0.9, finish + 2); master.gain.linearRampToValueAtTime(0, length - 0.05);
  const room = audio.createConvolver(); const tail = audio.createBuffer(2, rate * 4, rate);
  for (let c = 0; c < 2; c++) { const d = tail.getChannelData(c); let dull = 0; for (let i = 0; i < d.length; i++) { const x = i / d.length; dull += (chance() * 2 - 1 - dull) * (0.5 - 0.4 * x); d[i] = dull * (1 - x) ** 4; } }
  room.buffer = tail; const wet = audio.createGain(); wet.gain.value = 0.55; room.connect(wet).connect(master);
  const out = (pan, echo) => { const p = audio.createStereoPanner(); const s = audio.createGain(); p.pan.value = pan; s.gain.value = echo; p.connect(master); p.connect(s).connect(room); return p; };
  // A felt piano: a few overtones, slightly stretched as on real strings. High ones fade first.
  const piano = (when, n, force) => {
    const at = Math.max(0, when + (chance() - 0.5) * 0.024); const touch = force * (0.9 + chance() * 0.2); if (at >= length) return;
    const to = out((n - 64) / 45, 0.5); const base = hz(n); const ring = 3.4 * 2 ** ((60 - n) / 20);
    [1, 0.42, 0.16, 0.09, 0.04, 0.02].forEach((loud, i) => {
      const k = i + 1; const f = base * k * Math.sqrt(1 + 0.0004 * k * k); if (f > 9000) return;
      for (const off of [-0.6, 0.7]) {
        const o = audio.createOscillator(); const v = audio.createGain(); o.frequency.value = f; o.detune.value = off;
        v.gain.setValueAtTime(0, at); v.gain.linearRampToValueAtTime(touch * loud * 0.5, at + 0.012); v.gain.setTargetAtTime(0, at + 0.012, ring / (2.2 + i * 1.3));
        o.connect(v).connect(to); o.start(at); o.stop(Math.min(length, at + ring * 2.5));
      }
    });
  };
  // Strings: three slightly different players for each note, coming in and leaving slowly.
  const strings = (at, n, long, loud) => {
    const f = audio.createBiquadFilter(); const v = audio.createGain(); f.type = 'lowpass'; f.frequency.value = Math.min(1500, hz(n) * 3); f.Q.value = 0.3; f.connect(v).connect(out((n - 62) / 30, 0.8));
    v.gain.setValueAtTime(0, at); v.gain.linearRampToValueAtTime(loud, at + long * 0.4); v.gain.setValueAtTime(loud, at + long * 0.75); v.gain.linearRampToValueAtTime(0, Math.min(length, at + long * 1.25));
    for (const off of [-7, 1, 6]) { const o = audio.createOscillator(); o.type = 'sawtooth'; o.frequency.value = hz(n); o.detune.value = off; o.connect(f); o.start(at); o.stop(Math.min(length, at + long * 1.25)); }
  };
  // Two bars for each chord: [bass, then the notes above it]. Then a sparse tune, one phrase in two.
  const chords = [[38, 57, 62, 66, 69], [35, 57, 62, 66, 69], [43, 55, 59, 62, 69], [45, 57, 61, 64, 71]]; // D, B minor 7, G add 9, A add 9
  const tune = [[[1, 78], [3, 76]], [[1, 74]], [[1, 74], [2.5, 71]], [[1, 73], [3, 76]]];
  for (let b = 0; b < bars; b++) {
    const at = b * bar; const beat = bar / 4; const chord = chords[Math.floor(b / 2) % 4]; const first = b % 2 === 0;
    if (first) { const long = Math.min(bar * 2, finish - at); chord.slice(1).forEach((n) => strings(at, n, long, b < 4 ? 0.007 : 0.013)); strings(at, chord[0], long, b < 4 ? 0.01 : 0.022); }
    if (first) { piano(at, chord[0] + 12, 0.1); chord.slice(2).forEach((n, i) => piano(at + 0.03 * (i + 1), n, 0.055)); }
    else { piano(at, chord[1], 0.05); piano(at + beat * 2, chord[3], 0.045); }
    if (b >= 4 && first && Math.floor(b / 8) % 2 === 0) for (const [x, n] of tune[Math.floor(b / 2) % 4]) piano(at + x * beat, n, 0.06);
  }
  [38, 50, 57, 62, 66, 74].forEach((n, i) => piano(finish + i * 0.07, n, 0.075)); [38, 57, 62, 66].forEach((n) => strings(finish, n, 5, 0.014));
  const music = await audio.startRendering();

  // 3. Mix. The music steps back while someone speaks.
  const level = (b) => { let [sum, n] = [0, 0]; for (let c = 0; c < b.numberOfChannels; c++) for (const x of b.getChannelData(c)) if (Math.abs(x) > 0.003) { sum += x * x; n++; } return Math.sqrt(sum / n); };
  const db = (x) => 10 ** (x / 20);
  const mixer = new OfflineAudioContext(2, Math.ceil(length * rate), rate);
  const limit = mixer.createGain(); limit.connect(mixer.destination);
  const bed = mixer.createBufferSource(); const duck = mixer.createGain(); bed.buffer = music; bed.connect(duck).connect(limit); bed.start();
  const [open, under] = [db(-23) / level(music), db(-32) / level(music)];
  duck.gain.setValueAtTime(open, 0);
  for (const s of film) {
    const at = s.start + lead; const talk = mixer.createBufferSource(); const low = mixer.createBiquadFilter(); const warm = mixer.createGain();
    talk.buffer = s.voice; low.type = 'highpass'; low.frequency.value = 75; warm.gain.value = db(-13.5) / level(s.voice);
    talk.connect(low).connect(warm).connect(limit); talk.start(at);
    duck.gain.setTargetAtTime(under, Math.max(0, at - 0.4), 0.18); duck.gain.setTargetAtTime(open, at + s.voice.duration, 0.6);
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
  const slide = (x) => { const k = Math.min(1, Math.max(0, x)); return k < 0.5 ? 4 * k ** 3 : 1 - (2 - 2 * k) ** 3 / 2; };
  const ease = (x) => 1 - (1 - Math.min(1, Math.max(0, x))) ** 3;
  const text = (words, x, y, size, { color = '#fff', weight = 600, align = 'center', alpha = 1 } = {}) => {
    const before = g.globalAlpha; g.globalAlpha = before * alpha; g.font = `${weight} ${size}px "Segoe UI", system-ui, sans-serif`; g.textAlign = align; g.textBaseline = 'middle'; g.fillStyle = color; g.fillText(words, x, y); g.globalAlpha = before;
  };
  const lumey = (id, x, y, size, t, delay) => { // enters with a small hop, then breathes
    const k = ease((t - delay) / 0.5); const h = size * 132 / 142; const before = g.globalAlpha; g.globalAlpha = before * k;
    g.drawImage(art[id], x - size / 2, y - h / 2 + (1 - k) * 60 + Math.sin(t * 1.9 + delay * 5) * 4, size, h); g.globalAlpha = before;
  };
  const sky = g.createLinearGradient(0, 0, 0, H); sky.addColorStop(0, '#0d1424'); sky.addColorStop(1, '#0a0f1c');
  const glow = g.createRadialGradient(W / 2, -200, 0, W / 2, -200, 1300); glow.addColorStop(0, 'rgba(70,105,200,.28)'); glow.addColorStop(1, 'rgba(70,105,200,0)');
  // Soft shadows and big gradients are slow to draw, so they are made once.
  const shade = new OffscreenCanvas(400, 400); { const c = shade.getContext('2d'); c.filter = 'blur(20px)'; c.fillStyle = '#000'; c.beginPath(); c.roundRect(60, 60, 280, 280, 16); c.fill(); }
  const shadow = (x, y, w, h, drop, alpha, g) => { const before = g.globalAlpha; g.globalAlpha = before * alpha; const [c, m] = [120, 160]; const sx = [0, c, c + m]; const sw = [c, m, c]; const dx = [x - 60, x + 60, x + w - 60]; const dw = [c, w - 120, c]; const dy = [y - 60 + drop, y + 60 + drop, y + h - 60 + drop]; const dh = [c, h - 120, c]; for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) g.drawImage(shade, sx[i], sx[j], sw[i], sw[j], dx[i], dy[j], dw[i], dh[j]); g.globalAlpha = before; };
  const walls = [false, true].map((framed) => { const wall = new OffscreenCanvas(W, H); const c = wall.getContext('2d'); c.fillStyle = sky; c.fillRect(0, 0, W, H); c.fillStyle = glow; c.fillRect(0, 0, W, H); if (framed) shadow(208, 112, 1504, 846, 14, 0.55, c); return wall; });
  // The last picture before a cut, which fades away over the new one.
  const still = new OffscreenCanvas(W, H); const keep = still.getContext('2d'); let [shown, cutAt, fade] = [null, 0, 0];
  const chapters = film.filter((x, i) => x.part && x.part !== film[i - 1]?.part).map((x) => ({ name: x.part, start: x.start, end: film.findLast((y) => y.part === x.part).start + film.findLast((y) => y.part === x.part).long }));
  const cards = {
    problem: (t, cue) => { text('Who told it to do that?', W / 2, 330, 84, { alpha: ease((t - cue(2)) / 0.5) }); text('What did it change last night?', W / 2, 480, 84, { alpha: ease((t - cue(2, 0.45)) / 0.5) }); text('Where did our code go?', W / 2, 630, 84, { alpha: ease((t - cue(3)) / 0.5), color: '#ffb4a8' }); const early = 1 - ease((t - cue(2) + 0.4) / 0.4); text('AI agents can write code.', W / 2, 440, 100, { weight: 700, alpha: ease(t / 0.5) * early }); text('Then what?', W / 2, 580, 84, { alpha: ease((t - cue(1)) / 0.5) * early, color: '#b9c8ef' }); },
    jobs: (t, cue) => {
      const away = ease((t - cue(1) + 0.3) / 0.5); // the team steps up to make room for what it can do
      cast.forEach(([id, name, job], i) => { const [col, row] = [i % 5, Math.floor(i / 5)]; const x = W / 2 + (col - 2) * 330; const y = 230 + row * (330 - 60 * away) - 40 * away; const size = 190 - 50 * away; const a = ease((t - 0.2 - i * 0.08) / 0.5); lumey(id, x, y, size, t, 0.2 + i * 0.08); text(name, x, y + 128 - 30 * away, 34, { alpha: a }); text(job, x, y + 168 - 30 * away, 26, { weight: 400, color: '#9fb0d6', alpha: a }); });
      const tools = [['Read files', 1, 0], ['Edit files', 1, 0.15], ['Run commands', 1, 0.45], ['Run tests', 1, 0.75], ['Save commits', 2, 0], ['Open pull requests', 2, 0.4], ['File new cards', 2, 0.7], ['Ask a person', 2, 0.85]];
      tools.forEach(([name, line, extra], i) => { const a = ease((t - cue(line, extra)) / 0.4); const x = W / 2 + (i % 4 - 1.5) * 400; const y = 700 + Math.floor(i / 4) * 104 + (1 - a) * 16; const before = g.globalAlpha; g.globalAlpha = before * a; g.fillStyle = 'rgba(122,162,255,.12)'; g.strokeStyle = 'rgba(122,162,255,.45)'; g.lineWidth = 2; g.beginPath(); g.roundRect(x - 185, y - 38, 370, 76, 16); g.fill(); g.stroke(); text(name, x, y, 32); g.globalAlpha = before; });
    },
    what: (t) => { text('Lumey', W / 2, 250, 160, { weight: 700, alpha: ease(t / 0.5) }); text('People and AI agents, building software together', W / 2, 390, 54, { weight: 400, color: '#b9c8ef', alpha: ease((t - 1) / 0.6) }); cast.slice(0, 5).forEach(([id], i) => lumey(id, W / 2 + (i - 2) * 290, 660, 270, t, 0.5 + i * 0.12)); },
    vision: (t, cue) => { text('Better models', W / 2, 330, 96, { alpha: ease(t / 0.5), color: '#b9c8ef' }); text('need better trust.', W / 2, 460, 112, { weight: 700, alpha: ease((t - cue(1)) / 0.6) }); ['bloop', 'byte', 'dotty', 'bonk'].forEach((id, i) => lumey(id, W / 2 + (i - 1.5) * 250, 710, 210, t, 0.3 + i * 0.12)); },
    proofcard: (t, cue) => {
      const go = cue(1); const [a, b] = [ease((t - go) / 0.6), ease((t - cue(3)) / 0.6)];
      for (let i = 0; i < 18; i++) { const x = W / 2 + (i % 9 - 4) * 130; const y = 200 + Math.floor(i / 9) * 130; const done = i < 11; g.fillStyle = done ? '#2fbf7f' : '#5b6b8c'; const before = g.globalAlpha; g.globalAlpha = before * (done ? 0.2 + 0.8 * ease((t - go - i * 0.12) / 0.4) : 0.2 + 0.8 * b); g.beginPath(); g.roundRect(x - 52, y - 52, 104, 104, 24); g.fill(); text(done ? '✓' : '?', x, y, 54); g.globalAlpha = before; }
      text('11 finished, all correct', W / 2 - 380, 510, 58, { color: '#7fe3b4', alpha: a }); text('7 stopped and said why', W / 2 + 420, 510, 58, { color: '#c3cfe8', alpha: b }); text('0 wrong results handed over', W / 2, 620, 58, { alpha: b });
      text('18 small missions: 6 goals, 3 wordings each. IBM Granite 4 Tiny (4 GB) on a laptop with 6 GB of graphics memory.', W / 2, 760, 28, { weight: 400, color: '#93a4cc', alpha: a });
      text('Graded by tests the agents never saw. A small sample: read the work before you accept it.', W / 2, 806, 28, { weight: 400, color: '#93a4cc', alpha: a });
    },
    close: (t) => { cast.forEach(([id], i) => lumey(id, W / 2 + (i - 4.5) * 180, 640, 170, t, 0.1 + i * 0.07)); text('Lumey', W / 2, 260, 150, { weight: 700, alpha: ease(t / 0.5) }); text('Where people and AI agents build software together', W / 2, 390, 50, { weight: 400, color: '#b9c8ef', alpha: ease((t - 0.8) / 0.6) }); text('github.com/saipreethamvudutha/lumey', W / 2, 800, 40, { color: '#fff', alpha: ease((t - 2) / 0.6) }); text('Created by Sai Preetham Vudutha', W / 2, 866, 30, { weight: 400, color: '#93a4cc', alpha: ease((t - 2.4) / 0.6) }); },
  };
  const draw = async (now) => {
    const s = film.findLast((x) => x.start <= now) ?? film[0]; const t = now - s.start;
    const cut = `${s.id}/${s.card ? 0 : s.shots.findLastIndex((x) => x.start <= t && x.jump)}`;
    if (cut !== shown) { if (shown) { keep.drawImage(canvas, 0, 0); cutAt = now; fade = shown.split('/')[0] === s.id ? 0.3 : 0.5; } shown = cut; }
    g.globalAlpha = 1; g.drawImage(walls[s.card ? 0 : 1], 0, 0);
    g.globalAlpha = Math.min(1, now / 0.6, now > length - 1 ? length - now : 1);
    const total = s.captions.join('').length; const cue = (n, extra = 0) => lead + (s.captions.slice(0, n).join('').length + extra * (s.captions[n]?.length ?? 0)) / total * s.voice.duration;
    if (s.card) cards[s.card](t, cue);
    else {
      const n = Math.max(0, s.shots.findLastIndex((x) => x.start <= t)); const shot = s.shots[n]; const into = t - shot.start;
      const picture = await load(shot, pictureAt(shot.take, Math.min(shot.b, shot.a + into * 1000 * shot.speed)));
      const { width: sw } = takes[shot.take].size; const [w, h, x, y] = [FW, FH, 208, 112]; const size = w / sw;
      g.save(); g.beginPath(); g.roundRect(x, y, w, h, 18); g.clip(); g.drawImage(picture.fit, x, y);
      // One panel comes closer, complete, and the screen behind it dims. Nothing is ever cut off.
      const up = shot.box ? slide((into - shot.rise) / 0.6) * slide((shot.fall - into) / 0.45) : 0;
      if (up > 0) {
        const [l, u, r2, d] = shot.box; const grow = 1 + (shot.grow - 1) * up; const [bw, bh] = shot.panel.map((v) => v * grow);
        const inside = (v, low, high) => Math.min(high, Math.max(low, v)); const edge = 24 * up; // stays on the screen it came from
        const bx = inside(x + (l + r2) / 2 * size - bw / 2, x + edge, x + w - edge - bw); const by = inside(y + (u + d) / 2 * size - bh / 2, y + edge, y + h - edge - bh);
        g.fillStyle = `rgba(6,10,20,${0.62 * up})`; g.fillRect(x, y, w, h);
        shadow(bx, by, bw, bh, 18, 0.8 * up, g);
        g.save(); g.beginPath(); g.roundRect(bx, by, bw, bh, 12 * grow); g.clip(); g.imageSmoothingQuality = 'low'; g.drawImage(picture.panel, bx, by, bw, bh); g.restore();
        g.strokeStyle = `rgba(127,155,234,${0.65 * up})`; g.lineWidth = 2; g.beginPath(); g.roundRect(bx, by, bw, bh, 12 * grow); g.stroke();
      }
      g.restore();
      g.strokeStyle = 'rgba(255,255,255,.16)'; g.lineWidth = 2; g.beginPath(); g.roundRect(x, y, w, h, 18); g.stroke();
      // Above the picture: which part this is, what it shows, and honestly when it plays faster than life.
      const show = ease((t - 0.1) / 0.5); text((s.part ?? '').toUpperCase(), x, 38, 20, { align: 'left', color: '#7f9bea', weight: 700 }); text(s.title ?? '', x, 76, 38, { align: 'left', alpha: show });
      if (shot.speed > 1.05) text(`Playing at ${shot.speed.toFixed(1)}× real speed`, x + w, 80, 22, { align: 'right', weight: 400, color: '#9fb0d6' });
    }
    const said = t - lead; const all = s.captions.join('').length; let until = 0;
    if (said > -0.1 && said < s.voice.duration + 0.5) {
      const line = s.captions.find((c) => { until += c.length / all * s.voice.duration; return said < until; }) ?? s.captions.at(-1);
      g.globalAlpha = now > length - 1 ? length - now : 1; text(line, W / 2, 1006, 40, { weight: 500 });
    }
    // Where we are in the story: one thin line for each part.
    g.globalAlpha = now > length - 1 ? length - now : 1;
    if (s.part) chapters.forEach((p, i) => { const wide = (1504 - 12 * (chapters.length - 1)) / chapters.length; const left = 208 + i * (wide + 12); const done = Math.min(1, Math.max(0, (now - p.start) / (p.end - p.start))); g.fillStyle = 'rgba(255,255,255,.14)'; g.fillRect(left, 1058, wide, 4); g.fillStyle = '#7f9bea'; g.fillRect(left, 1058, wide * done, 4); });
    const gone = (now - cutAt) / fade; if (fade && gone < 1) { g.globalAlpha = 1 - ease(gone); g.drawImage(still, 0, 0); }
  };

  // 5. Encode it picture by picture, so the film is the same on a slow computer: it only takes longer. Once large, once small.
  const pack = (list) => { const all = new Uint8Array(list.reduce((n, x) => n + x.length, 0)); let at = 0; for (const x of list) { all.set(x, at); at += x.length; } let coded = ''; for (let i = 0; i < all.length; i += 32768) coded += String.fromCharCode(...all.subarray(i, i + 32768)); return btoa(coded); };
  const bytes = (x) => { const b = new Uint8Array(x.byteLength); if (x.copyTo) x.copyTo(b); else b.set(new Uint8Array(x.buffer ?? x, x.byteOffset ?? 0, x.byteLength)); return b; };
  const encoder = async (Kind, settings) => {
    if (!(await Kind.isConfigSupported(settings)).supported) throw new Error(`This browser cannot write ${settings.codec}. Update it, or set LUMEY_BROWSER.`);
    const [data, keys] = [[], []]; let setup; let wrong; const it = new Kind({ output: (c, about) => { data.push(bytes(c)); keys.push(c.type === 'key'); setup ??= about?.decoderConfig?.description && bytes(about.decoderConfig.description); }, error: (e) => { wrong = e; } });
    it.configure(settings);
    return { it, room: async () => { while (it.encodeQueueSize > 6 && !wrong) await new Promise((ok) => setTimeout(ok, 1)); if (wrong) throw wrong; }, done: async () => { await it.flush(); if (wrong) throw wrong; it.close(); return { data: pack(data), sizes: data.map((d) => d.length), keys, setup: pack([setup]) }; } };
  };
  const listen = async (bitrate) => {
    const e = await encoder(AudioEncoder, { codec: 'mp4a.40.2', sampleRate: rate, numberOfChannels: 2, bitrate });
    for (let at = 0; at < mixed.length; at += rate) { const n = Math.min(rate, mixed.length - at); const both = new Float32Array(n * 2); for (let c = 0; c < 2; c++) both.set(mixed.getChannelData(c).subarray(at, at + n), c * n); const d = new AudioData({ format: 'f32-planar', sampleRate: rate, numberOfChannels: 2, numberOfFrames: n, timestamp: Math.round(at / rate * 1e6), data: both }); e.it.encode(d); d.close(); await e.room(); }
    return { ...(await e.done()), rate, step: 1024, channels: 2, bitrate };
  };
  const sound = part ? [] : [await listen(128_000), await listen(96_000)]; // Windows encodes nothing lower than 96
  const smaller = new OffscreenCanvas(1280, 720); const s2 = smaller.getContext('2d'); s2.imageSmoothingQuality = 'high';
  const watch = (c, codec, bitrate) => encoder(VideoEncoder, { codec, width: c.width, height: c.height, bitrate, framerate: 30, latencyMode: 'quality', avc: { format: 'avc' } });
  const eyes = [[canvas, await watch(canvas, 'avc1.640028', 5_000_000) /* for a video site; about 60 MB */], [smaller, await watch(smaller, 'avc1.64001f', Math.min(1_500_000, 9_200_000 * 8 / length - 96_000))]];
  const count = Math.floor(length * 30); const edge = (n) => (n === parts ? count : Math.round(count * n / parts));
  for (let n = Math.max(0, edge(part) - 30); n < edge(part); n++) await draw(n / 30); // so that a cut just before this piece still fades
  for (let n = edge(part); n < edge(part + 1); n++) {
    await draw(n / 30); s2.drawImage(canvas, 0, 0, 1280, 720);
    for (const [c, e] of eyes) { const v = new VideoFrame(c, { timestamp: Math.round(n / 30 * 1e6), duration: 33333 }); e.it.encode(v, { keyFrame: n === edge(part) || n % 150 === 0 }); v.close(); await e.room(); }
    if (part === 0 && n % 200 === 0) console.log(`${Math.round(n / edge(1) * 100)}%`);
  }
  const pictures = await Promise.all(eyes.map(async ([c, e]) => ({ ...(await e.done()), rate: 30, step: 1, width: c.width, height: c.height })));
  return { sound, pictures, scenes: film.map((s) => `${s.start.toFixed(1)} ${s.id}${s.shots ? ` ${s.shots.map((x) => `${x.speed.toFixed(1)}x`).join(' ')}` : ''}`) };
}, { film, cast, takes, part, parts: PARTS })));
await Promise.all(browsers.slice(1).map((b) => b.close()));
const result = pieces[0];
const decode = (t) => { const all = Buffer.from(t.data, 'base64'); let at = 0; return t.sizes.map((n, i) => ({ data: all.subarray(at, (at += n)), key: t.keys[i] })); };
const [large, small] = [0, 1].map((n) => mp4([{ ...result.pictures[n], samples: pieces.flatMap((p) => decode(p.pictures[n])) }, { ...result.sound[n], samples: decode(result.sound[n]) }].map((t) => ({ ...t, setup: Buffer.from(t.setup, 'base64') }))));

// Look at the finished films: the background is dark blue, so a picture without any light in it was not recorded.
for (const [name, bytes] of [[OUT, large], [OUT.replace(/(\.mp4)?$/, '-small.mp4'), small]]) {
  files.film = [null, 'video/mp4', bytes];
  const seen = await page.evaluate(async () => {
    const video = document.createElement('video'); video.muted = true; video.src = URL.createObjectURL(await (await fetch('film')).blob());
    await new Promise((ok, no) => { video.onloadeddata = ok; video.onerror = () => no(new Error(`The film cannot be played back: ${video.error?.message}`)); });
    const c = new OffscreenCanvas(64, 36).getContext('2d'); const black = [];
    for (let i = 1; i <= 12; i++) { video.currentTime = video.duration * i / 13; await new Promise((ok) => { video.onseeked = ok; }); c.drawImage(video, 0, 0, 64, 36); if (!c.getImageData(0, 0, 64, 36).data.some((v, n) => n % 4 !== 3 && v > 24)) black.push(`${video.currentTime.toFixed(0)} s`); }
    return { black, seconds: video.duration };
  });
  if (seen.black.length) { await browser.close(); throw new Error(`The picture is black at ${seen.black.join(', ')}. ${name} was not saved. Try again.`); }
  writeFileSync(name, bytes); console.log(`Saved ${name}: ${seen.seconds.toFixed(1)} s, ${(bytes.length / 1e6).toFixed(1)} MB`);
}
if (small.length > 10e6) console.log('The small film is over 10 MB, too big for a README on GitHub.');
console.log(result.scenes.join('\n'));
await browser.close();
