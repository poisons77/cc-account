/** The shapes the MCP tools describe their arguments and answers with, and the check of a call against them. */
export const text = (description, maxLength = 200) => ({ type: 'string', minLength: 1, maxLength, description });
export const number = (description, limits = {}) => ({ type: 'number', description, ...limits });
export const object = (properties, required = []) => ({ type: 'object', properties, required });

/** What is wrong with a tool's arguments, or null: required ones there, each of its type and limits. */
export function problemWith(schema, args) {
  for (const key of schema.required) if (args[key] === undefined) return `'${key}' is missing.`;
  for (const [key, value] of Object.entries(args)) {
    const wanted = Object.hasOwn(schema.properties, key) ? schema.properties[key] : null;
    if (!wanted) return `'${key}' is not an argument of this tool.`;
    if (typeof value !== wanted.type) return `'${key}' must be a ${wanted.type}.`;
    if (wanted.type === 'string' && (value.length < wanted.minLength || value.length > wanted.maxLength)) return `'${key}' must have ${wanted.minLength} to ${wanted.maxLength} characters.`;
    if (wanted.type === 'number' && !(value >= (wanted.minimum ?? -Infinity) && value <= (wanted.maximum ?? Infinity))) return `'${key}' is out of range.`;
  }
  return null;
}
