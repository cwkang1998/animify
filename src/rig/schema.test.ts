import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv';
import { beforeAll, describe, expect, it } from 'vitest';
import { SCHEMAS, generateSchemas } from '../../scripts/generate_schemas';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const [CHARACTER_SCHEMA, TEMPLATE_SCHEMA] = SCHEMAS.map(({ file }) => file);

function readJson(rel: string): unknown {
  return JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
}

const ajv = new Ajv({ allErrors: true });
const validateCharacter = ajv.compile(readJson(CHARACTER_SCHEMA) as object);
const validateTemplate = ajv.compile(readJson(TEMPLATE_SCHEMA) as object);

function errorsOf(validate: typeof validateCharacter, data: unknown): string[] {
  return validate(data)
    ? []
    : (validate.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message} ${JSON.stringify(e.params)}`);
}

describe('committed JSON Schemas', () => {
  let fresh: Map<string, object>;
  beforeAll(() => {
    fresh = generateSchemas();
  }, 60_000);

  it.each(SCHEMAS.map(({ file }) => file))('%s matches src/rig/schema.ts (run `npm run schema`)', (file) => {
    expect(readJson(file)).toEqual(fresh.get(file));
  });
});

describe('shipped files validate', () => {
  const characters = fs
    .readdirSync(path.join(ROOT, 'public/characters'))
    .map((id) => `public/characters/${id}/character.json`)
    .filter((rel) => fs.existsSync(path.join(ROOT, rel)))
    .sort();
  const templates = fs
    .readdirSync(path.join(ROOT, 'public/rig_templates'))
    .filter((f) => f.endsWith('.json'))
    .map((f) => `public/rig_templates/${f}`)
    .sort();

  it('include a character and a template', () => {
    expect(characters.length).toBeGreaterThan(0);
    expect(templates.length).toBeGreaterThan(0);
  });

  it.each(characters)('%s', (rel) => {
    expect(errorsOf(validateCharacter, readJson(rel))).toEqual([]);
  });

  it.each(templates)('%s', (rel) => {
    expect(errorsOf(validateTemplate, readJson(rel))).toEqual([]);
  });
});

describe('character schema', () => {
  const minimal = (): Record<string, unknown> => ({
    version: 3,
    name: 'Mia',
    template: 'anime_humanoid',
    masterWidth: 400,
    masterHeight: 600,
    skeleton: [
      { name: 'root', at: [200, 590] },
      { name: 'head', parent: 'root', at: [200, 225], tip: [200, 45] },
    ],
    layers: [
      { id: 'head_base', role: 'head_base', file: 'layers/head_base.png', bbox: [120, 40, 280, 220], z: 0 },
      { id: 'eye_sclera_left', role: 'eye_sclera', file: 'layers/eye.png', bbox: [210, 110, 250, 150], z: 0.1 },
      {
        id: 'iris_left',
        role: 'iris',
        file: 'layers/iris.png',
        bbox: [210, 110, 250, 150],
        z: 0.2,
        clipMask: 'eye_sclera_left',
      },
    ],
  });

  it('accepts a minimal manifest', () => {
    expect(errorsOf(validateCharacter, minimal())).toEqual([]);
  });

  it.each(['layers', 'skeleton'])('rejects a manifest without %s', (field) => {
    const manifest = minimal();
    delete manifest[field];
    expect(errorsOf(validateCharacter, manifest)).not.toEqual([]);
  });

  it('rejects a bbox that is not four numbers', () => {
    for (const bbox of [[120, 40, 280], [120, 40, 280, 220, 1], [120, 40, '280', 220]]) {
      const manifest = minimal();
      (manifest.layers as { bbox: unknown }[])[0].bbox = bbox;
      expect(errorsOf(validateCharacter, manifest), JSON.stringify(bbox)).not.toEqual([]);
    }
  });

  it('rejects any version but 3', () => {
    for (const version of [1, 2, 4, '3']) {
      expect(errorsOf(validateCharacter, { ...minimal(), version }), String(version)).not.toEqual([]);
    }
  });
});
