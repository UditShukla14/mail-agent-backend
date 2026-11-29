/**
 * Search terms: the lowercase words (and addresses) of a mail that its search can start from. Stored on each mail as
 * `searchTerms` and indexed, so a search for "prasa" finds "Prasad Goswami" by the START of a word without reading any
 * message body (an anchored prefix match uses the index). This is how mail search behaves in Outlook and Gmail.
 */
const MAX_TERMS = 120;
const MAX_TERM_LENGTH = 64;
const ADDRESS = /[^\s<>,;"'()]+@[^\s<>,;"'()]+/g;

/** Lowercase, accents removed ("José" and "jose" are the same word). */
export const normalizeText = (value) => String(value ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();
const wordsOf = (value) => normalizeText(value).split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** An address and the parts people type: the whole address, the name before @, the domain, and the words in each. */
function addressTerms(address) {
  const full = normalizeText(address).replace(/[.,;:]+$/, '');
  const [local = '', domain = ''] = full.split('@');
  return [full, local, domain, ...wordsOf(local), ...wordsOf(domain)];
}

/**
 * Terms for one mail: subject, the people on it (names and addresses) and the start of the preview. People and subject
 * come first so a long preview can never push them out of the limit.
 */
export function buildSearchTerms({ subject, from, to, cc, preview } = {}) {
  const terms = new Set();
  const add = (list) => {
    for (const term of list) {
      if (term.length >= 2 && terms.size < MAX_TERMS) terms.add(term.slice(0, MAX_TERM_LENGTH));
    }
  };
  add(wordsOf(subject));
  for (const people of [from, to, cc]) {
    const text = String(people ?? '');
    for (const address of text.match(ADDRESS) || []) add(addressTerms(address));
    add(wordsOf(text.replace(ADDRESS, ' ')));
  }
  add(wordsOf(String(preview ?? '').slice(0, 300)));
  return [...terms];
}

const MAX_QUERY_TOKENS = 6;
/** What the user typed, split into the pieces that must each start a word of the mail. */
export function queryTokens(query) {
  return normalizeText(query)
    .split(/\s+/)
    .map((t) => t.replace(/^[<>,;"'()]+|[<>,;"'()]+$/g, ''))
    .filter(Boolean)
    .slice(0, MAX_QUERY_TOKENS);
}
