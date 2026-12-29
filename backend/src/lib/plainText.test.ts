import { describe, expect, it } from 'vitest';
import { htmlToText, textToHtml } from './plainText';

describe('plain text', () => {
  it('reads what the editor wrote and keeps code as it was', () => {
    expect(htmlToText('<p>Hi <strong>you</strong></p><ul><li>one</li><li>two</li></ul>')).toBe('Hi you\n\n- one\n- two');
    expect(htmlToText('if a < b and c > d')).toBe('if a < b and c > d');
    expect(htmlToText('<pre><code>&lt;div&gt; &amp;amp;</code></pre>')).toBe('<div> &amp;');
  });
  it('lets nothing an agent says become markup', () => {
    expect(textToHtml('<img src=x onerror=alert(1)>\nb\n\nc')).toBe('<p>&lt;img src=x onerror=alert(1)&gt;<br>b</p><p>c</p>');
  });
  it('shows code as code', () => {
    expect(textToHtml('use `a<b>` now')).toBe('<p>use <code>a&lt;b&gt;</code> now</p>');
  });
  it('is quick on hostile input', () => {
    const started = Date.now();
    htmlToText('<p '.repeat(20_000));
    htmlToText('<li'.repeat(20_000));
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
