// Board projections send the flag. The live state graph carries the individual returns.
/**
 * @param {Record<string, any>} metadata
 * @returns {boolean}
 */
export function hasMainReturn(metadata) {
  if (!metadata?.mainRequest) return false;
  return metadata.projectReturned ?? metadata.returns?.some(event => event.routed && event.terminal) ?? false;
}
