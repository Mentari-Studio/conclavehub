/**
 * @fileoverview The search box of a workspace, with suggestions.
 */
import { html } from '../vendor/htm-preact-standalone-3.1.1.js';
import { ICON, Icon } from './icons.js';
import { SearchSuggest, suggestItems } from './search.js';

/** Search field with suggestions. */
export function searchBoxView({
  search,
  ws,
  searchBox,
  query,
  suggestOn,
  suggestPick,
  setSuggestOn,
  setSuggestPick,
  setQuery,
  recentSearches,
  people,
  places,
  pickSuggest,
}) {
  return html`<form class="ws-search" role="search" onSubmit=${search}>
    <label class="sr-only" for="ws-search">Search ${ws.name}</label>
    <${Icon} d=${ICON.search} size=${16} />
    <input
      id="ws-search"
      ref=${searchBox}
      type="search"
      placeholder=${`Search ${ws.name}…`}
      value=${query}
      autocomplete="off"
      role="combobox"
      aria-expanded=${suggestOn}
      aria-controls="ws-suggest"
      aria-activedescendant=${suggestOn && suggestPick >= 0 ? 'ws-sg-' + suggestPick : undefined}
      onFocus=${() => (setSuggestOn(true), setSuggestPick(-1))}
      onBlur=${() => setSuggestOn(false)}
      onInput=${(e) => (setQuery(e.currentTarget.value), setSuggestOn(true), setSuggestPick(-1))}
      onKeyDown=${(e) => {
        const list = suggestOn ? suggestItems(query, recentSearches, people, places) : [];
        if (e.key === 'Escape') return setSuggestOn(false);
        if (!list.length) return;
        if (e.key === 'ArrowDown') (e.preventDefault(), setSuggestPick((suggestPick + 1) % list.length));
        else if (e.key === 'ArrowUp')
          (e.preventDefault(), setSuggestPick((suggestPick - 1 + list.length) % list.length));
        else if (e.key === 'Enter' && suggestPick >= 0) {
          e.preventDefault();
          pickSuggest(list[suggestPick]);
        }
      }}
    />
    <kbd aria-hidden="true">Ctrl ⇧ F</kbd>
    ${suggestOn &&
    html`<${SearchSuggest}
      items=${suggestItems(query, recentSearches, people, places)}
      pick=${suggestPick}
      onPick=${pickSuggest}
    />`}
  </form>`;
}
