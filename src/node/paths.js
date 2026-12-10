import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const HERE = path.dirname(fileURLToPath(import.meta.url)); // src/node
export const SRC_DIR = path.resolve(HERE, '..'); // src
export const ROOT = path.resolve(SRC_DIR, '..'); // /workspace
export const SAMPLE_DIR = path.join(ROOT, 'sample-data');
export const BUNDLE_DIR = path.join(SAMPLE_DIR, 'bundle');
export const PHOTOMETER_DIR = path.join(SAMPLE_DIR, 'photometer');
export const ANALYSIS_DIR = path.join(SAMPLE_DIR, 'analysis');
export const REVISION_DIR = path.join(SAMPLE_DIR, 'revision');
export const VERSION_SELECTION_DIR = path.join(SAMPLE_DIR, 'version-selection');
export const WEB_DIR = path.join(ROOT, 'web');
