# Instant Cite

Instant Cite joins bibliographic search, reference management, and citation in one Zotero workflow for Microsoft Word and LibreOffice.

![Instant Cite search results](docs/images/01-instant-cite-search-clear.png)

## What it does

- Searches by title, author, keyword, DOI, ISBN, PMID, or PMCID.
- Finds every DOI, PMID, PMCID and ISBN in a pasted text: a reference list, a table, a paragraph, a web page. Several identifiers open a list that is looked up in your library first, then online; exact matches are ticked, doubtful ones are left for you to choose.
- Takes the page with the search: "popescu consent p. 45" cites that work at page 45.
- Puts the works already cited in the document first among the results that match, marks them, and can show only those (Alt+D).
- Inserts the whole selection with **Shift+Enter**, from the search box, the results or the list of selected references. Press **F1** for all keyboard shortcuts.
- Selects the reference for you when you search for its DOI, PMID or ISBN, or when a complete search finds only one. Every selected reference is listed at the bottom of the window and can be removed there.
- Takes a web link: a DOI, PMID or OpenAlex ID in the link is looked up directly; otherwise Zotero's own translators read the page, as the Zotero Connector would, and the reference is saved with every field they fill.
- Merge turns two or more selected references into one, from the library or from an online source. You choose the one to keep; it keeps its item type.
- Advanced search narrows a query by title, author, DOI or ISBN, document type, and year or year range.
- Queries your Zotero library and the academic, bibliographic, or legal sources you enable, among them CrossRef, PubMed, Europe PMC, OpenAlex, OpenAIRE and DataCite. They receive only what you search for, never the text of your document.
- Orders results by relevance and checks them against items already in your library.
- Shows authors, publication, year, DOI, and abstract before you cite.
- Can locate an open-access PDF when one is available.
- Inserts citations in Word or LibreOffice and keeps the bibliography linked to Zotero.

## Workflow

Choose the sources and search options in Zotero. An OpenAlex API key is optional; adding a free key from your openalex.org account raises the daily OpenAlex quota. CourtListener is searched only with a free API token from your courtlistener.com profile.

![Instant Cite settings](docs/images/03-instant-cite-settings.png)

Select a result from Word or LibreOffice. Instant Cite adds the item to Zotero when needed, then hands it to Zotero's citation dialog.

![Selecting a result in Word](docs/images/02-word-results-selection.png)

![Selecting a result in LibreOffice](docs/images/04-libreoffice-selection.png)

The inserted citation and bibliography remain editable through Zotero.

![Citation and bibliography](docs/images/05-citation-and-bibliography.png)

## Installation

> **Using version 0.6.11?** It cannot receive updates. Install the [latest release](https://github.com/sorinhostiuc/zotero-instant-cite/releases/latest) over it by hand, or remove it. All later versions update normally.

1. Download the latest `.xpi` from [Releases](https://github.com/sorinhostiuc/zotero-instant-cite/releases/latest).
2. In Zotero, open **Tools > Plugins**.
3. Choose **Install Plugin From File**, select the `.xpi`, and restart Zotero if asked.

Instant Cite runs on Zotero 9, 10 and 11 on Windows, macOS, and Linux. Word and LibreOffice integration requires Zotero's corresponding word-processor plugin. On Zotero 7, [version 0.6.25](https://github.com/sorinhostiuc/zotero-instant-cite/releases/tag/v0.6.25) is the last one that runs, and Zotero keeps it there by itself. Zotero 8 is not supported: with styles such as APA or Chicago it keeps about 100 MB of memory for every document in which you cite, with or without this add-on, so 0.6.25 stays off there.

## Floating windows in Hyprland

A tiling window manager gives the citation window and Zotero's progress bar a tile of their own, which shrinks the
document. In Hyprland 0.57 with a Lua configuration (Omarchy, for example), these rules in `~/.config/hypr/hyprland.lua`
make them float:

```lua
hl.window_rule({
  match = { class = "^Zotero$", initial_title = "^(Zotero Instant Cite|Zotero - .+)$" },
  float = true, center = true,
})
-- Zotero's progress bar opens without a title
hl.window_rule({
  match = { class = "^Zotero$", initial_title = "^$" },
  float = true, no_initial_focus = true, move = { "(monitor_w-window_w)/2", "(monitor_h-window_h-60)" },
})
```

## Development

Install the dependencies and run the checks described in `package.json`. Build the release package with:

```bash
npm ci
npm test
npm run build
```

## License

[MIT](LICENSE)
