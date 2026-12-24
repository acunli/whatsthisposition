#!/usr/bin/env python3
"""Bakes the home page's 3D chess set into public/models/set/.

Source: the "Chess Set" model by Riley Queen on Poly Haven (CC0,
https://polyhaven.com/a/chess_set). One mesh per piece type (both colours share it, as the
model's do: Black's are White's turned round) and the board.

Output:
  set.bin.gz        geometry, gzipped (unpacked in the browser with DecompressionStream):
                    "WTPS", version 2, mesh count, then per mesh: vertex count, index count,
                    bounding box (lo xyz, size xyz, float32), then its streams: positions x, y
                    and z and uvs u and v (uint16, quantized to the box and to 0..1), normals
                    (two uint8 per vertex, octahedral), indices (uint16). Every uint16 stream is
                    stored as zigzagged differences from the previous value, high bytes first,
                    then low bytes: about half the size of plain values once gzipped. Each mesh
                    is padded to 4 bytes. Meshes in the order pawn, knight, bishop, rook, queen,
                    king, board. Units: one square = 1; pieces stand on y = 0 centred on their
                    square, the board's top is y = 0 and a1 is at -x, +z (read by
                    src/components/home/HeroBoard.tsx).
  {white,black,board}-color.webp   base colour (sRGB)
  {white,black,board}-normal.webp  OpenGL normal map
  {white,black,board}-arm.webp     ambient occlusion, roughness, metalness (half size)

Usage (needs cwebp and sips, both on a Mac with Homebrew's webp; downloads go to a folder
of your choice, outside the repo):
  D=/tmp/chess-set; mkdir -p $D/textures; cd $D
  B=https://dl.polyhaven.org/file/ph-assets/Models
  curl -O $B/gltf/1k/chess_set/chess_set_1k.gltf -O $B/gltf/1k/chess_set/chess_set.bin
  for f in pieces_white pieces_black board; do for k in diff nor_gl arm; do
    curl -o textures/chess_set_${f}_${k}_1k.jpg $B/jpg/1k/chess_set/chess_set_${f}_${k}_1k.jpg
  done; done
  python3 scripts/bake-set.py $D public/models/set
"""
import gzip, json, os, struct, subprocess, sys

D, OUT = sys.argv[1], sys.argv[2]
os.makedirs(OUT, exist_ok=True)
g = json.load(open(D + '/chess_set_1k.gltf'))
b = open(D + '/chess_set.bin', 'rb').read()


def acc(i):
    a = g['accessors'][i]
    bv = g['bufferViews'][a['bufferView']]
    off = bv.get('byteOffset', 0) + a.get('byteOffset', 0)
    n = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4}[a['type']]
    fmt = {5126: 'f', 5123: 'H', 5125: 'I'}[a['componentType']]
    sz = struct.calcsize(fmt)
    stride = bv.get('byteStride', sz * n)
    return [struct.unpack_from('<' + fmt * n, b, off + k * stride) for k in range(a['count'])]


nodes = {n['name']: n for n in g['nodes']}
SQ = abs(nodes['piece_knight_white_01']['translation'][0] - nodes['piece_bishop_white_01']['translation'][0])
TOP = nodes['piece_knight_white_01']['translation'][1]  # the board's top surface
ORDER = ['piece_pawn_white_01', 'piece_knight_white_01', 'piece_bishop_white_01', 'piece_rook_white_01',
         'piece_queen_white', 'piece_king_white', 'board']


def mesh(name):
    """One node's primitives merged: positions in squares (board turned so a1 is at -x, +z)."""
    m = g['meshes'][nodes[name]['mesh']]
    P, N, U, I = [], [], [], []
    for p in m['primitives']:
        base = len(P)
        pos = acc(p['attributes']['POSITION'])
        nor = acc(p['attributes']['NORMAL'])
        for (x, y, z), (nx, ny, nz) in zip(pos, nor):
            if name == 'board':
                # A quarter turn about y puts the model's a1 corner at -x, +z, and its top at y = 0.
                P.append((z / SQ, (y - TOP) / SQ, -x / SQ))
                N.append((nz, ny, -nx))
            else:
                P.append((x / SQ, y / SQ, z / SQ))
                N.append((nx, ny, nz))
        U += acc(p['attributes']['TEXCOORD_0'])
        I += [base + i[0] for i in acc(p['indices'])]
    return P, N, U, I


def u16(vals):
    """Zigzagged differences, wrapping at 16 bits, high bytes then low bytes."""
    prev, z = 0, []
    for v in vals:
        d = (v - prev) & 0xFFFF
        prev = v
        d = d - 0x10000 if d >= 0x8000 else d
        z.append(((d << 1) ^ (d >> 15)) & 0xFFFF)
    return bytes(x >> 8 for x in z) + bytes(x & 255 for x in z)


def octa(n):
    """A unit normal as two bytes (octahedral mapping)."""
    l = abs(n[0]) + abs(n[1]) + abs(n[2]) or 1
    x, y, z = n[0] / l, n[1] / l, n[2] / l
    if z < 0:
        x, y = (1 - abs(y)) * (1 if x >= 0 else -1), (1 - abs(x)) * (1 if y >= 0 else -1)
    return round((x * 0.5 + 0.5) * 255), round((y * 0.5 + 0.5) * 255)


out = bytearray(b'WTPS' + struct.pack('<II', 2, len(ORDER)))
for name in ORDER:
    P, N, U, I = mesh(name)
    n, m = len(P), len(I)
    lo = [min(v[k] for v in P) for k in range(3)]
    size = [max(v[k] for v in P) - lo[k] or 1 for k in range(3)]
    out += struct.pack('<II', n, m) + struct.pack('<6f', *lo, *size)
    for k in range(3):
        out += u16([max(0, min(65535, round((v[k] - lo[k]) / size[k] * 65535))) for v in P])
    for k in range(2):
        out += u16([round(min(1, max(0, uv[k])) * 65535) for uv in U])
    o = [octa(v) for v in N]
    out += bytes(a for a, _ in o) + bytes(c for _, c in o)
    out += u16(I)
    out += b'\0' * (-len(out) % 4)
    print(name, n, 'verts', m // 3, 'tris; size', [round(x, 2) for x in size])
open(OUT + '/set.bin.gz', 'wb').write(gzip.compress(bytes(out), 9, mtime=0))
print('geometry', len(out), 'bytes,', os.path.getsize(OUT + '/set.bin.gz'), 'gzipped')

T = D + '/textures/chess_set_'
for src, dst in [('pieces_white', 'white'), ('pieces_black', 'black'), ('board', 'board')]:
    for k, kind, q, size in [('diff', 'color', 74, 1024), ('nor_gl', 'normal', 70, 1024), ('arm', 'arm', 60, 512)]:
        f = OUT + '/%s-%s.webp' % (dst, kind)
        subprocess.run(['cwebp', '-quiet', '-q', str(q), '-resize', str(size), '0', T + '%s_%s_1k.jpg' % (src, k), '-o', f], check=True)
        print(os.path.basename(f), os.path.getsize(f))
