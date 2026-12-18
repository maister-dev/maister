export const PROJECT_SLUG_MAX_LENGTH = 64;
export const PROJECT_NAME_MAX_LENGTH = 200;

/** Both forms preview the exact slug checked by the registration transaction. */
export function projectSlugCandidate(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}
