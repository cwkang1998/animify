/**
 * Writes the JSON Schemas in public/schemas/ from the types in src/rig/schema.ts,
 * which stay the single source of truth.
 *
 *     npm run schema
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGenerator } from 'ts-json-schema-generator';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** Each generated schema: the type it describes and its file, relative to the repository. */
export const SCHEMAS = [
  { type: 'CharacterManifest', file: 'public/schemas/character.schema.json' },
  { type: 'RigTemplate', file: 'public/schemas/rig-template.schema.json' },
] as const;

/** Every schema in SCHEMAS, freshly generated, by file. */
export function generateSchemas(): Map<string, object> {
  const generator = createGenerator({
    path: path.join(ROOT, 'src/rig/schema.ts'),
    tsconfig: path.join(ROOT, 'tsconfig.json'),
    topRef: false,
    strictTuples: true,
    jsDoc: 'extended',
  });
  return new Map(SCHEMAS.map(({ type, file }) => [file, generator.createSchema(type)]));
}

if (import.meta.main) {
  for (const [file, schema] of generateSchemas()) {
    fs.mkdirSync(path.dirname(path.join(ROOT, file)), { recursive: true });
    fs.writeFileSync(path.join(ROOT, file), `${JSON.stringify(schema, null, 2)}\n`);
    console.log(`Wrote ${file}`);
  }
}
