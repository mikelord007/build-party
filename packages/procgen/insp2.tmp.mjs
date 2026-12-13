import * as S from "@buildparty/simulation";
import { DEFAULT_TERRAIN } from "@buildparty/protocol";
const t = S.buildTerrain(DEFAULT_TERRAIN, []);
const [hx,,hz]=t.landmarks.hilltop;
for (const ang of [0,45,90,135,180,225,270,315]) {
  const a=ang*Math.PI/180; const row=[];
  for (let r=0;r<=60;r+=5) row.push(S.heightAt(t.heightfield,hx+Math.sin(a)*r,hz+Math.cos(a)*r).toFixed(1));
  console.log(ang, row.join(" "));
}
console.log(Object.keys(t.landmarks));
