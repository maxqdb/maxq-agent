import { z } from 'zod';
import { kept } from './ask.mjs';
import { operations } from './operations.mjs';

export function schemas(tools) {
  return Object.fromEntries(Object.entries(tools).map(([name, t]) =>
    [name, { title: t.title, description: t.description, write: t.write, input: z.toJSONSchema(t.schema, { io: 'input' }) }]));
}

export function reference([mode], list) {
  const lines = ['# MaxQ operations', ''];
  const own = (list?.tools ?? []).map(({ name, description, inputSchema }) => [name, { description, input: inputSchema }]);
  for (const [name, { description, write, input }] of [...own, ...Object.entries(schemas(kept(operations({ mode }), list)))]) {
    lines.push('## ' + name + (write ? ' (mutates state)' : ''), '', description, '');
    const fields = Object.entries(input.properties ?? {});
    for (const [key, field] of fields) {
      const attrs = [field.type || 'JSON', input.required?.includes(key) ? 'required' : 'optional'];
      if (field.enum) attrs.push(field.enum.join(' | '));
      for (const prop of ['const', 'default', 'minimum', 'maximum', 'maxLength']) {
        if (Object.hasOwn(field, prop)) attrs.push(prop + ' ' + JSON.stringify(field[prop]));
      }
      lines.push(('- `' + key + '` (' + attrs.join(', ') + ') ' + (field.description || '')).trimEnd());
    }
    if (!fields.length) lines.push('No arguments.');
    lines.push('');
  }
  return lines.join('\n');
}
