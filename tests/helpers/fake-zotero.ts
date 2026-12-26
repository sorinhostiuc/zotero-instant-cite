/** The few Zotero calls addToZotero makes when nothing is in the library yet. */
export function fakeZotero(validCreator?: (creatorType: string, itemType: string) => boolean) {
  class Item {
    fields: Record<string, string> = {};
    creators: any[] = [];
    id = 1;
    libraryID = 1;
    constructor(public itemType: string) {}
    setField(name: string, value: string) { this.fields[name] = value; }
    getField(name: string) { return this.fields[name] ?? ""; }
    setCreator(index: number, creator: any) { this.creators[index] = creator; }
    getCreators() { return this.creators; }
    getAttachments() { return []; }
    async saveTx() {}
  }
  class Search { libraryID = 1; addCondition() {} async search() { return []; } }
  (globalThis as any).Zotero = {
    Item,
    Search,
    Items: { get: () => [] },
    Libraries: { userLibraryID: 1 },
    Prefs: { get: () => false },
    log: () => {},
    ...(validCreator ? {
      CreatorTypes: { getID: (name: string) => name, isValidForItemType: validCreator },
      ItemTypes: { getID: (name: string) => name },
    } : {}),
  };
}
