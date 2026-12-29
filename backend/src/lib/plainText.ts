/** Text people wrote in the editor is stored as HTML. These turn it into plain text and back. */

const TAGS = /<[^<>]{0,2000}>/g;
const KNOWN = /^<\/?(?:p|br|strong|em|s|u|code|pre|h[1-6]|ul|ol|li|blockquote|hr|a|span)[\s/>]/i;
const ENTITIES: Record<string, string> = { '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ', '&amp;': '&' };

/** Only the editor's own tags are removed, so "a < b" and code samples survive. */
export function htmlToText(html: string): string {
  return html
    .replace(TAGS, (tag) => {
      if (!KNOWN.test(tag)) return tag;
      if (/^<li/i.test(tag)) return '\n- ';
      return /^<(?:br|\/(?:p|h[1-6]|pre|blockquote|ul|ol)\b)/i.test(tag) ? '\n' : '';
    })
    .replace(/&(?:lt|gt|quot|#39|nbsp|amp);/g, (e) => ENTITIES[e])
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function textToHtml(text: string): string {
  const safe = text.trim().replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/`([^`\n]{1,200})`/g, '<code>$1</code>');
  return safe.split(/\n{2,}/).map((p) => `<p>${p.replace(/\n/g, '<br>')}</p>`).join('');
}
