// Read the 35 mm-equivalent focal length from a JPEG's EXIF, so photos from
// the gallery start from the right field of view.
export async function focal35(file) {
  try {
    const buf = new DataView(await file.slice(0, 256 * 1024).arrayBuffer());
    if (buf.getUint16(0) !== 0xffd8) return null;
    let off = 2;
    while (off + 4 < buf.byteLength) {
      const marker = buf.getUint16(off), len = buf.getUint16(off + 2);
      if (marker === 0xffe1 && buf.getUint32(off + 4) === 0x45786966) return readTiff(buf, off + 10);
      if ((marker & 0xff00) !== 0xff00) break;
      off += 2 + len;
    }
  } catch (e) { /* no EXIF */ }
  return null;
}

function readTiff(v, t) {
  const le = v.getUint16(t) === 0x4949;
  const u16 = (o) => v.getUint16(t + o, le), u32 = (o) => v.getUint32(t + o, le);
  const ifd = (o) => {
    const out = {}, n = u16(o);
    for (let i = 0; i < n; i++) {
      const e = o + 2 + i * 12, tag = u16(e), type = u16(e + 2);
      out[tag] = type === 3 ? u16(e + 8) : type === 4 ? u32(e + 8) : type === 5 ? u32(u32(e + 8)) / (u32(u32(e + 8) + 4) || 1) : null;
    }
    return out;
  };
  const ifd0 = ifd(u32(4));
  if (!ifd0[0x8769]) return null;
  const ex = ifd(ifd0[0x8769]);
  return ex[0xa405] || null; // FocalLengthIn35mmFilm
}

export const hfovLongFrom35 = (f35) => 2 * Math.atan(36 / 2 / f35) * 180 / Math.PI;
