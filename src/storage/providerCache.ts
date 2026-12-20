// Authentication is loaded on every route. Keep this independent of storage
// providers so the landing page doesn't have to load the document decoder.
const MAX_FOLDER_CACHE_ENTRIES = 4;

// A provider token identifies the signed-in account for this in-memory cache.
// Keeping one global id allowed an account switch to reuse another account's
// folder until logout happened to clear it.
const cachedFolderIds = new Map<string, string>();

export function cachedFolder(token: string) {
  return cachedFolderIds.get(token);
}

export function forgetFolder(token: string) {
  cachedFolderIds.delete(token);
}

export function cacheFolder(token: string, folderId: string): void {
  cachedFolderIds.delete(token);
  cachedFolderIds.set(token, folderId);
  while (cachedFolderIds.size > MAX_FOLDER_CACHE_ENTRIES) {
    const oldest = cachedFolderIds.keys().next().value;
    if (oldest === undefined) break;
    cachedFolderIds.delete(oldest);
  }
}

export function clearProviderCaches() {
  cachedFolderIds.clear();
}
