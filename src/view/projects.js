import fs from 'node:fs';
import path from 'node:path';

/**
 * Which project a working folder belongs to:
 *   1. config "projects": [{ "name": "shop", "path": "/work/shop" }]  (longest matching path wins)
 *   2. the nearest folder above it that is a git repository
 *   3. otherwise "Computer"
 */
export function projectResolver(configured = []) {
  const norm = (p) => path.resolve(String(p)).replace(/\\/g, '/').replace(/\/+$/, '');
  const conf = (configured || []).filter((x) => x && x.path).map((x) => ({ name: x.name || path.basename(x.path), root: norm(x.path) })).sort((a, b) => b.root.length - a.root.length);
  const cache = new Map();
  const gitRoot = (dir) => {
    let d = norm(dir);
    for (let i = 0; i < 40; i++) {
      if (cache.has(d)) return cache.get(d);
      try { if (fs.existsSync(path.join(d, '.git'))) { cache.set(d, d); return d; } } catch {}
      const up = path.dirname(d);
      if (up === d) break;
      d = up;
    }
    return null;
  };
  return (cwd) => {
    if (!cwd) return { id: 'computer', name: 'Computer', root: null };
    const c = norm(cwd);
    const hit = conf.find((x) => c === x.root || c.startsWith(x.root + '/'));
    if (hit) return { id: 'p:' + hit.root, name: hit.name, root: hit.root };
    const g = gitRoot(c);
    if (g) return { id: 'p:' + g, name: path.basename(g), root: g };
    return { id: 'computer', name: 'Computer', root: null };
  };
}
