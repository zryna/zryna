import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readStableFile } from '../m4/registry-files.mjs';
import { digest } from './workspace.mjs';

export function projectBuildEvidence(root, output, entry, source) {
  const bundle = '.zryna/out/sample-clean.build/';
  const manifestPath = bundle + 'zryna-manifest-v2.json';
  const artifactPath = 'javascript/sample-clean.mjs';
  if (output !== manifestPath) return null;
  try {
    const bytes = readStableFile(join(root, manifestPath), 64 * 1024, 'project build manifest');
    const manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    const sourceSha256 = digest(source);
    const [artifact] = manifest.artifacts;
    if (manifest.version !== 2 || manifest.entrypoint !== entry ||
        !isDeepStrictEqual(manifest.sources, [{ id: 0, path: entry, sha256: sourceSha256 }]) ||
        !isDeepStrictEqual(manifest.edges, []) || !isDeepStrictEqual(manifest.targets, ['javascript']) ||
        manifest.artifacts.length !== 1 || artifact.target !== 'javascript' || artifact.path !== artifactPath) {
      return null;
    }
    const actual = readStableFile(join(root, bundle, artifactPath), 512 * 1024, 'project build artifact');
    const artifactSha256 = digest(actual);
    if (actual.length !== artifact.bytes || artifactSha256 !== artifact.sha256) return null;
    return { sourceSha256, manifestSha256: digest(bytes), artifactSha256 };
  } catch {
    return null;
  }
}
