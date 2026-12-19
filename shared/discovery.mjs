import { z } from 'zod';
import { operations } from './operations.mjs';

export function schemas(tools) {
  return Object.fromEntries(Object.entries(tools).map(([name, t]) =>
    [name, { title: t.title, description: t.description, write: t.write, input: z.toJSONSchema(t.schema, { io: 'input' }) }]));
}

export function reference(modes = ['read', 'write', 'audit']) {
  const lines = ['# MaxQ operations', ''];
  const entries = new Map();
  for (const mode of modes) {
    for (const [name, tool] of Object.entries(schemas(operations({ mode })))) {
      if (!entries.has(name)) entries.set(name, { tool, access: [] });
      entries.get(name).access.push(mode);
    }
  }
  for (const [name, { tool, access }] of entries) {
    lines.push('## ' + name, '', access.join(', ') + (tool.write ? ' (mutates state)' : ''), '', tool.description, '');
    for (const [key, field] of Object.entries(tool.input.properties)) {
      const attrs = [field.type || 'JSON', tool.input.required?.includes(key) ? 'required' : 'optional'];
      if (field.enum) attrs.push(field.enum.join(' | '));
      for (const prop of ['const', 'default', 'minimum', 'maximum', 'maxLength']) {
        if (Object.hasOwn(field, prop)) attrs.push(prop + ' ' + JSON.stringify(field[prop]));
      }
      lines.push(('- `' + key + '` (' + attrs.join(', ') + ') ' + (field.description || '')).trimEnd());
    }
    if (!Object.keys(tool.input.properties).length) lines.push('No arguments.');
    lines.push('');
  }
  return lines.join('\n');
}
