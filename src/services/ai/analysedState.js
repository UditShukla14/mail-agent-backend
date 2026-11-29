/**
 * "This mail already has its analysis": a summary, the time it was made, and no error. This is the ONLY test used to decide
 * that a mail must not be analysed again. It does not depend on `isProcessed`, so a stray flag can never cause a second
 * (billed) analysis. A mail is analysed again only when the user explicitly asks (Re-analyse) or when the analysis failed.
 */
export const isAnalysed = (mail) => Boolean(mail?.aiMeta?.summary && mail?.aiMeta?.enrichedAt && !mail?.aiMeta?.error);
