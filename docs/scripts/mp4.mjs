/**
 * Write an MP4 file from pictures and sound that a browser has already encoded (H.264 and AAC).
 * Only what the demo film needs: one picture track, one sound track, a fixed number of pictures a
 * second, and the index at the front, so a web page can start playing before it has everything.
 */
const u8 = (...n) => Buffer.from(n);
const u16 = (...n) => { const b = Buffer.alloc(n.length * 2); n.forEach((v, i) => b.writeUInt16BE(v, i * 2)); return b; };
const u32 = (...n) => { const b = Buffer.alloc(n.length * 4); n.forEach((v, i) => b.writeUInt32BE(v, i * 4)); return b; };
const zero = (n) => Buffer.alloc(n);
const box = (type, ...parts) => { const body = Buffer.concat(parts); return Buffer.concat([u32(body.length + 8), Buffer.from(type, 'latin1'), body]); };
const full = (type, flags, ...parts) => box(type, u32(flags), ...parts);
const matrix = u32(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000);
const part = (tag, ...body) => { const b = Buffer.concat(body); return Buffer.concat([u8(tag, b.length), b]); }; // of the sound description; always short

const pictures = (t) => box('avc1', zero(6), u16(1), zero(16), u16(t.width, t.height), u32(0x480000, 0x480000, 0), u16(1), zero(32), u16(24, 0xffff), box('avcC', t.setup));
const sound = (t) => box('mp4a', zero(6), u16(1), zero(8), u16(t.channels, 16, 0, 0), u32(t.rate * 65536), full('esds', 0, part(3, u16(2), u8(0), part(4, u8(0x40, 0x15, 0, 0, 0), u32(t.bitrate, t.bitrate), part(5, t.setup)), part(6, u8(2)))));

function track(t, id, chunks, offsets) {
  const seconds = (t.samples.length * t.step) / t.rate; const film = !!t.width; const keys = t.samples.flatMap((s, i) => (s.key ? [i + 1] : []));
  return box('trak',
    full('tkhd', 3, u32(0, 0, id, 0, Math.round(seconds * 1000)), zero(12), u16(film ? 0 : 0x100, 0), matrix, u32((t.width ?? 0) * 65536, (t.height ?? 0) * 65536)),
    box('mdia', full('mdhd', 0, u32(0, 0, t.rate, t.samples.length * t.step), u16(0x55c4, 0)), full('hdlr', 0, u32(0), Buffer.from(film ? 'vide' : 'soun'), zero(13)),
      box('minf', film ? full('vmhd', 1, zero(8)) : full('smhd', 0, zero(4)), box('dinf', full('dref', 0, u32(1), full('url ', 1))),
        box('stbl', full('stsd', 0, u32(1), film ? pictures(t) : sound(t)), full('stts', 0, u32(1, t.samples.length, t.step)),
          ...(film ? [full('stss', 0, u32(keys.length, ...keys))] : []),
          full('stsc', 0, u32(chunks.length, ...chunks.flatMap((c, i) => [i + 1, c.length, 1]))),
          full('stsz', 0, u32(0, t.samples.length, ...t.samples.map((s) => s.data.length))),
          full('stco', 0, u32(offsets.length, ...offsets))))));
}

/**
 * @param tracks Two tracks of { rate, step, setup, samples: [{ data, key }] }: `rate` ticks a second,
 * `step` ticks for each sample, `setup` the encoder's own description. Pictures add { width, height };
 * sound adds { channels, bitrate }.
 */
export function mp4(tracks) {
  // Pictures and sound take turns, a second of each, so a player never has to look far ahead.
  const chunks = tracks.map((t) => { const each = Math.max(1, Math.round(t.rate / t.step)); return Array.from({ length: Math.ceil(t.samples.length / each) }, (_, i) => t.samples.slice(i * each, (i + 1) * each)); });
  const start = box('ftyp', Buffer.from('isom'), u32(512), Buffer.from('isomiso2avc1mp41'));
  const length = Math.max(...tracks.map((t) => (t.samples.length * t.step) / t.rate));
  const index = (offsets) => box('moov', full('mvhd', 0, u32(0, 0, 1000, Math.round(length * 1000), 0x10000), u16(0x100), zero(10), matrix, zero(24), u32(tracks.length + 1)), ...tracks.map((t, i) => track(t, i + 1, chunks[i], offsets[i])));
  let at = start.length + index(chunks.map((c) => c.map(() => 0))).length + 8;
  const [offsets, media] = [chunks.map(() => []), []];
  for (let n = 0; n < Math.max(...chunks.map((c) => c.length)); n++) for (const [i, c] of chunks.entries()) if (c[n]) { offsets[i].push(at); for (const s of c[n]) { media.push(s.data); at += s.data.length; } }
  return Buffer.concat([start, index(offsets), box('mdat', ...media)]);
}
