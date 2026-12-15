/** Copy of noiseBuffer() from apps/web/src/audio/sounds.ts (seeded pink-ish noise, loop-safe). */
export function noiseBuffer(ctx: BaseAudioContext, seconds = 10, fade = 0.5): AudioBuffer {
  const len = Math.floor(ctx.sampleRate * seconds);
  const fl = Math.floor(ctx.sampleRate * fade);
  const warm = 4096;
  const raw = new Float32Array(len + fl + warm);
  let seed = 1234567;
  let b0 = 0, b1 = 0, b2 = 0;
  for (let i = 0; i < raw.length; i++) {
    // Math.imul: a plain `seed * 1103515245` exceeds 2^53, drops low bits, and the generator then
    // falls into a 419-sample cycle after ~16k samples -- the "noise" became a 114.6 Hz buzz
    // (harmonics 229 / 343 Hz) that the wind / water low-passes turned into a steady hum.
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    const w = (seed / 0xffffffff) * 2 - 1;
    b0 = 0.99765 * b0 + w * 0.099046;
    b1 = 0.963 * b1 + w * 0.2965164;
    b2 = 0.57 * b2 + w * 1.0526913;
    raw[i] = b0 + b1 + b2 + w * 0.1848;
  }
  const src = raw.subarray(warm);
  let mean = 0;
  for (let i = 0; i < len; i++) mean += src[i] as number;
  mean /= len;
  const b = ctx.createBuffer(1, len, ctx.sampleRate);
  const d = b.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = (src[i] as number) - mean;
  // Seamless loop: blend the tail continuation (samples len..len+fl) into the head.
  for (let i = 0; i < fl; i++) {
    const x = i / fl;
    d[i] = ((src[i] as number) - mean) * Math.sin((x * Math.PI) / 2) + ((src[len + i] as number) - mean) * Math.cos((x * Math.PI) / 2);
  }
  let ss = 0;
  for (let i = 0; i < len; i++) ss += (d[i] as number) ** 2;
  const k = 0.35 / Math.max(1e-9, Math.sqrt(ss / len));
  for (let i = 0; i < len; i++) d[i] = (d[i] as number) * k;
  return b;
}
