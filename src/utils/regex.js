/** Escape text so it matches literally inside a RegExp or a Mongo $regex (user text must never act as a pattern). */
export const escapeRegex = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
