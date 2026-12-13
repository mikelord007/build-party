/** Isomorphic UTF-8 decoding (no TextDecoder dependency). `fatal` rejects malformed input. */
export function utf8Decode(bytes: Uint8Array, fatal = false): string {
  let out = "";
  let chunk: number[] = [];
  const flush = (): void => {
    out += String.fromCharCode(...chunk);
    chunk = [];
  };
  const bad = (): number => {
    if (fatal) throw new Error("invalid UTF-8");
    return 0xfffd;
  };
  for (let i = 0; i < bytes.length; ) {
    const b0 = bytes[i]!;
    let cp: number;
    let need = 0;
    if (b0 < 0x80) cp = b0;
    else if (b0 >= 0xc2 && b0 < 0xe0) (cp = b0 & 0x1f), (need = 1);
    else if (b0 >= 0xe0 && b0 < 0xf0) (cp = b0 & 0x0f), (need = 2);
    else if (b0 >= 0xf0 && b0 < 0xf5) (cp = b0 & 0x07), (need = 3);
    else {
      cp = bad();
      i++;
      chunk.push(cp);
      continue;
    }
    let ok = i + need < bytes.length;
    for (let k = 1; k <= need && ok; k++) {
      const c = bytes[i + k];
      if (c === undefined || (c & 0xc0) !== 0x80) ok = false;
      else cp = (cp << 6) | (c & 0x3f);
    }
    if (ok && need > 0 && ((need === 2 && (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff))) || (need === 3 && (cp < 0x10000 || cp > 0x10ffff)))) ok = false;
    if (!ok) {
      chunk.push(bad());
      i++;
      continue;
    }
    i += need + 1;
    if (cp > 0xffff) {
      cp -= 0x10000;
      chunk.push(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    } else chunk.push(cp);
    if (chunk.length > 8192) flush();
  }
  flush();
  return out;
}
