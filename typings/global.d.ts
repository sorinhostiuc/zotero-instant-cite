/** What zotero-types does not describe. No code here, only declarations. */
declare namespace Zotero {
  let InstantCite: any;
}

/** zotero-types marks it read-only; Zotero's own code sets it on a new search. */
type WritableSearch = { libraryID: number };

/** zotero-types makes the button constants optional; Services.prompt always has them. */
type PromptService = Required<nsIPromptService>;

/** The type of prompt parents. Without a member of its own it accepts no window at all. */
interface mozIDOMWindowProxy { readonly document?: Document }

/** zotero-types declares NodeList items as possibly null. A list from querySelectorAll has none. */
interface NodeListOf<TNode extends Node> { [Symbol.iterator](): ArrayIterator<TNode> }
