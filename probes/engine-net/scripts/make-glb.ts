// Generates web/public/generated/props.glb without Blender and validates it with the
// Khronos glTF validator. Run: npx tsx scripts/make-glb.ts
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { writeGlb, validateGlb } from '../shared/glb';
import { lowPolyTree, prism } from '../shared/lowpoly';

const here = dirname(fileURLToPath(import.meta.url));
export const GLB_PATH = resolve(here, '../web/public/generated/props.glb');

export async function makeGlb(): Promise<{ path: string; bytes: number; validator: any }> {
  const glb = writeGlb([
    {
      name: 'Props',
      children: [
        { name: 'Tree', mesh: lowPolyTree() },
        { name: 'Rock', mesh: prism(5, 0.5, 0, 0.6, [128, 128, 140]), translation: [1.5, 0, 0] },
      ],
    },
  ]);
  validateGlb(glb);
  const require = createRequire(import.meta.url);
  const validator = require('gltf-validator');
  const report = await validator.validateBytes(glb, { uri: 'props.glb' });
  mkdirSync(dirname(GLB_PATH), { recursive: true });
  writeFileSync(GLB_PATH, glb);
  return {
    path: GLB_PATH,
    bytes: glb.byteLength,
    validator: {
      version: report.validatorVersion,
      errors: report.issues.numErrors,
      warnings: report.issues.numWarnings,
      infos: report.issues.numInfos,
      messages: report.issues.messages.filter((m: any) => m.severity <= 1).map((m: any) => `${m.code}: ${m.message} @ ${m.pointer}`),
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  makeGlb().then((r) => console.log(JSON.stringify(r, null, 2)));
}
