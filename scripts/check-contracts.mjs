import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import * as z from 'zod';

const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== '--root')) throw new Error('Usage: check-contracts.mjs [--root directory]');
const root = args.length ? resolve(args[1]) : join(dirname(fileURLToPath(import.meta.url)), '..');
const failures = [];
const check = (condition, message) => { if (!condition) failures.push(message); };
try {
  const { toolDefinitions, getJobSchema, guideSchema } = await import(pathToFileURL(join(root, 'dist/tools.js')).href);
  const skill = readFileSync(join(root, 'skills/coreldraw-automation/SKILL.md'), 'utf8');
  const references = readFileSync(join(root, 'skills/coreldraw-automation/references/tools.md'), 'utf8');
  const recipes = readFileSync(join(root, 'skills/coreldraw-automation/references/recipes.md'), 'utf8');
  const descriptions = JSON.parse(references.match(/```json\r?\n([\s\S]*?)\r?\n```/)?.[1] ?? '{}');
  const block = references.match(/```jsonl\r?\n([\s\S]*?)\r?\n```/);
  if (!block) throw new Error('Missing public contract metadata');
  const contracts = block[1].split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  const schemas = { ...toolDefinitions, corel_get_job: { schema: getJobSchema }, corel_guide: { schema: guideSchema } };
  for (const row of references.matchAll(/^\| `(corel_[a-z_]+)` \|/gm))
    check(Object.hasOwn(schemas, row[1]), `unknown tool row ${row[1]}`);
  const documented = new Map();
  for (const contract of contracts) {
    check(!documented.has(contract.tool), `duplicate tool ${contract.tool}`);
    check(Object.hasOwn(schemas, contract.tool), `unknown tool ${contract.tool}`);
    documented.set(contract.tool, contract);
  }
  for (const [name, { schema }] of Object.entries(schemas)) {
    if (toolDefinitions[name]) check(descriptions[name] === toolDefinitions[name].description, `description mismatch ${name}`);
    check(references.includes(`| \`${name}\` |`), `missing tool description ${name}`);
    const contract = documented.get(name);
    if (!contract) { failures.push(`missing tool metadata ${name}`); continue; }
    const input = z.toJSONSchema(schema, { io: 'input' });
    const defaults = {}, enums = {};
    for (const [key, field] of Object.entries(input.properties ?? {})) {
      if (Object.hasOwn(field, 'default')) defaults[key] = field.default;
      if (field.enum) enums[key] = field.enum;
    }
    check(isDeepStrictEqual(contract.required, input.required ?? []), `required fields mismatch ${name}`);
    check(isDeepStrictEqual(contract.defaults, defaults), `defaults mismatch ${name}`);
    check(isDeepStrictEqual(contract.enums, enums), `enum values mismatch ${name}`);
  }
  check(skill.includes('references/tools.md') && skill.includes('corel_create_shapes'), 'skill does not link public tools');
  // The C# worker keeps its own copy of the export format list; both must stay equal.
  const workerContracts = join(root, 'worker/CorelMcp.Worker/Operations/OperationContracts.cs');
  const formats = toolDefinitions.corel_export?.schema.shape.format?.options;
  if (existsSync(workerContracts) && Array.isArray(formats)) {
    const list = readFileSync(workerContracts, 'utf8').match(/export\.Format is not \(([^)]*)\)/)?.[1];
    check(list !== undefined, 'worker export format list is not recognisable');
    const worker = new Set([...(list ?? '').matchAll(/"([a-z]+)"/g)].map(match => match[1]));
    check(isDeepStrictEqual([...worker].sort(), [...formats].sort()),
      `export formats differ: mcp ${formats.join(',')} vs worker ${[...worker].join(',')}`);
  }
  for (const file of ['batch.json', 'cdr-copy.json', 'create-geometry.json', 'text-unicode.json', 'fill-outline.json', 'fountain-fill.json', 'transparency-shadow.json', 'duplicate-offset.json', 'layer-group.json', 'boolean-shapes.json', 'curve-nodes.json', 'transforms.json', 'production.json', 'layout.json', 'import-assembly.json']) {
    check(existsSync(join(root, 'skills/coreldraw-automation/examples', file)), `missing recipe ${file}`);
    check(recipes.includes(file), `recipe ${file} is not documented`);
    if (existsSync(join(root, 'skills/coreldraw-automation/examples', file))) {
      const recipe = JSON.parse(readFileSync(join(root, 'skills/coreldraw-automation/examples', file), 'utf8'));
      check(recipe.schema_version === 1 && Array.isArray(recipe.preconditions) && recipe.preconditions.length > 0, `invalid recipe ${file}`);
      for (const step of recipe.steps ?? [])
        check(toolDefinitions[step.tool]?.schema.safeParse(step.arguments).success === true, `recipe schema mismatch ${file}/${step.tool}`);
    }
  }
} catch (error) {
  failures.push(error.message);
}
if (failures.length) { console.error(failures.map(failure => `contract: ${failure}`).join('\n')); process.exitCode = 1; }
else console.log('contracts ok');
