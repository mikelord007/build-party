import * as S from "@buildparty/simulation";
import { DEFAULT_TERRAIN } from "@buildparty/protocol";
const base = S.buildTerrain(DEFAULT_TERRAIN, []);
const [hx,,hz]=base.landmarks.hilltop;
const H=+process.argv[2]||24, P=+process.argv[3]||27, slope=+process.argv[4]||0.4, step=+process.argv[5]||6, F=+process.argv[6]||12;
const outer = P + (H-3)/slope;
const edits=[];
for (let R=outer+F; R> P; R-=step) {
  const inner = R - F; // full weight radius
  const T = Math.max(3, H - slope*Math.max(0, inner - P) - slope*F*0.5);
  edits.push({kind:"flatten", region:{shape:"circle", centre:[hx,hz], radius:R}, falloff:F, strength:1, targetHeight: T});
}
edits.push({kind:"flatten", region:{shape:"circle", centre:[hx,hz], radius:P+4}, falloff:4, strength:1, targetHeight:H});
let hf = base.heightfield;
for (const e of edits) hf = S.applyTerrainEdit(hf, e);
let worst=0;
for (let ang=0; ang<360; ang+=15){ const a=ang*Math.PI/180; const row=[]; let prev=null;
  for (let r=0;r<=110;r+=2){ const h=S.heightAt(hf,hx+Math.sin(a)*r,hz+Math.cos(a)*r); if(prev!==null && r>4){ const s=Math.atan(Math.abs(h-prev)/2)*180/Math.PI; if (s>worst) worst=s;} prev=h; if(r%10==0) row.push(h.toFixed(1)); }
  if (ang%90==0) console.log(ang,row.join(" "));}
console.log("edits",edits.length,"worst slope deg",worst.toFixed(1));
