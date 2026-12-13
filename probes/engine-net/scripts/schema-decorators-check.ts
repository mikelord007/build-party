// Does the legacy @type() decorator style work, and which tsconfig flags does it need?
// Run with each tsconfig (see npm run probe:schema-decorators). Prints JSON.
import { Schema, type, MapSchema, Encoder, Reflection } from '@colyseus/schema';

class P extends Schema { @type('float32') x: number = 1.5; }
class S extends Schema { @type('uint32') revision: number = 7; @type({ map: P }) players = new MapSchema<P>(); }

const out: Record<string, unknown> = { tsconfig: process.env.TSX_TSCONFIG_PATH ?? 'tsconfig.json' };
try {
  const s = new S(); s.players.set('a', new P());
  const enc = new Encoder(s);
  const bytes = enc.encodeAll();
  const handshake = Reflection.encode(enc);
  const decoder = Reflection.decode<any>(handshake); // returns a Decoder (reflection: no shared classes needed)
  decoder.decode(bytes);
  const decoded = decoder.state as any;
  out.ok = decoded.revision === 7 && decoded.players.get('a')?.x === 1.5;
  out.decoded = { revision: decoded.revision, x: decoded.players.get('a')?.x };
} catch (e) { out.ok = false; out.error = String((e as Error).message).slice(0, 200); }
console.log(JSON.stringify(out));
