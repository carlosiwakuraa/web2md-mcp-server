/**
 * Effective value of an environment variable, or undefined.
 *
 * Returns undefined when it is missing, empty, whitespace-only or an unresolved
 * placeholder (`${user_config.xxx}`): when an optional field of the .mcpb manifest
 * is left blank, some hosts pass the literal through instead of an empty string.
 */
export function effectiveEnv(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.startsWith("${")) return undefined;
  return trimmed;
}
