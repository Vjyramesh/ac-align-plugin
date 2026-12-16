export default function draftToHTML(draft) {
  const escape = (text) => text.replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
  const html = [];
  let inList = false;
  draft.split('\n').forEach((rawLine) => {
    const text = rawLine.trim();
    const listItem = text.startsWith('- ');
    if (inList && !listItem) {
      html.push('</ul>');
      inList = false;
    }
    if (!text) return;
    if (listItem) {
      if (!inList) html.push('<ul>');
      inList = true;
      html.push(`<li>${escape(text.slice(2))}</li>`);
    } else {
      const heading = /^(#{1,4}) (.+)$/.exec(text);
      if (heading) {
        const level = heading[1].length;
        html.push(`<h${level}>${escape(heading[2])}</h${level}>`);
      } else {
        html.push(`<p>${escape(text)}</p>`);
      }
    }
  });
  if (inList) html.push('</ul>');
  return html.join('\n');
}
