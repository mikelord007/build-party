# Build Party worker: headless Blender decimation pass (optional; used by optimiseModel when
# `blender` is on PATH). Invoked with an argv list (never through a shell):
#   blender -b --factory-startup --python-exit-code 3 --python decimate.py -- <in.glb> <out.glb> <ratio>
# Imports one GLB, applies a collapse Decimate modifier with the given ratio to every mesh, and
# exports a GLB without textures, cameras, lights or animations. Reads/writes only the two paths.
import sys

import bpy

argv = sys.argv[sys.argv.index("--") + 1:]
if len(argv) != 3:
    raise SystemExit("usage: decimate.py -- <in.glb> <out.glb> <ratio>")
src, dst, ratio = argv[0], argv[1], float(argv[2])
if not (0.0 < ratio <= 1.0):
    raise SystemExit("ratio must be in (0, 1]")

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=src)
for obj in list(bpy.context.scene.objects):
    if obj.type != "MESH":
        continue
    mod = obj.modifiers.new(name="bp_decimate", type="DECIMATE")
    mod.decimate_type = "COLLAPSE"
    mod.ratio = ratio
    bpy.context.view_layer.objects.active = obj
    bpy.ops.object.modifier_apply(modifier=mod.name)

bpy.ops.export_scene.gltf(
    filepath=dst,
    export_format="GLB",
    export_yup=True,
    export_apply=True,
    export_animations=False,
    export_cameras=False,
    export_lights=False,
    export_image_format="NONE",
)
