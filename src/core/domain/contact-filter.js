// Buyers and sellers must not move the deal off-platform, so listings and case
// messages may not carry phone numbers, e-mails, links or social handles.

const PATTERNS = [
  { kind: 'phone number', re: /(?:\+?62|\b0)[\s.-]?8(?:[\s.-]?\d){7,11}\b/g },
  { kind: 'phone number', re: /\b\d(?:[\s.-]?\d){9,13}\b/g },
  { kind: 'e-mail address', re: /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi },
  { kind: 'link', re: /\b(?:https?:\/\/|www\.)\S+/gi },
  { kind: 'link', re: /\b[a-z0-9-]+\.(?:com|id|co\.id|net|org|me|ly|link|io|shop|store)\b(?:\/\S*)?/gi },
  { kind: 'messaging app', re: /\b(?:whats\s*app|wa\.me|watsap|whatsapp|telegram|t\.me|line\s*id|wechat)\b/gi },
  { kind: 'social handle', re: /(^|\s)@[a-z0-9._]{3,}/gi },
];

/** Returns the first kind of contact detail found, or null. */
export const findContactInfo = (text) => {
  if (!text) return null;
  for (const { kind, re } of PATTERNS) {
    re.lastIndex = 0;
    if (re.test(text)) return kind;
  }
  return null;
};

/** Replace contact details with "•••" (used in case chat, where blocking would lose evidence). */
export const maskContactInfo = (text) => {
  if (!text) return text;
  let out = text;
  for (const { re } of PATTERNS) {
    re.lastIndex = 0;
    out = out.replace(re, (m, lead) => (typeof lead === 'string' && m.startsWith(lead) && lead.length < m.length ? `${lead}•••` : '•••'));
  }
  return out;
};
