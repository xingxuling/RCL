import { parseRealityWithLocations } from './parser.mjs';

// Bind references through the parsed language tree, never through textual matches.
// Function parameters, match bindings and UI-local state have separate namespaces.
export function buildFacetOccurrences(source, facets, uri) {
  const { ast, locations, typeLocations, tokens } = parseRealityWithLocations(source);
  const identifiers = tokens.filter(token => token.type === 'IDENT').map(token => ({
    start: { line: token.line - 1, character: token.column - 1 },
    end: { line: token.line - 1, character: token.column - 1 + token.value.length },
  }));
  const compare = (left, right) => left.line - right.line || left.character - right.character;
  const identifierRanges = range => {
    if (!range) return [];
    let low = 0, high = identifiers.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (compare(identifiers[middle].start, range.start) < 0) low = middle + 1;
      else high = middle;
    }
    const result = [];
    for (let index = low; index < identifiers.length && compare(identifiers[index].end, range.end) <= 0; index++) result.push(identifiers[index]);
    return result;
  };
  const names = new Set(facets.map(facet => facet.path));
  const declarations = {}, occurrences = [];
  const resolve = (path, locals) => {
    if (locals.has(path)) return null;
    if (names.has(path)) return path;
    const firstDot = path.indexOf('.');
    if (firstDot === -1 || locals.has(path.slice(0, firstDot))) return null;
    let dot = path.lastIndexOf('.');
    while (dot > 0) {
      const prefix = path.slice(0, dot);
      if (names.has(prefix)) return prefix;
      dot = path.lastIndexOf('.', dot - 1);
    }
    return null;
  };
  const occurrence = (facet, node, kind) => {
    const range = locations.get(node);
    if (facet && range) occurrences.push({ facet, uri, range, identifierRanges: identifierRanges(range), kind });
  };
  const walk = (node, locals = new Set()) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const item of node) walk(item, locals); return; }
    if (node.kind === 'NativeUIDecl') return;
    if (node.kind === 'ReckonDecl') { walk(node.expression, new Set(node.params.map(param => param.name))); return; }
    if (node.kind === 'MatchUnionExpr') {
      walk(node.target, locals);
      for (const item of node.cases) walk(item.expression, new Set([...locals, ...item.bindings]));
      return;
    }
    if (node.kind === 'FacetDecl' && names.has(node.path)) {
      // A legal facet can be named __proto__; assignment on an ordinary object
      // would change its prototype instead of recording an own declaration.
      Object.defineProperty(declarations, node.path, { enumerable: true, configurable: true, writable: true,
        value: { range: locations.get(node), typeRange: typeLocations.get(node),
          typeIdentifierRanges: identifierRanges(typeLocations.get(node)) } });
      occurrence(node.path, node, 'declaration');
      walk(node.value, locals);
      return;
    }
    if (node.kind === 'PathExpr') { occurrence(resolve(node.path, locals), node, 'reference'); return; }
    if (typeof node.target === 'string' && locations.has(node)) occurrence(resolve(node.target, new Set()), node, 'write');
    for (const value of Object.values(node)) walk(value, locals);
  };
  walk(ast);
  return { declarations, occurrences };
}
